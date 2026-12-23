import type { Engine } from "@syncmesh/engine";
import type { StrictCapture } from "@syncmesh/storage";

import { scalarText } from "@syncmesh/schema";
import { openCaptureMarks, stagedChangeSource } from "@syncmesh/storage";

import type { OperatedServer } from "../operations/node.js";

/** The place in the queue of outside writes is filed under this name: a database has one reader. */
const SOURCE = "sql-writes";

type SqlSchema = Pick<OperatedServer, "schema">["schema"];

const synced = (schema: SqlSchema) => schema.entries.filter((entry) => entry.sqlWrites === "sync");

/** How each synced table takes a write other code makes with plain SQL: filed to be synced, or refused. */
export const sqlWriteGuard = (schema: SqlSchema): StrictCapture => {
  const stage = synced(schema).map((entry) => String(entry.table.name));
  return stage.length === 0 ? true : { stage };
};

/**
 * Syncs what other code writes into the app's tables with plain SQL, in the tables that say so.
 * Each write is filed by a trigger in the writer's own transaction, and within about a second
 * the server signs it as an event every device receives.
 *
 * @returns What stops it.
 */
export async function followSqlWrites(server: OperatedServer): Promise<() => void> {
  const entries = synced(server.schema);
  if (entries.length === 0) return () => undefined;
  // loaded here, so a server with no such table never pulls the change bridge
  const { startCapture } = await import("@syncmesh/cdc");
  const { engine } = server.mesh;
  const tables = entries.map((entry) => entry.table);
  const signing: Engine = {
    ...engine,
    // the row is in the database already, whoever put it there: it is recorded, and not judged
    mutate: async (procedure, fn, options = {}) => {
      if (options.partition !== undefined) await server.serve(options.partition);
      return engine.mutate(procedure, fn, { ...options, recorded: true });
    },
  };
  const started = await startCapture({
    engine: signing,
    source: stagedChangeSource({ name: SOURCE, driver: server.driver, tables }),
    marks: await openCaptureMarks(server.driver),
    mappings: Object.fromEntries(
      entries.map(({ table }) => [
        table.relation ?? String(table.name),
        // the trigger filed which partition the row's own columns put it in
        { collection: table, partition: (row) => scalarText(row["_partition"]) },
      ]),
    ),
  });
  const running = started.unwrap();
  void running.done.then((ended) => {
    if (ended.isErr())
      server.log.error(
        "storage.notice",
        "writes other code makes with SQL are no longer synced: a write could not be placed, or was refused",
        { cause: ended.error },
      );
  });
  return running.stop;
}
