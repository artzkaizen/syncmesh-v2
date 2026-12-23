/**
 * The ward's server: one SQLite file, one port.
 *
 *   sync           /sync/…            every screen and phone on the ward connects here
 *   the station    everything else    the built page
 *
 * The station on the wall has no sign-in: whoever stands in front of it is the ward. So this
 * server answers every request as the ward itself, and belongs behind the door the ward is
 * behind. An app whose people sign in hands `auth` its own library, as `apps/notes` does.
 *
 * Run: bun run server
 */
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { syncmesh } from "syncmesh/bun";
import { createServer } from "syncmesh/server";

import { practice, procedures, schema } from "../sync.js";

const PORT = Number(Bun.env.PORT ?? 4330);
const FILE = Bun.env.DATABASE_FILE ?? ".data/rounds.db";
const WEB = Bun.env.WEB_DIR ?? "dist";

mkdirSync(dirname(FILE), { recursive: true });
const client = new Database(FILE, { create: true });
// the app's own tables: a real deployment makes them with drizzle-kit, as any Drizzle app does
client.run(`CREATE TABLE IF NOT EXISTS patients (
  id TEXT PRIMARY KEY, "practiceId" TEXT NOT NULL, name TEXT NOT NULL, bed TEXT NOT NULL)`);
client.run(`CREATE TABLE IF NOT EXISTS observations (
  id TEXT PRIMARY KEY, "practiceId" TEXT NOT NULL, "patientId" TEXT NOT NULL, code TEXT NOT NULL,
  value TEXT NOT NULL, "takenAt" INTEGER NOT NULL, "authorId" TEXT NOT NULL, amends TEXT)`);

const server = await createServer({
  schema,
  procedures,
  database: drizzle({ client }),
  auth: {
    user: () => ({ id: "ward-4b" }),
    memberships: () => [practice.membership("riverside", "clinician")],
    active: () => ({ practiceId: "riverside" }),
  },
  log: (entry) => {
    if (entry.level !== "debug") console.log(JSON.stringify({ ...entry.fields, ...entry }));
  },
});

const sync = syncmesh(server);
const listening = Bun.serve({
  port: PORT,
  websocket: sync.websocket,
  fetch: async (request, bun) => {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith(server.path)) return sync.fetch(request, bun);
    const asset = Bun.file(`${WEB}${pathname}`);
    return new Response((await asset.exists()) ? asset : Bun.file(`${WEB}/index.html`));
  },
});
console.log(JSON.stringify({ event: "server.listening", port: listening.port }));

const stop = async () => {
  await server.close();
  await listening.stop(true);
  client.close();
  process.exit(0);
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
