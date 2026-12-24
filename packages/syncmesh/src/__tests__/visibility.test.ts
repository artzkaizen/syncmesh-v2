import type { AuthUser, ServerHandlers } from "@syncmesh/procedures";

import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, syncSchema } from "syncmesh";
import { createTestDevice, createTestServer } from "syncmesh/testing";
import { z } from "zod";

import { until } from "./fixtures.js";

/** Rows the server sends each device by what its user may read (plan/api-redesign.md, H7). */
const reports = sqliteTable("reports", {
  id: text().primaryKey(),
  clinicId: text().notNull(),
  patientId: text().notNull(),
  body: text().notNull(),
  status: text().notNull(),
});
const rounds = sqliteTable("rounds", {
  id: text().primaryKey(),
  clinicId: text().notNull(),
  note: text().notNull(),
});
const clinic = partition("clinic", { roles: ranked("doctor", "patient") });
const schema = syncSchema({
  tables: {
    reports: {
      table: reports,
      partition: clinic,
      writes: "server",
      visibility: "server",
      allow: ({ user, row, and, or, eq: same }) => ({
        read: or(
          user.role("doctor"),
          and(same(row.patientId, user.id), same(row.status, "signed")),
        ),
      }),
    },
    rounds: {
      table: rounds,
      partition: clinic,
      sqlWrites: "sync",
      allow: ({ user }) => ({ read: user.role("patient"), write: user.role("doctor") }),
    },
  },
});
const { query, mutation } = schema;
const named = z.object({ id: z.string() });
const done = z.object({ id: z.string() });
const procedures = {
  reports: query
    .partition(clinic)
    .handler(({ db }) => db.select().from(reports).orderBy(reports.id)),
  rounds: query.partition(clinic).handler(({ db }) => db.select().from(rounds).orderBy(rounds.id)),
  write: mutation
    .partition(clinic)
    .input(named.extend({ patientId: z.string(), status: z.string() }))
    .output(done)
    .server(),
  move: mutation
    .partition(clinic)
    .input(named.extend({ patientId: z.string() }))
    .output(done)
    .server(),
  sign: mutation.partition(clinic).input(named).output(done).server(),
  remove: mutation.partition(clinic).input(named).output(done).server(),
};
const north = { clinicId: "north" };
type Bodies = ServerHandlers<typeof procedures>;
const handlers: Bodies = {
  // the server's own code writes these: `db` is the caller's, whom no rule lets write one
  write: async ({ database, input: { id, patientId, status } }) => {
    const body = `about ${patientId}`;
    await database.insert(reports).values({ id, ...north, patientId, status, body });
    // and beside it something every member has
    await database.insert(rounds).values({ id: `round-${id}`, ...north, note: "seen" });
    return { id };
  },
  move: async ({ database, input: { id, patientId } }) => {
    await database.update(reports).set({ patientId }).where(eq(reports.id, id));
    return { id };
  },
  sign: async ({ database, input: { id } }) => {
    await database.update(reports).set({ status: "signed" }).where(eq(reports.id, id));
    return { id };
  },
  remove: async ({ database, input: { id } }) => {
    await database.delete(reports).where(eq(reports.id, id));
    return { id };
  },
};
const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

const world = async () => {
  const server = await createTestServer({ schema, procedures, handlers, log: () => undefined });
  closing.push(() => server.close());
  const device = async (id: string, role: "doctor" | "patient") => {
    const member = {
      user: { id } satisfies AuthUser,
      membership: clinic.membership("north", role),
    };
    const client = await createTestDevice(server, member);
    closing.push(() => client.close());
    return client;
  };
  return { server, device };
};
type Device = Awaited<ReturnType<Awaited<ReturnType<typeof world>>["device"]>>;
const ids = async (from: Device) =>
  (await from.api.reports(north))
    .unwrap()
    .data.map(({ id }) => id)
    .join();
const shows = (from: Device, wanted: string) => until(async () => (await ids(from)) === wanted);

test("a device is sent the rows its user may read, and nothing says the others exist", async () => {
  const { server, device } = await world();
  const watched: string[] = [];
  server.watch(reports, ({ row }) => void watched.push(String(row?.id)));
  const [dora, pat, quinn] = [
    await device("dora", "doctor"),
    await device("pat", "patient"),
    await device("quinn", "patient"),
  ];
  (await server.api.write({ ...north, id: "r1", patientId: "pat", status: "signed" })).unwrap();
  (await server.api.write({ ...north, id: "r2", patientId: "pat", status: "draft" })).unwrap();
  (await server.api.write({ ...north, id: "r3", patientId: "quinn", status: "signed" })).unwrap();
  expect(await shows(dora, "r1,r2,r3")).toBe(true);
  // a watcher is told of each once, however often it was said for a device
  expect(await until(() => watched.length === 3)).toBe(true);
  expect(await shows(pat, "r1")).toBe(true);
  expect(await shows(quinn, "r3")).toBe(true);
  // the rest of each write is everybody's
  const seen = async () => (await pat.api.rounds(north)).unwrap().data.length;
  expect(await until(async () => (await seen()) === 3)).toBe(true);
  await server.settled();
  const { engine } = await pat["~mesh"].opened;
  const log = (await engine.eventsSince(new Map())).unwrap();
  const about = log.flatMap(({ event }) =>
    event.changes.flatMap(({ table, key }) => (String(table) === "reports" ? [String(key)] : [])),
  );
  expect(new Set(about)).toEqual(new Set(["r1"]));
});

test("a row is sent when it comes to be somebody's, and taken away when it no longer is", async () => {
  const { server, device } = await world();
  const [pat, quinn] = [await device("pat", "patient"), await device("quinn", "patient")];
  (await server.api.write({ ...north, id: "r1", patientId: "pat", status: "draft" })).unwrap();
  await server.settled();
  expect(await ids(pat)).toBe("");
  (await server.api.sign({ ...north, id: "r1" })).unwrap();
  expect(await shows(pat, "r1")).toBe(true);
  (await server.api.move({ ...north, id: "r1", patientId: "quinn" })).unwrap();
  expect(await shows(quinn, "r1")).toBe(true);
  expect(await shows(pat, "")).toBe(true);
  // off the device, and not only out of its queries
  const { engine } = await pat["~mesh"].opened;
  const keeps = () =>
    [...engine.state()].some(([table, rows]) => String(table) === "reports" && rows.size > 0);
  expect(await until(() => !keeps())).toBe(true);
  (await server.api.remove({ ...north, id: "r1" })).unwrap();
  expect(await shows(quinn, "")).toBe(true);
  // whoever comes later is sent what they may read as it stands
  (await server.api.write({ ...north, id: "r2", patientId: "rae", status: "signed" })).unwrap();
  const rae = await device("rae", "patient");
  expect(await shows(rae, "r2")).toBe(true);
});
