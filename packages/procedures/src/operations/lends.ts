import type { OpenServerFiles } from "../files/server-files.js";
import type { OneCopy } from "../one-copy.js";

/** What only the server itself has, that its operations are made with. */
export interface OperatedLends {
  readonly files: Pick<OpenServerFiles, "release" | "share">;
  readonly onRefused: OneCopy["onRefused"];
}

/** {@link OperatedLends} of a server that is built. A server with a log beside its own refuses nothing for good. */
export const lends = (
  files: OperatedLends["files"],
  oneCopy: Pick<OneCopy, "onRefused"> | undefined,
): OperatedLends => ({ files, onRefused: oneCopy?.onRefused ?? (() => () => undefined) });
