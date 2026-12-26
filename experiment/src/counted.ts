import type { RelayDial } from "@syncmesh/relay";

import type { createChangeLog } from "./change-log.js";

const EVERY_MS = 1000;

/**
 * Dials a relay as `dial` does, and records once a second what went to it and what came.
 *
 * @example
 * relayTransport({ dial: createCounted(webSocketDial(url), record.relayed) });
 */
export const createCounted =
  (
    dial: () => Promise<RelayDial> | RelayDial,
    said: ReturnType<typeof createChangeLog>["relayed"],
  ) =>
  async (): Promise<RelayDial> => {
    const dialled = await dial();
    let [bytes, frames, received] = [0, 0, 0];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const say = (): void => {
      timer = undefined;
      said({ bytes, frames, received });
      [bytes, frames, received] = [0, 0, 0];
    };
    const count = (add: () => void): void => {
      add();
      timer ??= setTimeout(say, EVERY_MS);
    };
    return {
      ...dialled,
      onFrame: (listener) =>
        dialled.onFrame((frame) => {
          count(() => (received += frame.length));
          listener(frame);
        }),
      send: (frame) => {
        dialled.send(frame);
        count(() => {
          bytes += frame.length;
          frames += 1;
        });
      },
    };
  };
