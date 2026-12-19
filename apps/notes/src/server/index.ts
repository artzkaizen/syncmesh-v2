/**
 * The server, whole: one Elysia app on one port.
 *
 *   better-auth        /api/auth/*          sign-in, organizations, device enrolment
 *   the procedures     /api/orgs/...        each one a route, run as the signed-in member
 *   the sync rooms     /sync/<organization> one room per organization, members only
 *   the web app        everything else      the built client
 *
 * syncmesh opens nothing of its own. Its copy of the data is this app's Postgres.
 *
 * Run: bun run server   (after `bun run db:migrate`)
 */
import { syncmesh } from "@syncmesh/elysia";
import { bunSqlDriver } from "@syncmesh/postgres";
import { createServer, postgres, sqlIdempotency } from "@syncmesh/procedures";
import { createIdentity } from "@syncmesh/wire";
import { Elysia } from "elysia";

import { procedures, schema } from "../sync.js";
import { auth, sync } from "./auth.js";
import { sql } from "./db.js";

const PORT = Number(Bun.env.PORT ?? 4320);
const WEB = Bun.env.WEB_DIR ?? "dist";

/** The key this server signs grants with. Every device believes grants signed by it and no other. */
const signingKey = createIdentity(Buffer.from(Bun.env.SYNC_SIGNING_KEY ?? "", "hex")).match({
  ok: (key) => key,
  err: () => {
    throw new Error("SYNC_SIGNING_KEY must be 32 bytes of hex: `openssl rand -hex 32`");
  },
});

const database = bunSqlDriver(sql);

const server = await createServer({
  schema,
  procedures,
  identity: signingKey,
  trust: { issuer: signingKey.peerId, issuerKey: signingKey },
  // The same Postgres the rest of the app uses. A synced write is a row in `notes`.
  storage: postgres({ driver: database }),
  // A retried call is answered from what was kept, in that database.
  idempotency: sqlIdempotency(database),
  // One room per organization, opened when a member first dials it.
  custody: {
    dataDir: Bun.env.SYNC_DATA_DIR ?? ".data/rooms",
    posture: { verifyJoin: sync.verifyJoin(auth) },
  },
  // Everything syncmesh reports, one JSON line each. A production server hands these to its logger.
  log: (entry) => {
    if (entry.level !== "debug") console.log(JSON.stringify({ ...entry.fields, ...entry }));
  },
});
// From here better-auth can enrol devices, and the server's own node is in every organization.
await sync.attach(server, auth);

const app = new Elysia()
  // Every procedure as a route, run as the signed-in member; one room per organization at
  // /sync/<organization>, members only. First, so the app's own hooks do not run per sync frame.
  .use(syncmesh(server, { caller: (request) => sync.caller(auth, request), rooms: "/sync" }))
  .get("/api/auth/*", ({ request }) => auth.handler(request))
  .post("/api/auth/*", ({ request }) => auth.handler(request))
  .get("/api/openapi.json", () => server.openapi({ title: "Notes", version: "1" }))
  // The built web app, and its index for any path the client routes itself.
  .get("/*", async ({ path, status }) => {
    if (path.startsWith("/api/")) return status(404, { code: "NotFound" });
    const asset = Bun.file(`${WEB}${path}`);
    return (await asset.exists()) ? asset : Bun.file(`${WEB}/index.html`);
  });

app.listen({ port: PORT });
console.log(JSON.stringify({ event: "server.listening", port: PORT, issuer: signingKey.peerId }));

const stop = async () => {
  await app.stop();
  await server.stop();
  await sql.close();
  process.exit(0);
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
