import type { Ahead, Cursors } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { CborValue } from "@syncmesh/wire";

import { encodeCbor } from "@syncmesh/wire";

import {
  KIND,
  aheadPairs,
  cursorPairs,
  decodeAheadPairs,
  decodeCursorPairs,
  peerBytes,
} from "./frame-parts.js";
import { SHORT_BYTES, shortName } from "./short-names.js";

/** The authors whose position moved since the sender last said where it stands. */
export interface MovedFrame {
  readonly kind: "moved";
  readonly cursors: Cursors;
  readonly ahead: Ahead;
  /** It lacks what the far side has, and asks for it. Else it only says how far it is. */
  readonly asks: boolean;
  /** It named somebody by a short name nobody here goes by: what it said of them is not in here. */
  readonly unknown?: true;
}

/** Whose device a short name is. */
export type FullName = (short: Uint8Array) => PeerId | undefined;

/**
 * @param isKnown Who the far side knows already, and is told of by the short of their name.
 */
export const movedFrame = (
  cursors: Cursors,
  ahead: Ahead,
  asks = false,
  isKnown: (peer: PeerId) => boolean = () => false,
): Uint8Array => {
  const name = (peer: PeerId) => (isKnown(peer) ? shortName(peer) : peerBytes(peer));
  const body = [cursorPairs(cursors, name), aheadPairs(ahead, name)];
  return encodeCbor([KIND.moved, ...body, ...(asks ? [1] : [])]);
};

/** `pairs` with each short name in full, and without those of nobody known here. */
const inFull = (pairs: CborValue | undefined, full: FullName) => {
  if (!Array.isArray(pairs)) return { pairs, unknown: false };
  let unknown = false;
  const named = pairs.flatMap((pair: CborValue): readonly CborValue[] => {
    const short = Array.isArray(pair) ? pair[0] : undefined;
    if (!Array.isArray(pair) || !(short instanceof Uint8Array) || short.length !== SHORT_BYTES)
      return [pair];
    const peer = full(short);
    if (peer !== undefined) return [[peerBytes(peer), ...pair.slice(1)]];
    unknown = true;
    return [];
  });
  return { pairs: named, unknown };
};

export const decodeMoved = (
  payload: CborValue | undefined,
  extra: CborValue | undefined,
  asks: CborValue | undefined,
  full: FullName = () => undefined,
) => {
  const [moved, above] = [inFull(payload, full), inFull(extra, full)];
  return decodeCursorPairs(moved.pairs).andThen((cursors) =>
    decodeAheadPairs(above.pairs).map((ahead): MovedFrame => ({
      kind: "moved",
      cursors,
      ahead,
      asks: asks === 1,
      ...((moved.unknown || above.unknown) && { unknown: true }),
    })),
  );
};
