import { ranked, partition, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueGrant } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import { count, eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import type { ServerHandlers, Caller, LogEntry } from "../index.js";

import { createServer, httpAnswer, sqlite } from "../index.js";
import { words } from "./words.js";

const { mutation, query } = words;

const jobs = sqliteTable("jobs", {
  id: text().primaryKey(),
  title: text().notNull(),
  status: text().notNull(),
  assignee: text(),
  assignedBy: text(),
});

/** The only permission model: viewers read, techs read and own their rows, dispatchers assign. */
const org = partition("org", { roles: ranked("owner", "dispatcher", "tech", "viewer") });
const schema = syncSchema({
  tables: {
    jobs: {
      columns: {
        id: t.text().primaryKey(),
        title: t.text(),
        status: t.text().check(z.enum(["open", "assigned"])),
        assignee: t.text().nullable(),
        assignedBy: t.text().nullable(),
      },
      partition: org,
      allow: ({ role }) => ({
        $default: role("tech"),
        read: role("viewer"),
        update: role("dispatcher"),
      }),
    },
  },
});

const procedures = {
  jobs: {
    list: query.partition(org).handler(({ db }) => db.select().from(jobs)),
    assign: mutation
      .partition(org)
      .input(z.object({ id: z.string(), tech: z.string() }))
      .handler(async ({ input, db, user }) => {
        await db
          .update(jobs)
          .set({ assignee: input.tech, status: "assigned", assignedBy: user.id })
          .where(eq(jobs.id, input.id));
        return { assigned: input.id };
      }),
    // decided by the server: it counts every job, which no caller's own view can
    open: query
      .partition(org)
      .output(z.object({ all: z.number(), visible: z.number(), asked: z.string() }))
      .server(),
  },
};

const handlers = {
  jobs: {
    open: async ({ db, database, user }) => {
      const open = eq(jobs.status, "open");
      const [all] = await database.select({ n: count() }).from(jobs).where(open);
      const [visible] = await db.select({ n: count() }).from(jobs).where(open);
      return { all: all?.n ?? 0, visible: visible?.n ?? 0, asked: user.id };
    },
  },
} satisfies ServerHandlers<typeof procedures>;

const issuer = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 50 + i)).unwrap();
const serverKey = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 90 + i)).unwrap();
const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);

/** The authority: one process, one grant with the top role in every org it serves. */
const authority = async (log?: (entry: LogEntry) => void) => {
  const options = {
    schema,
    procedures,
    handlers,
    identity: serverKey,
    now: () => T0,
    storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    trust: { issuer: issuer.peerId },
  };
  if (log !== undefined) Object.assign(options, { log });
  const server = await createServer(options);
  const mesh = server.mesh;
  mesh.grants
    .register(
      issueGrant(issuer, {
        account: "acct_server",
        device: serverKey.peerId,
        role: "owner",
        // SAFETY: test fixture instances in the documented kind:id form
        partitions: ["org:acme", "org:globex"] as never,
        validFor: Temporal.Duration.from({ hours: 1 }),
        now: T0,
      }),
    )
    .unwrap();
  const seeded = mesh.on("org:acme").unwrap();
  await seeded.db.insert(jobs).values({ id: "j1", title: "panel B", status: "open" });
  await seeded.db.insert(jobs).values({ id: "j2", title: "panel C", status: "open" });
  return server;
};

/** A session as the host would vouch for it: one role, in one org. */
const member = (role: string, orgName = "acme") =>
  ({
    account: `acct_${role}`,
    role,
    partitions: [`org:${orgName}`],
  }) satisfies Caller;

const ACME = { orgId: "acme" };
const assignment = { ...ACME, id: "j1", tech: "acct_tech" };

const eventCount = async (server: Awaited<ReturnType<typeof authority>>) =>
  (await server.mesh.engine.eventsSince(new Map())).unwrap().length;

const allJobs = async (server: Awaited<ReturnType<typeof authority>>) =>
  server.mesh.on("org:acme").unwrap().db.select().from(jobs);

