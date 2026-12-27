import type { Mesh } from "@syncmesh/client";
import type { Logger } from "@syncmesh/engine";
import type { PartitionKey } from "@syncmesh/kernel";
import type { ColumnsMap, Schema } from "@syncmesh/schema";
import type { ServerRooms, SqlDriver } from "@syncmesh/storage";
import type { Temporal } from "@syncmesh/temporal";
import type { Identity } from "@syncmesh/wire";

import type { ServerAccess } from "../auth.js";
import type { Duties } from "../duties/acts.js";
import type { OutsideStore } from "../files/served-bytes.js";
import type { OpenServerFiles } from "../files/server-files.js";
import type { SealedKeys } from "../keys/sealed-keys.js";
import type { Recovery } from "../recovery/recovery.js";
import type { RuledSchema } from "./rules.js";

/** What an operator's calls are made on: the server's own node, where sync runs. */
export interface OperatedServer {
  readonly mesh: Pick<Mesh, "engine" | "grants" | "operations" | "docs">;
  readonly schema: RuledSchema &
    Pick<Schema<ColumnsMap>, "docs" | "kindPath" | "kindRoles" | "kinds" | "sealedKinds">;
  /** The app's database, on the server's own connection. */
  readonly driver: SqlDriver;
  readonly log: Logger;
  readonly now: () => Temporal.Instant;
  /** `server.access`: ending what the server signed. */
  readonly access: ServerAccess;
  /** Has the server's own node write in a partition it has not worked in yet. */
  readonly serve: (partition: PartitionKey) => Promise<void>;
  /** The key the server signs with. */
  readonly signer: Identity;
  /** Every partition the server's own node holds. */
  readonly places: () => readonly PartitionKey[];
  readonly files: Pick<OpenServerFiles, "release" | "releaseAll" | "share" | "move">;
  /** Calls back with each device's write the server refused for good. */
  readonly onRefused: ServerRooms["onRefused"];
  /** Which organizations the server only listens to, after a restore. */
  readonly recovery: Recovery | undefined;
  /** The content keys of the sealed partitions, on a server whose schema has any. */
  readonly sealedKeys: SealedKeys | undefined;
  readonly stolenSince: Temporal.Instant | undefined;
  /** The database went back to a backup, and this is the first start since. */
  readonly restored: boolean;
  /** Where whole files are kept, when not in the database: what outlives it. */
  readonly fileStore: OutsideStore | undefined;
  /** The server's erasures and restrictions, once they are open. */
  readonly duties: () => Duties;
}
