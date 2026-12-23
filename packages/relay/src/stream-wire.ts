/**
 * What crosses a connection carried by plain HTTP (plan/api-redesign.md, D-21): the same frames a
 * WebSocket carries, each in an envelope that says which room it is for. One response stays open
 * for what the server sends, and what the device sends goes up in requests of its own.
 *
 * An envelope is `[length: u32][channel: u16][kind: u8][payload]`, big-endian, the length counting
 * the payload alone.
 */

/** What an envelope says, by its kind byte. */
export const SAYS = {
  /** Down, once, first: the id the device names its connection by when it sends. */
  hello: 0,
  /** One frame of a room, either way. */
  frame: 1,
  /** The room's link is over, either way: the payload is why, as text. */
  close: 2,
  /** Up: opens a room on a channel the device chose. The payload is the room's name. */
  open: 3,
  /** Down: the room is open on that channel. */
  opened: 4,
  /** Down: nothing, so that no proxy takes the response for a dead one. */
  still: 5,
} as const;

export interface Envelope {
  readonly channel: number;
  readonly kind: number;
  readonly payload: Uint8Array;
}

const HEAD = 7;
const NOTHING: Uint8Array = new Uint8Array();

/** One envelope as the bytes that cross. */
export function encodeEnvelope(kind: number, channel = 0, payload = NOTHING): Uint8Array {
  const bytes = new Uint8Array(HEAD + payload.byteLength);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, payload.byteLength);
  view.setUint16(4, channel);
  view.setUint8(6, kind);
  bytes.set(payload, HEAD);
  return bytes;
}

/** Several pieces as one run of bytes. */
export function joinBytes(pieces: readonly Uint8Array[]): Uint8Array {
  const [only] = pieces;
  if (pieces.length === 1 && only !== undefined) return only;
  const whole = new Uint8Array(pieces.reduce((sum, each) => sum + each.byteLength, 0));
  let at = 0;
  for (const piece of pieces) {
    whole.set(piece, at);
    at += piece.byteLength;
  }
  return whole;
}

/** The connection carried something no build writes, or more than one envelope may hold. */
export class BadEnvelope extends Error {}

/**
 * Reads envelopes out of bytes that arrive in pieces of any size.
 *
 * @param maxBytes The largest payload taken: a longer one is refused by its length, before it is
 *   waited for.
 */
export function createEnvelopeReader(maxBytes: number) {
  let held: Uint8Array = NOTHING;
  /** @throws {BadEnvelope} When an envelope says it holds more than may cross. */
  return (piece: Uint8Array): readonly Envelope[] => {
    held = held.byteLength === 0 ? piece : joinBytes([held, piece]);
    const read: Envelope[] = [];
    while (held.byteLength >= HEAD) {
      const view = new DataView(held.buffer, held.byteOffset, held.byteLength);
      const length = view.getUint32(0);
      if (length > maxBytes) throw new BadEnvelope(`an envelope of ${String(length)} bytes`);
      if (held.byteLength < HEAD + length) break;
      read.push({
        channel: view.getUint16(4),
        kind: view.getUint8(6),
        // copied: a frame outlives the piece it came in
        payload: held.slice(HEAD, HEAD + length),
      });
      held = held.subarray(HEAD + length);
    }
    return read;
  };
}

/** Where a server answers connections carried by HTTP, under its sync path. */
export const streamPath = (path: string): string => `${path.replace(/\/+$/, "")}/stream`;

/** Says which request of a connection this is, counted from one: a repeated one is taken once. */
export const PART_HEADER = "x-syncmesh-part";
