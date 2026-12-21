import { sqlite } from "syncmesh/advanced";
import {
  createTabPhases,
  openClient,
  schemaName,
  serveMesh,
  syncedTables,
  wasmSqliteDriver,
  type WirePort,
} from "syncmesh/internal";

import { schema } from "../sync.js";

/**
 * This device: a SQLite database in the origin's private file system, a key minted into it and
 * sealed by the browser, and a client over both. The client asks the server it was loaded from
 * who is signed in, enrols, connects and renews by itself; every tab reads it over a port.
 */
export async function openHost(): Promise<(port: WirePort) => void> {
  const driver = (
    await wasmSqliteDriver({
      name: "notes",
      // the folded half is named after the schema: a deploy that changes it refolds from the log
      schema: schemaName(syncedTables(schema)),
      whenHeld: "wait",
    })
  ).unwrap();
  const phases = createTabPhases();
  const device = openClient(
    { schema, url: "/sync", storage: sqlite({ driver }) },
    { knocks: [phases.knock] },
  );
  const mesh = await device["~mesh"].opened;
  const host = serveMesh(mesh, { phases, access: device["~mesh"].access });
  return (port) => void host.accept(port);
}
