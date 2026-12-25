/**
 * The tracker's server: one SQLite file, one port.
 *
 *   sync           /sync/…              every browser and phone connects here
 *   the sign-in    /enter, /leave       says who a browser is (`seats.ts`)
 *   a wipe         /forget              has the browser drop everything it keeps for the app
 *   the app        everything else      the built page
 *
 * A browser that cannot reach it goes on: it files, edits, comments and drags on its own copy,
 * and sends what it wrote when it is back. What only the server does is number an issue.
 *
 * Run: bun run server
 */
import { count } from "drizzle-orm";
import { syncmesh } from "syncmesh/bun";
import { createServer } from "syncmesh/server";

import { procedures } from "../procedures.js";
import { schema } from "../schema.js";
import { seedWorkspace } from "../seed.js";
import { team } from "../tables.js";
import { openDb } from "./db.js";
import { numberIssues } from "./numbering.js";
import { createSeats } from "./seats.js";

const PORT = Number(Bun.env.PORT ?? 4340);
const WEB = Bun.env.WEB_DIR ?? "dist";

const { client, db } = openDb(Bun.env.DATABASE_FILE ?? ".data/issues.db");
const seats = createSeats(db);

const server = await createServer({
  schema,
  procedures,
  database: db,
  auth: seats.auth,
  log: (entry) => {
    if (entry.level !== "debug") console.log(JSON.stringify({ ...entry.fields, ...entry }));
  },
});

numberIssues(server);

// a new file is filled with a workspace to look at
const [teams] = await db.select({ held: count() }).from(team);
if (teams?.held === 0) await seedWorkspace(server);

const sync = syncmesh(server);
const listening = Bun.serve({
  port: PORT,
  websocket: sync.websocket,
  fetch: async (request, bun) => {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith(server.path)) return sync.fetch(request, bun);
    if (request.method === "POST" && pathname === "/enter")
      return seats.enter(request, server.access.refresh);
    if (request.method === "POST" && pathname === "/leave") return seats.leave();
    if (request.method === "POST" && pathname === "/forget") return seats.forget();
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
