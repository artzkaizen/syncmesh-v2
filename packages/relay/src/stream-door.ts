import { Temporal, durationMs } from "@syncmesh/temporal";

import type { RelayHost, SocketSession } from "./host.js";
import type { SendOutcome } from "./sender.js";

import { DEFAULT_LIMITS } from "./limits.js";
import {
  BadEnvelope,
  PART_HEADER,
  SAYS,
  createEnvelopeReader,
  encodeEnvelope,
  streamPath,
  type Envelope,
} from "./stream-wire.js";

/** How often a quiet connection says something, so a proxy keeps it. */
const STILL_EVERY = Temporal.Duration.from({ seconds: 15 });
/** What a connection may have waiting to be read before a room is told its socket is full. */
const HIGH_WATER_BYTES = 1024 * 1024;
/** Past this a send is refused: the room queues it, and closes one that never catches up. */
const FULL_BYTES = 4 * HIGH_WATER_BYTES;
/** How long a connection with no room on it is held: nobody has been let in on it. */
const EMPTY_FOR = Temporal.Duration.from({ seconds: 10 });
/** How many rooms one connection may carry. */
const MAX_ROOMS = 256;

export interface StreamDoorOptions {
  /** The sync path the server's other addresses are under. */
  readonly path: string;
  readonly maxFrameBytes?: number | undefined;
}

/** One device's connection carried by HTTP: the response that stays open, and its rooms. */
interface Connection {
  readonly take: (request: Request) => Promise<Response>;
  readonly end: () => void;
}

const text = new TextDecoder();
const bytesOfText = (said: string): Uint8Array => new TextEncoder().encode(said);

/**
 * Answers connections that come in over plain HTTP, for a network or a host that takes no
 * WebSocket (plan/api-redesign.md, D-21). A device opens one response that stays open and sends
 * what it has in requests beside it; every room it is in rides that one connection.
 *
 * Each room is asked for by the same gate a socket passes, with the request that opens it, so a
 * cookie, a token and the page's origin are judged alike. The rooms see an ordinary socket.
 *
 * A connection lives in the process that opened it. A request about it that reaches another is
 * answered 404, and the device sends it again until it finds the right one.
 */
export function createStreamDoor(
  host: Pick<RelayHost, "gate" | "accept">,
  options: StreamDoorOptions,
) {
  const at = streamPath(options.path);
  const connections = new Map<string, Connection>();
  // what one frame may weigh, and its envelope's own fields are not counted
  const maxBytes = options.maxFrameBytes ?? DEFAULT_LIMITS.maxFrameBytes;

  const open = (): Response => {
    const id = crypto.randomUUID();
    const rooms = new Map<number, SocketSession>();
    const read = createEnvelopeReader(maxBytes);
    let parts = 0;
    let over = false;
    let turn = Promise.resolve();
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const say = (kind: number, channel?: number, payload?: Uint8Array): SendOutcome => {
      if (over || controller === undefined) return "dropped";
      const room = controller.desiredSize ?? 0;
      if (kind === SAYS.frame && room < HIGH_WATER_BYTES - FULL_BYTES) return "dropped";
      controller.enqueue(encodeEnvelope(kind, channel, payload));
      return room > 0 ? "sent" : "buffered";
    };
    const still = setInterval(() => say(SAYS.still), durationMs(STILL_EVERY));
    const empty = setInterval(() => {
      if (rooms.size === 0) stop();
    }, durationMs(EMPTY_FOR));
    const end = (): void => {
      if (over) return;
      over = true;
      clearInterval(still);
      clearInterval(empty);
      connections.delete(id);
      for (const session of rooms.values()) session.closed();
      rooms.clear();
    };

    /** Ends it from this side: the device's response is over, and it connects again. */
    const stop = (): void => {
      if (over) return;
      end();
      controller?.close();
    };

    const openRoom = async (request: Request, channel: number, name: string): Promise<void> => {
      const refused =
        rooms.size >= MAX_ROOMS || rooms.has(channel)
          ? new Response("too many rooms", { status: 503 })
          : await host.gate(request, name);
      if (refused !== undefined) {
        say(SAYS.close, channel, bytesOfText(await refused.text()));
        return;
      }
      if (over) return;
      say(SAYS.opened, channel);
      const session = host.accept(
        {
          send: (frame) => say(SAYS.frame, channel, frame),
          close: (reason) => {
            say(SAYS.close, channel, bytesOfText(reason ?? ""));
            if (rooms.delete(channel)) session.closed();
          },
        },
        name,
      );
      rooms.set(channel, session);
    };
    const act = async (request: Request, { channel, kind, payload }: Envelope): Promise<void> => {
      if (kind === SAYS.open) await openRoom(request, channel, text.decode(payload));
      else if (kind === SAYS.frame) rooms.get(channel)?.receive(payload);
      else if (kind === SAYS.close) {
        const session = rooms.get(channel);
        if (rooms.delete(channel)) session?.closed();
      }
    };
    /** What one request brought, acted on after every request before it. */
    const takePart = async (request: Request): Promise<Response> => {
      const part = Number(request.headers.get(PART_HEADER));
      // one the device sent twice, because its answer was lost: it was acted on the first time
      if (part <= parts) return new Response(null, { status: 204 });
      if (part !== parts + 1) return new Response("a request is missing", { status: 409 });
      const brought = new Uint8Array(await request.arrayBuffer());
      parts = part;
      for (const envelope of read(brought)) await act(request, envelope);
      return new Response(null, { status: 204 });
    };
    connections.set(id, {
      end: stop,
      take: (request) => {
        const taken = turn.then(() => takePart(request));
        turn = taken.then(
          () => undefined,
          () => undefined,
        );
        return taken.catch((cause: unknown) => {
          stop();
          if (cause instanceof BadEnvelope) return new Response(cause.message, { status: 413 });
          throw cause;
        });
      },
    });

    const body = new ReadableStream<Uint8Array>(
      {
        start: (given) => {
          controller = given;
          say(SAYS.hello, 0, bytesOfText(id));
        },
        // there is room again: every room flushes what it kept back
        pull: () => {
          for (const session of rooms.values()) session.drain();
        },
        cancel: end,
      },
      { highWaterMark: HIGH_WATER_BYTES, size: (chunk) => chunk?.byteLength ?? 0 },
    );
    return new Response(body, {
      headers: {
        "content-type": "application/octet-stream",
        "cache-control": "no-store, no-transform",
        // nginx holds a response back until it is whole unless it is told not to
        "x-accel-buffering": "no",
      },
    });
  };

  return {
    /** The response to a request about such a connection; `undefined` for any other request. */
    take: (request: Request): Promise<Response> | Response | undefined => {
      const { pathname } = new URL(request.url);
      if (request.method !== "POST") return undefined;
      if (pathname === at) return open();
      if (!pathname.startsWith(`${at}/`)) return undefined;
      const held = connections.get(pathname.slice(at.length + 1));
      return held?.take(request) ?? new Response("not held by this process", { status: 404 });
    },
    close: (): void => {
      for (const connection of [...connections.values()]) connection.end();
    },
  };
}
