/**
 * One process of the drills' server: an Elysia app with syncmesh mounted, as an app runs it. It
 * says `ready` once it listens, and one JSON line per log entry. It also answers the calls the
 * app's own code would make, at `/own/…`, so a test can make them in whichever process it likes.
 */
import type { LogEntry } from "@syncmesh/engine";

import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import { Elysia } from "elysia";
import { syncmesh } from "syncmesh/elysia";
import { createServer, devAuth } from "syncmesh/server";
import { z } from "zod";

import { procedures, schema, signIn } from "./app.js";

const sql = new SQL(Bun.env.DRILL_DATABASE ?? "", { max: 6 });
const said = (entry: Partial<Omit<LogEntry, "event">> & { readonly event: string }): void =>
  void process.stdout.write(`${JSON.stringify(entry)}\n`);

const server = await createServer({
  schema,
  procedures,
  database: drizzle({ client: sql }),
  auth: Bun.env.DRILL_DEV === undefined ? signIn(sql) : devAuth({ id: "dev", name: "Dev" }),
  secret: "07".repeat(32),
  http: { base: "/api", info: { title: "Drill" } },
  ...(Bun.env.DRILL_ADDRESS !== undefined && { address: Bun.env.DRILL_ADDRESS }),
  ...(Bun.env.DRILL_CONNECTION !== undefined && { connection: Bun.env.DRILL_CONNECTION }),
  handlers: {
    notes: {
      ranBy: ({ input, user, errors }) => {
        if (input.name === "taken") throw errors.Taken();
        return Promise.resolve({ pid: process.pid, user: user.id });
      },
    },
  },
  log: ({ level, event, message, fields, cause }) => {
    // an `Error` is nothing in JSON: what it says is
    const why = cause instanceof Error ? cause.message : cause;
    if (level !== "debug") said({ level, event, message, fields, cause: why });
  },
});

const owned = z.object({
  as: z.string().optional(),
  call: z.enum(["add", "remove", "list", "ranBy", "can"]),
  input: z.record(z.string(), z.string()),
});
const about = z.object({ organizationId: z.string(), id: z.string(), body: z.string() });

const app = new Elysia()
  .use(syncmesh(server))
  .post("/own/call", async ({ request }) => {
    const { as, call, input } = owned.parse(await request.json());
    const { notes } = as === undefined ? server.api : server.as({ id: as, name: as });
    const { organizationId, id, body } = about.partial().parse(input);
    const here = { organizationId: organizationId ?? "acme" };
    const one = { ...here, id: id ?? "" };
    if (call === "list") return (await notes.list(here)).unwrap();
    if (call === "ranBy") {
      const ran = await notes.ranBy({ ...here, name: id ?? "" });
      return ran.isOk() ? ran.value : { tag: ran.error._tag, message: ran.error.message };
    }
    if (call === "can") return { allowed: (await notes.add.can({ ...one, body: "" })).isOk() };
    const written = await (call === "add"
      ? notes.add({ ...one, body: body ?? "" })
      : notes.remove(one));
    if (written.isErr()) return { tag: written.error._tag, message: written.error.message };
    const write = written.value;
    const accepted = await write.accepted({ within: { seconds: 5 } });
    return {
      accepted: accepted.isOk(),
      status: write.status().server,
      at: write.at.toString(),
      changes: write.changes,
      partition: write.partition,
    };
  })
  .post("/own/revoke/:user", async ({ params }) => ({
    ended: (await server.access.revoke(params.user)).isOk(),
  }))
  .post("/own/refresh/:user", async ({ params }) => {
    await server.access.refresh(params.user);
    return {};
  })
  .get("/own/status", () => server.status.get())
  .listen({ port: Number(Bun.env.DRILL_PORT) });
said({ event: "ready" });

// how long this process went without looking at its timers, said when it is worth hearing: what
// asks after the lock is one of them
const LOOKS_EVERY = 100;
let looked = performance.now();
setInterval(() => {
  const away = performance.now() - looked - LOOKS_EVERY;
  if (away > 250) said({ event: "away", fields: { ms: Math.round(away) } });
  looked = performance.now();
}, LOOKS_EVERY);

process.once("SIGTERM", async () => {
  // the server first: another process takes over while this one still answers
  await server.close();
  await app.stop(true);
  await sql.close();
  process.exit(0);
});
