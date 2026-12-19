import type { WirePort } from "@syncmesh/browser";

import { enrolDevice, fetchSyncConfig } from "@syncmesh/better-auth/client";
import { createTabPhases, serveMesh } from "@syncmesh/browser";
import { createClient, sqlite } from "@syncmesh/procedures";
import { relayTransport, webSocketDial } from "@syncmesh/relay";
import { syncedTables } from "@syncmesh/schema";
import { wasmSqliteDriver } from "@syncmesh/sqlite-wasm";
import { schemaName } from "@syncmesh/storage";

import { procedures, schema } from "../sync.js";

const SYNC = `${self.location.origin.replace(/^http/, "ws")}/sync`;

/**
 * This device: a SQLite database in the origin's private file system, a key minted into it and
 * sealed by the browser, and a mesh over both. It believes grants signed by the server it was
 * loaded from, and is let into an organization by enrolling as the signed-in member.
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
  // which key's grants to believe comes from the server, not from this bundle
  const trust = (await fetchSyncConfig()).unwrap();
  const phases = createTabPhases();
  const client = createClient({
    schema,
    procedures,
    storage: sqlite({ driver }),
    trust: { issuer: trust.issuer },
    knocks: [phases.knock],
  });
  await client.$ready;

  /** The organizations this device already dials: one room each, dialled once. */
  const dialled = new Set<string>();
  /**
   * Enrols for whoever is signed in and the organization they are working in, then dials that
   * organization's room. Nobody signed in is not a failure: the device simply stays local.
   */
  const enrol = async (): Promise<void> => {
    const enrolled = await enrolDevice(client);
    if (enrolled.isErr() || dialled.has(enrolled.value.room)) return;
    const { room } = enrolled.value;
    dialled.add(room);
    await client.$transports.add(
      relayTransport({ dial: webSocketDial(`${SYNC}/${room}`), name: `organization:${room}` }),
    );
  };
  // a tab says when the session or the organization changes; a reload finds out by asking
  new BroadcastChannel("notes-session").addEventListener("message", () => void enrol());
  await enrol();

  const host = serveMesh(client.$mesh, { phases });
  return (port) => void host.accept(port);
}
