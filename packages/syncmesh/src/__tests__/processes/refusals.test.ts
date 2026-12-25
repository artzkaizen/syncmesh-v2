import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { drizzle as overPostgres } from "drizzle-orm/bun-sql";
import { drizzle as overSqlite } from "drizzle-orm/bun-sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "syncmesh/server";

import type { World } from "./world.js";

import { assertLongLived } from "../../processes/long-lived.js";
import { organization, procedures, schema } from "../fixtures.js";
import { procedures as pgProcedures, schema as pgSchema, signIn } from "./app.js";
import { startPooler } from "./pooler.js";
import { PG, createWorld, until } from "./world.js";

/** What a server refuses at start, and the sentence it refuses with. */
const SECRET = "07".repeat(32);
const quiet = () => undefined;

const said = async (starting: Promise<{ close: () => Promise<void> }>): Promise<string> => {
  const started = await starting.catch((cause: Error) => cause);
  if (started instanceof Error) return started.message;
  await started.close();
  return "started";
};

describe.if(PG !== "")("a process that may not start on Postgres", () => {
  let world: World;
  beforeAll(async () => {
    world = await createWorld();
  }, 30_000);
  afterAll(() => world.close(), 30_000);

  const build = (sql: SQL, more: { address?: string; connection?: string } = {}) =>
    createServer({
      schema: pgSchema,
      procedures: pgProcedures,
      database: overPostgres({ client: sql }),
      auth: signIn(sql),
      secret: SECRET,
      handlers: { notes: { ranBy: () => Promise.resolve({ pid: 0, user: "" }) } },
      log: quiet,
      ...more,
    });

  test("a second process with no address, or beside one with none, and why", async () => {
    const first = await world.start({ address: null });
    const second = new SQL(world.url, { max: 3 });
    const [bare, addressed] = await Promise.all([
      said(build(second)),
      said(build(second, { address: "http://127.0.0.1:1" })),
    ]);
    expect(bare).toMatch(/another process already runs sync .* given no `address`/);
    expect(addressed).toMatch(/was started with no `address`/);
    // the first was not disturbed
    expect(first.owns()).toBe(true);
    // and once it is gone, the same start is taken
    first.running.kill("SIGKILL");
    await first.running.exited;
    expect(await said(build(second))).toBe("started");
    await second.close();
  }, 60_000);

  test("a database behind a transaction pooler, until `connection` names it directly", async () => {
    for (const size of [2, 4]) {
      const pooler = await startPooler(world.url, size);
      const pooled = new SQL(pooler.url, { max: 5, prepare: false });
      expect(await said(build(pooled))).toMatch(
        /`database` goes through a transaction pooler.* Pass `connection`/,
      );
      expect(await said(build(pooled, { connection: pooler.url }))).toMatch(
        /`connection` goes through a transaction pooler/,
      );
      // the writes go through the pooler, each checked in its own transaction; the lock does not
      const server = await build(pooled, { connection: world.url });
      const about = { organizationId: "acme", id: `pooled-${String(size)}`, body: "through it" };
      await world.member("ada");
      expect((await server.as({ id: "ada", name: "ada" }).notes.add(about)).isOk()).toBe(true);
      await server.close();
      await pooled.close();
      pooler.stop();
    }
    expect(await world.audited()).toEqual({ refused: 0, unwatched: "members" });
  }, 60_000);

  test("a pool of one connection, a `connection` to somewhere else, an address nobody can use", async () => {
    const one = new SQL(world.url, { max: 1 });
    expect(await said(build(one))).toMatch(/a pool of one connection/);
    const elsewhere = await createWorld();
    expect(await said(build(one, { connection: elsewhere.url }))).toMatch(
      /`connection` names another database/,
    );
    await elsewhere.close();
    expect(await said(build(one, { address: "10.0.0.4:3000" }))).toMatch(/`address` is where/);
    await one.close();
  }, 60_000);
});

describe("a process that may not start on SQLite", () => {
  const build = (client: Database, address?: string) =>
    createServer({
      schema,
      procedures,
      database: overSqlite({ client }),
      auth: {
        user: () => ({ id: "ada", name: "Ada" }),
        memberships: () => [organization.membership("acme", "member")],
      },
      secret: SECRET,
      log: quiet,
      ...(address !== undefined && { address }),
    });

  test("a second on the same file, whatever its address, until the first is gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "several-"));
    const file = join(dir, "app.db");
    const [one, two] = [new Database(file), new Database(file)];
    const first = await build(one);
    expect(await said(build(two))).toMatch(/already runs sync on this SQLite file/);
    expect(await said(build(two, "http://127.0.0.1:1"))).toMatch(/`address` does not change that/);
    const written = await first.as({ id: "ada", name: "Ada" }).notes.add({
      organizationId: "acme",
      id: "n1",
      body: "the first's",
    });
    expect(written.isOk()).toBe(true);
    await first.close();
    expect(await said(build(two))).toBe("started");
    // a process that dies has let go too: the hold is the operating system's
    const holder = Bun.spawn(
      [
        "bun",
        "-e",
        `import{lockStore}from"@syncmesh/sqlite-bun";lockStore(${JSON.stringify(file)}).unwrap();console.log("held");setInterval(()=>0,1000)`,
      ],
      { cwd: join(import.meta.dir, "../../.."), stdout: "pipe" },
    );
    await holder.stdout.getReader().read();
    expect(await said(build(two))).toMatch(/already runs sync on this SQLite file/);
    holder.kill("SIGKILL");
    await holder.exited;
    expect(await until(async () => (await said(build(two))) === "started", 5_000)).toBe(true);
    one.close();
    two.close();
    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  test("a `connection` beside a SQLite database", async () => {
    const started = createServer({
      schema,
      database: overSqlite({ client: new Database(":memory:") }),
      connection: "postgres://127.0.0.1/app",
      auth: { user: () => undefined, memberships: () => [] },
      secret: SECRET,
      log: quiet,
    });
    expect(await said(started)).toMatch(/this server's `database` is SQLite/);
  });
});

test("a host that runs a process per request is refused, and one that keeps it up is not", () => {
  const refused = [
    { VERCEL: "1" },
    { NETLIFY: "true" },
    { AWS_LAMBDA_FUNCTION_NAME: "app" },
    { FUNCTIONS_WORKER_RUNTIME: "node" },
    { FUNCTION_TARGET: "app" },
  ];
  for (const env of refused)
    expect(() => assertLongLived(env)).toThrow(/is stopped between requests/);
  // `vercel env pull` writes these on a developer's own machine
  for (const env of [{}, { VERCEL: "1", VERCEL_ENV: "development" }, { K_SERVICE: "app" }])
    expect(() => assertLongLived(env)).not.toThrow();
});
