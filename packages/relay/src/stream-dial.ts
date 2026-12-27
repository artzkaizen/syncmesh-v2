import { Temporal, durationMs } from "@syncmesh/temporal";

import type { RelayDial } from "./transport.js";

import { DEFAULT_LIMITS } from "./limits.js";
import {
  PART_HEADER,
  SAYS,
  createEnvelopeReader,
  encodeEnvelope,
  joinBytes,
  type Envelope,
} from "./stream-wire.js";

export interface StreamDialsOptions {
  /** Headers that carry the session where there is no cookie jar. Read per request. */
  readonly headers?: (() => Readonly<Record<string, string>>) | undefined;
  readonly fetch?: ((url: string, init: RequestInit) => Promise<Response>) | undefined;
}

/** How many times a request looks for the process that holds its connection. */
const SEEKS = 12;
const SEEK_AGAIN = Temporal.Duration.from({ milliseconds: 50 });

const text = new TextDecoder();
const encoded = (said: string): Uint8Array => new TextEncoder().encode(said);
const pause = (wait: Temporal.Duration): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, durationMs(wait)));

/** One room on the connection, as whoever dialled it listens. */
interface Channel {
  readonly opened: () => void;
  readonly heard: (frame: Uint8Array) => void;
  readonly ended: (reason: string) => void;
}

/**
 * Dials rooms over plain HTTP, all of them on one connection (`createStreamDoor` is its other
 * end): a browser allows six at a time to one server, and a person may be in more organizations.
 * The connection opens with the first room and ends with the last.
 *
 * @param url Where the server answers such connections: its sync path and `/stream`.
 */
export function createStreamDials(url: string, options: StreamDialsOptions = {}) {
  const send = options.fetch ?? ((target: string, init: RequestInit) => fetch(target, init));
  const request = (target: string, body: Uint8Array | undefined, extra: RequestInit) => {
    const headers = new Headers(options.headers?.());
    headers.set("content-type", "application/octet-stream");
    for (const [name, value] of new Headers(extra.headers)) headers.set(name, value);
    // SAFETY: built by this module over a plain ArrayBuffer, which is all `fetch` asks of a body
    const sent = body === undefined ? {} : { body: body as Uint8Array<ArrayBuffer> };
    return send(target, { ...extra, ...sent, method: "POST", headers, credentials: "include" });
  };

  const connect = () => {
    const channels = new Map<number, Channel>();
    const abort = new AbortController();
    const waiting: Uint8Array[] = [];
    let queued = 0;
    let last = 0;
    let part = 0;
    let id: string | undefined;
    let over = false;
    let sending = false;

    const end = (reason: string): void => {
      if (over) return;
      over = true;
      if (current === connection) current = undefined;
      abort.abort();
      for (const channel of [...channels.values()]) channel.ended(reason);
      channels.clear();
    };
    const flush = async (): Promise<void> => {
      if (sending || id === undefined) return;
      sending = true;
      while (waiting.length > 0 && !over) {
        const body = joinBytes(waiting.splice(0));
        part += 1;
        // eslint-disable-next-line no-await-in-loop -- in order: the next part waits for this one
        await deliver(`${url}/${id}`, body, part);
        queued -= body.byteLength;
      }
      sending = false;
    };
    const deliver = async (target: string, body: Uint8Array, number: number): Promise<void> => {
      for (let tried = 0; tried < SEEKS; tried += 1) {
        const extra = { headers: { [PART_HEADER]: String(number) }, signal: abort.signal };
        // an answer that was lost says nothing of the request: it is sent again under its number
        const answered = await request(target, body, extra).catch(() => undefined);
        if (answered?.status === 204 || over) return;
        // 404: another process of the server has it, and the next request may reach that one
        if (answered !== undefined && answered.status !== 404)
          throw new Error(`the server answered ${String(answered.status)}`);
        await pause(SEEK_AGAIN);
      }
      throw new Error("the server no longer holds this connection");
    };
    const failed = (cause: unknown): void => end(cause instanceof Error ? cause.message : "ended");
    const push = (bytes: Uint8Array): void => {
      waiting.push(bytes);
      queued += bytes.byteLength;
      // behind whatever else this turn sends, so one request carries it all
      queueMicrotask(() => void flush().catch(failed));
    };
    const act = ({ channel, kind, payload }: Envelope): void => {
      if (kind === SAYS.hello) {
        id = text.decode(payload);
        void flush().catch(failed);
      } else if (kind === SAYS.opened) channels.get(channel)?.opened();
      else if (kind === SAYS.frame) channels.get(channel)?.heard(payload);
      else if (kind === SAYS.close) {
        const closed = channels.get(channel);
        leave(channel, false);
        closed?.ended(text.decode(payload));
      }
    };
    const leave = (channel: number, say: boolean): void => {
      if (!channels.delete(channel)) return;
      if (channels.size === 0) end("no room is left on it");
      else if (say) push(encodeEnvelope(SAYS.close, channel));
    };
    const listen = async (): Promise<void> => {
      const answered = await request(url, undefined, { signal: abort.signal });
      if (!answered.ok || answered.body === null)
        throw new Error(`the server answered ${String(answered.status)}`);
      const read = createEnvelopeReader(DEFAULT_LIMITS.maxFrameBytes);
      const reader = answered.body.getReader();
      for (;;) {
        const piece = await reader.read();
        if (piece.done) return end("the server ended the connection");
        for (const envelope of read(piece.value)) act(envelope);
      }
    };
    const connection = {
      join: (room: string, channel: Channel): number => {
        last = (last % 0xffff) + 1;
        channels.set(last, channel);
        push(encodeEnvelope(SAYS.open, last, encoded(room)));
        return last;
      },
      send: (channel: number, frame: Uint8Array): void => {
        if (over || !channels.has(channel)) throw new Error("the connection is not open");
        push(encodeEnvelope(SAYS.frame, channel, frame));
      },
      leave,
      queued: () => queued,
    };
    void listen().catch(failed);
    return connection;
  };
  let current: ReturnType<typeof connect> | undefined;

  /** Dials one room. Resolves once the server has let this device in. */
  return (room: string): Promise<RelayDial> =>
    new Promise((resolve, reject) => {
      const frames = new Set<(frame: Uint8Array) => void>();
      const closes = new Set<(reason?: string) => void>();
      const early: Uint8Array[] = [];
      const connection = (current ??= connect());
      const channel = connection.join(room, {
        opened: () =>
          resolve({
            send: (frame) => connection.send(channel, frame),
            onFrame: (cb) => {
              frames.add(cb);
              for (const frame of early.splice(0)) cb(frame);
              return () => void frames.delete(cb);
            },
            onClose: (cb) => {
              closes.add(cb);
              return () => void closes.delete(cb);
            },
            close: () => {
              connection.leave(channel, true);
              for (const cb of closes) cb();
            },
            buffered: connection.queued,
          }),
        heard: (frame) => {
          if (frames.size === 0) early.push(frame);
          else for (const cb of frames) cb(frame);
        },
        ended: (reason) => {
          // before it opened this is a refusal, and after it the end of the link
          reject(new Error(reason === "" ? "the server closed the room" : reason));
          for (const cb of closes) cb(reason);
        },
      });
    });
}