describe("server.call runs a procedure as the caller the host names", () => {
  test("a caller who does not belong gets nothing: neither body runs", async () => {
    const server = await authority();
    const before = await eventCount(server);
    // nobody at all, and somebody the host knows but says no partition of
    for (const [options, code, status] of [
      [{}, "SignedOut", 401],
      [{ caller: { account: "acct_stranger" } }, "NotAllowed", 403],
    ] as const) {
      for (const [name, input] of [
        ["jobs.list", ACME],
        ["jobs.assign", assignment],
        ["jobs.open", ACME],
      ] as const) {
        const ended = await server.call(name, input, options);
        expect(ended).toMatchObject({ outcome: "refused", error: { _tag: code } });
        expect(httpAnswer(ended)).toMatchObject({ status, body: { code } });
      }
    }
    expect(await eventCount(server)).toBe(before);
    // the server's own tables hold everything
    expect(await allJobs(server)).toHaveLength(2);
    await server.close();
  });

  test("the schema decides: a viewer reads and may not assign, a dispatcher's call is one server event", async () => {
    const server = await authority();
    const before = await eventCount(server);
    const viewer = { caller: member("viewer") };
    expect(await server.call("jobs.list", ACME, viewer)).toMatchObject({
      outcome: "answered",
      data: [{ id: "j1" }, { id: "j2" }],
    });
    expect(await server.call("jobs.assign", assignment, viewer)).toMatchObject({
      outcome: "refused",
      error: { _tag: "NotAllowed" },
    });
    expect(await eventCount(server)).toBe(before);

    const assigned = await server.call("jobs.assign", assignment, { caller: member("dispatcher") });
    expect(assigned).toMatchObject({ outcome: "answered", data: { assigned: "j1" } });
    expect(await eventCount(server)).toBe(before + 1);
    const last = (await server.mesh.history("jobs", "j1")).unwrap().at(-1);
    expect(String(last?.peerId)).toBe(String(serverKey.peerId));
    expect(last?.procedure).toBe("jobs.assign");
    // the body's user is the caller, not the server that signed the event
    const rows = await allJobs(server);
    expect(rows.find((job) => job.id === "j1")?.assignedBy).toBe("acct_dispatcher");
    await server.close();
  });

  test("a role holds only in the partitions the host named: the same session is refused in another org", async () => {
    const server = await authority();
    const seeded = server.mesh.on("org:globex").unwrap();
    await seeded.db.insert(jobs).values({ id: "g1", title: "roof", status: "open" });
    const dispatcher = { caller: member("dispatcher") };
    expect(await server.call("jobs.list", { orgId: "globex" }, dispatcher)).toMatchObject({
      outcome: "refused",
      error: { _tag: "NotAllowed" },
    });
    const elsewhere = await server.call(
      "jobs.assign",
      { ...assignment, orgId: "globex", id: "g1" },
      dispatcher,
    );
    expect(elsewhere).toMatchObject({ outcome: "refused", error: { _tag: "NotAllowed" } });
    await server.close();
  });

  test("a `.server()` body is handed the caller, and reads as the server and as the caller", async () => {
    const server = await authority();
    expect(await server.call("jobs.open", ACME, { caller: member("viewer") })).toEqual({
      outcome: "answered",
      data: { all: 2, visible: 2, asked: "acct_viewer" },
    });
    await server.close();
  });

  test("the four endings are told apart, and each call is logged with its name, outcome and trace", async () => {
    const entries: LogEntry[] = [];
    const server = await authority((entry) => entries.push(entry));
    const viewer = { caller: member("viewer") };
    expect(await server.call("jobs.nope", ACME, viewer)).toEqual({
      outcome: "unknown",
      name: "jobs.nope",
    });
    const invalid = await server.call("jobs.assign", { ...ACME, id: 7 }, viewer);
    expect(invalid).toMatchObject({ outcome: "refused", error: { _tag: "InputInvalid" } });
    expect(httpAnswer(invalid).status).toBe(400);

    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    await server.call("jobs.list", ACME, { ...viewer, traceparent });
    const calls = entries.filter((entry) => entry.event === "procedure.call");
    expect(calls.map((entry) => entry.fields)).toMatchObject([
      { name: "jobs.assign", outcome: "refused", code: "InputInvalid" },
      { name: "jobs.list", outcome: "answered" },
    ]);
    expect(calls.at(-1)?.trace).toMatchObject({
      traceId: "0af7651916cd43dd8448eb211c80319c",
      parentSpanId: "b7ad6b7169203331",
    });
    await server.close();
  });
});
