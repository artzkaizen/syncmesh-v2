/**
 * The server, whole: one Elysia app on one port.
 *
 *   better-auth        /api/auth/*               sign-in and organizations
 *   the `.http` routes /api/organizations/...    run as the signed-in member
 *   the document       /api/openapi.json         those routes, described
 *   sync               /sync/access              a device asks who it is and what it may sync
 *                      /sync/<partition>         the connection, members only
 *   the web app        everything else           the built client
 *
 * Any number of these processes serve one database, each with its own INTERNAL_URL: one runs sync
 * and the others pass it their requests and connections.
 *
 * syncmesh opens nothing of its own and writes no file. Its one copy of the data is this app's
 * Postgres: the sync log, the rows, the key it signs with and what it remembers of answered calls.
 *
 * Run: bun run server   (after `bun run db:migrate`)
 */
import { Elysia } from "elysia";
import { betterAuthAdapter } from "syncmesh/better-auth";
import { syncmesh } from "syncmesh/elysia";
import { createServer } from "syncmesh/server";

import { organization, procedures, schema } from "../sync.js";
import { auth } from "./auth.js";
import { db, sql } from "./db.js";

const PORT = Number(Bun.env.PORT ?? 4320);
const WEB = Bun.env.WEB_DIR ?? "dist";

const server = await createServer({
  schema,
  procedures,
  // The Drizzle database the app already has. A synced write is a row in `notes`.
  database: db,
  // Who is calling, who may connect, what each device may sync, and when that ends.
  auth: betterAuthAdapter(auth, { organization }),
  // Every `.http` route is under /api, and the document that describes them at /api/openapi.json.
  http: { base: "/api", info: { title: "Notes" } },
  // Where the other processes of this server reach this one. With one process, leave it unset.
  address: Bun.env.INTERNAL_URL,
  // Everything syncmesh reports, one JSON line each. A production server hands these to its logger.
  log: (entry) => {
    if (entry.level !== "debug") console.log(JSON.stringify({ ...entry.fields, ...entry }));
  },
});

const app = new Elysia()
  // The sync connection, enrolment, every `.http` route and /api/openapi.json. First, so the
  // app's own hooks do not run per sync frame.
  .use(syncmesh(server))
  // Not `.all`: Elysia prefers the `GET /*` below to a route for every method.
  .get("/api/auth/*", ({ request }) => auth.handler(request))
  .post("/api/auth/*", ({ request }) => auth.handler(request))
  // The built web app, and its index for any path the client routes itself.
  .get("/*", async ({ path, status }) => {
    if (path.startsWith("/api/")) return status(404, { code: "NotFound" });
    const asset = Bun.file(`${WEB}${path}`);
    return (await asset.exists()) ? asset : Bun.file(`${WEB}/index.html`);
  });

app.listen({ port: PORT });
console.log(JSON.stringify({ event: "server.listening", port: PORT }));

const stop = async () => {
  // syncmesh first: with more than one process, another has taken over by the time this ends
  await server.close();
  await app.stop(true);
  await sql.close();
  process.exit(0);
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
