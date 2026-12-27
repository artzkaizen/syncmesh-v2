import type { Result as ResultType } from "@syncmesh/result";
import type { PartitionRef } from "@syncmesh/schema";

import type { AccessDesk } from "./access.js";
import type { StoreFailed } from "./errors.js";

import { partitionRefKey } from "../operations/partition-ref.js";

/** Which workspaces a device holds, for somebody in more of them than it need hold. */
export interface Holding {
  /**
   * Holds one workspace on this device: its rows arrive, and stay across restarts and with no
   * connection. For somebody in every workspace by their role in the organization, whose device
   * holds the ones they open: a call about one, or making it active, holds it too. A workspace
   * they were added to by name is always held.
   *
   * @example
   * await client.keep(workspace.withId({ organizationId, workspaceId }));
   */
  readonly keep: (partition: PartitionRef) => Promise<void>;
  /** Lets one go again: its rows leave this device, except what only this device has. */
  readonly release: (partition: PartitionRef) => Promise<void>;
}

/** `client.keep` and `client.release`, and a call's own question whether this copy can be used. */
export const createHolding = (
  access: Pick<AccessDesk, "hold"> | undefined,
  opens: (scope?: string) => Promise<ResultType<void, StoreFailed>>,
): Holding & { readonly usable: typeof opens } => {
  const hold = (partition: string, held: boolean): Promise<void> =>
    access?.hold(partition, held) ?? Promise.resolve();
  return {
    usable: async (scope) => {
      const open = await opens(scope);
      // a call about a workspace somebody is in by their role around it opens it on this device
      if (open.isOk() && scope?.includes("/") === true) await hold(scope, true);
      return open;
    },
    keep: (partition) => hold(partitionRefKey(partition), true),
    release: (partition) => hold(partitionRefKey(partition), false),
  };
};
