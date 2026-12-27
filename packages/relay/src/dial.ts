import type { RelayHost } from "./host.js";
import type { RelayDial } from "./transport.js";

export interface WebSocketDialOptions {
  /**
   * Headers for the upgrade request, read per dial, where the runtime's WebSocket takes them
   * (Bun, Node, React Native): the session a room's `verifyJoin` checks, for a client with no
   * cookie jar. A browser cannot set them and does not need to: its cookie travels by itself.
   */
  readonly headers?: () => Readonly<Record<string, string>>;
}

/**
 * The platform's socket, with the upgrade headers where the caller gave some. Bun, Node and
 * React Native take them as the constructor's second argument, where the DOM's type names only
 * protocols, so the socket is constructed untyped and checked to be one.
 */
const openSocket = (url: string, options: WebSocketDialOptions): WebSocket => {
  if (options.headers === undefined) return new WebSocket(url);
  // oxlint-disable-next-line anti-slop/no-unknown-type-aliases -- what `Reflect.construct` answers until the check below
  const socket: unknown = Reflect.construct(WebSocket, [url, { headers: options.headers() }]);
  if (socket instanceof WebSocket) return socket;
  throw new Error("this runtime's WebSocket takes no headers");
};

/**
 * A `dial` over the platform WebSocket (browser, Bun, Node ≥ 21): resolves once open,
 * rejects if the socket errors first. Frames are binary; `send` throws unless the socket
 * is open, which is the honest-send rule reconnect depends on.
 *
 * The room speaks first (D33): its challenge can be on the wire before the caller of `dial()`
 * has subscribed, and a runtime may dispatch `open` and that first `message` without yielding
 * between them. What arrives before anyone is listening is kept and handed to the first
 * subscriber, as the bytes would have sat in the socket's own buffer.
 */
export const webSocketDial =
  (url: string, options: WebSocketDialOptions = {}) =>
  (): Promise<RelayDial> =>
    new Promise((resolve, reject) => {
      const ws = openSocket(url, options);
      ws.binaryType = "arraybuffer";
      const frames = new Set<(frame: Uint8Array) => void>();
      const closes = new Set<(reason?: string) => void>();
      const early: Uint8Array[] = [];
      let opened = false;
      let ended = false;
      const end = (reason?: string): void => {
        if (ended) return;
        ended = true;
        for (const cb of closes) cb(reason);
      };
      ws.onopen = () => {
        opened = true;
        resolve({
          send: (frame) => {
            if (ws.readyState !== WebSocket.OPEN) throw new Error("relay socket is not open");
            // SAFETY: the DOM types `send` as taking a view over a plain `ArrayBuffer`, and a bare
            // `Uint8Array` is over `ArrayBufferLike` — which is to say it *could* be over a
            // `SharedArrayBuffer`. Nothing in syncmesh allocates one: every frame reaching here was
            // built by `@syncmesh/transport` or this package. Sending a copy instead would be a
            // second allocation per frame to satisfy a case that does not occur.
            ws.send(frame as Uint8Array<ArrayBuffer>);
          },
          onFrame: (cb) => {
            frames.add(cb);
            for (const bytes of early.splice(0)) cb(bytes);
            return () => void frames.delete(cb);
          },
          onClose: (cb) => {
            closes.add(cb);
            return () => void closes.delete(cb);
          },
          // whoever closes it is told now: over a network that is gone, the platform says so only
          // after it waited for the far side, on Android for a minute
          close: () => {
            ws.close();
            queueMicrotask(end);
          },
          buffered: () => ws.bufferedAmount,
        });
      };
      ws.onerror = () => {
        if (!opened) reject(new Error(`could not reach ${url}`));
      };
      ws.onmessage = (message) => {
        if (message.data instanceof ArrayBuffer) {
          const bytes = new Uint8Array(message.data);
          if (frames.size === 0) early.push(bytes);
          else for (const cb of frames) cb(bytes);
        }
      };
      ws.onclose = (event) => end(event.reason);
    });

/**
 * A `dial` onto one room of a host in this same process: frames cross as calls, with no socket
 * and no port. What a server that serves custody hands its own node's `relayTransport`, so the
 * node holds what its rooms hold without dialling itself.
 *
 * The room treats it as any other joiner: it proves its key, and in a grant-gated room it is
 * seated by its grant. Each frame is handed over on its own microtask, in order, so neither side
 * is re-entered while it is still sending — the yield a real socket gives for free.
 *
 * @example
 * relayTransport({ dial: hostDial(host, "acme"), name: "custody:acme" });
 */
export const hostDial = (host: Pick<RelayHost, "accept">, room: string) => (): RelayDial => {
  const frames = new Set<(frame: Uint8Array) => void>();
  const closes = new Set<(reason?: string) => void>();
  const early: Uint8Array[] = [];
  let open = true;
  /** Ends both sides, behind every frame already handed over: what was sent before a close arrives before it. */
  const end = (reason?: string): void => {
    if (!open) return;
    open = false;
    queueMicrotask(() => {
      session.closed();
      for (const cb of closes) cb(reason);
    });
  };
  const session = host.accept(
    {
      send: (frame) => {
        if (!open) return "dropped";
        queueMicrotask(() => {
          if (frames.size === 0) early.push(frame);
          else for (const cb of frames) cb(frame);
        });
        return "sent";
      },
      close: (reason) => end(reason),
    },
    room,
  );
  return {
    send: (frame) => {
      if (!open) throw new Error("the room link is not open");
      queueMicrotask(() => session.receive(frame));
    },
    onFrame: (cb) => {
      frames.add(cb);
      for (const bytes of early.splice(0)) cb(bytes);
      return () => void frames.delete(cb);
    },
    onClose: (cb) => {
      closes.add(cb);
      return () => void closes.delete(cb);
    },
    close: () => end(),
  };
};
