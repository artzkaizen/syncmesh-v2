import type { Mesh } from "@syncmesh/client";
import type { Logger } from "@syncmesh/engine";
import type { PartitionKey } from "@syncmesh/kernel";
import type { ColumnsMap, Schema } from "@syncmesh/schema";
import type { SqlDriver } from "@syncmesh/storage";
import type { Temporal } from "@syncmesh/temporal";

import type { RuledSchema } from "./rules.js";

/** What an operator's calls are made on: the server's own node, where sync runs. */
export interface OperatedServer {
  readonly mesh: Pick<Mesh, "engine" | "grants" | "operations">;
  readonly schema: RuledSchema & Pick<Schema<ColumnsMap>, "kindRoles" | "kinds" | "sealedKinds">;
  /** The app's database, on the server's own connection. */
  readonly driver: SqlDriver;
  readonly log: Logger;
  readonly now: () => Temporal.Instant;
  /** Has the server's own node write in a partition it has not worked in yet. */
  readonly serve: (partition: PartitionKey) => Promise<void>;
}
