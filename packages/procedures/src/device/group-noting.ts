import type { PeerId } from "@syncmesh/kernel";
import type { Temporal } from "@syncmesh/temporal";
import type { Grant } from "@syncmesh/wire";

import type { HeardDevice, rememberGroup } from "./group-record.js";

import { createRequests } from "./group-asking.js";

/** Which devices an owner's phone heard were let in, and those that ask to be. */
export const noting = (
  kept: ReturnType<typeof rememberGroup>["heard"],
  clock: () => Temporal.Instant,
  told: () => void,
) => {
  const requests = createRequests({ clock, told });
  let heard: ReadonlyMap<string, HeardDevice> = new Map();
  return {
    requests,
    open: async (): Promise<void> => void (heard = await kept.read()),
    account: (device: PeerId): string | undefined => heard.get(device)?.account,
    note: ({ device, account }: Pick<Grant, "device" | "account">): void => {
      requests.settle(device);
      if (heard.has(device)) return;
      heard = new Map(heard).set(device, { at: clock().epochMilliseconds, account });
      void kept.keep(heard).then(() => undefined);
    },
  };
};
