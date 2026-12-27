import { Temporal, durationMs } from "@syncmesh/temporal";

import type { RelayDial } from "./transport.js";

/** What a device's connections to its server run over. */
export type Carried = "websocket" | "stream";

/** How long a WebSocket may take to open: a proxy that swallows the upgrade answers nothing. */
const OPENS_WITHIN = Temporal.Duration.from({ seconds: 5 });
/** How long HTTP is used before a WebSocket is tried again: the device may have changed network. */
const ASK_AGAIN = Temporal.Duration.from({ minutes: 5 });

export interface FallbackOptions {
  readonly socket: (room: string) => Promise<RelayDial>;
  readonly stream: (room: string) => Promise<RelayDial>;
  readonly opensWithin?: Temporal.Duration;
  readonly now?: () => number;
}

/** Gives up on a dial that takes too long, and hangs up on it if it opens after that. */
const opening = async (dialled: Promise<RelayDial>, within: Temporal.Duration) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let late = false;
  const slow = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      late = true;
      reject(new Error("the WebSocket did not open"));
    }, durationMs(within));
  });
  void dialled.then(
    (dial) => {
      if (late) dial.close();
    },
    () => undefined,
  );
  try {
    return await Promise.race([dialled, slow]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Dials with a WebSocket, and with plain HTTP where one cannot open (plan/api-redesign.md, D-21).
 * Where HTTP gets through and the socket did not, the next rooms go straight to HTTP; a socket is
 * tried again after a while. A server nobody can reach fails both, and nothing is concluded.
 */
export function createFallbackDial(options: FallbackOptions) {
  const { socket, stream, opensWithin = OPENS_WITHIN, now = () => performance.now() } = options;
  let carried: Carried = "websocket";
  let since = 0;
  return {
    /** What the last connection to open runs over. */
    using: (): Carried => carried,
    dial: async (room: string): Promise<RelayDial> => {
      if (carried === "stream" && now() - since < durationMs(ASK_AGAIN)) return stream(room);
      try {
        const opened = await opening(socket(room), opensWithin);
        carried = "websocket";
        return opened;
      } catch {
        const opened = await stream(room);
        carried = "stream";
        since = now();
        return opened;
      }
    },
  };
}
