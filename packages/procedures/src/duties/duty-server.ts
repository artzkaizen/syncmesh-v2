import type { OperatedServer } from "../operations/node.js";

/** What erasing and restricting is done on: a server's own node, or the phone that owns a group. */
export interface DutyServer extends Pick<
  OperatedServer,
  | "schema"
  | "driver"
  | "log"
  | "now"
  | "serve"
  | "signer"
  | "places"
  | "fileStore"
  | "restored"
  | "sealedKeys"
> {
  readonly mesh: Pick<OperatedServer["mesh"], "engine" | "grants">;
  readonly files: Pick<OperatedServer["files"], "release" | "releaseAll">;
}
