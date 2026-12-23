import type { Temporal } from "@syncmesh/temporal";

import type { OpenServerFiles } from "../files/server-files.js";
import type { OneCopy } from "../one-copy.js";
import type { Recovery } from "../recovery/recovery.js";

/** What only the server itself has, that its operations are made with. */
export interface OperatedLends {
  readonly files: Pick<OpenServerFiles, "release" | "share" | "move">;
  readonly onRefused: OneCopy["onRefused"];
  /** Which organizations the server only listens to; absent on one with no database of its own. */
  readonly recovery: Recovery | undefined;
  /** Since when a signing key that was just replaced had been stolen, where it had. */
  readonly stolenSince: Temporal.Instant | undefined;
}

/** {@link OperatedLends} of a server that is built. A server with a log beside its own refuses nothing for good. */
export const lends = (
  files: OperatedLends["files"],
  oneCopy: Pick<OneCopy, "onRefused"> | undefined,
  recovery: Recovery | undefined,
  stolenSince: Temporal.Instant | undefined,
): OperatedLends => ({
  files,
  onRefused: oneCopy?.onRefused ?? (() => () => undefined),
  recovery,
  stolenSince,
});
