import type { ServerFilesOptions } from "../files/server-files.js";
import type { SealedKeys } from "../keys/sealed-keys.js";
import type { ServerKeys } from "../keys/server-keys.js";
import type { OneCopy } from "../one-copy.js";
import type { Recovery } from "../recovery/recovery.js";
import type { OperatedServer } from "./node.js";

/** What only the server itself has, that its operations are made with. */
export type OperatedLends = Pick<
  OperatedServer,
  "files" | "onRefused" | "recovery" | "sealedKeys" | "stolenSince" | "restored" | "fileStore"
>;

/** {@link OperatedLends} of a server that is built. A server with a log beside its own refuses nothing for good. */
export const lends = (
  {
    release,
    releaseAll,
    share,
    move,
    fileStore,
  }: OperatedLends["files"] & Pick<ServerFilesOptions, "fileStore">,
  oneCopy: Pick<OneCopy, "onRefused"> | undefined,
  recovery: Recovery | undefined,
  signed: {
    readonly keys?: Pick<ServerKeys, "stolen" | "restored"> | undefined;
    readonly sealedKeys?: SealedKeys | undefined;
  },
): OperatedLends => {
  const onRefused = oneCopy?.onRefused ?? (() => () => undefined);
  recovery?.unsettled.watchRefusals(onRefused);
  return {
    files: { release, releaseAll, share, move },
    onRefused,
    recovery,
    sealedKeys: signed.sealedKeys,
    stolenSince: signed.keys?.stolen?.since,
    restored: signed.keys?.restored !== undefined,
    fileStore,
  };
};
