import { run } from "@syncmesh/cli";
import { Result } from "@syncmesh/result";
import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sql";
import { pgTable, text } from "drizzle-orm/pg-core";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { partition, ranked, syncSchema } from "syncmesh";
import { createServer } from "syncmesh/server";

import { connectServer } from "../remote/connect.js";
import { PURPOSES, openTokens } from "../remote/tokens.js";
import { until } from "./fixtures.js";

/** `bunx syncmesh` against a real Postgres that a server has run on. */
const ROOT = process.env["SYNCMESH_PG_URL"];
const NAME = `syncmesh_cli_${String(process.pid)}`;
const url = ROOT === undefined ? "" : ROOT.replace(/\/[^/]*$/, `/${NAME}`);

export const notes = pgTable("notes", {
  id: text().primaryKey(),
  organizationId: text("organization_id").notNull(),
  body: text().notNull(),
});
const organization = partition("organization", { roles: ranked("member") });
const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: organization,
      sqlWrites: "sync",
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
  },
});
const procedures = {
  list: schema.query.partition(organization).handler(({ db }) => db.select().from(notes)),
};
const cli = (...args: string[]) =>
  run([...args, "--database", url], { connectServer, openTokens, purposes: PURPOSES });

describe.skipIf(ROOT === undefined)("bunx syncmesh", () => {
  let folder = "";
  let client: SQL;
  beforeAll(async () => {
    const root = new SQL(ROOT ?? "");
    await root.unsafe(`CREATE DATABASE ${NAME}`);
    await root.close();
    client = new SQL(url);
    await client.unsafe(
      "CREATE TABLE notes (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, body TEXT NOT NULL)",
    );
    await client.unsafe("INSERT INTO notes VALUES ('n1', 'acme', 'was here')");
    folder = await mkdtemp(join(tmpdir(), "syncmesh-cli-"));
  });
  afterAll(async () => {
    await client.close();
    await rm(folder, { recursive: true, force: true });
    const root = new SQL(ROOT ?? "");
    await root.unsafe(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
    await root.close();
  });

  test("on Postgres the server takes in the old rows and the app's own SQL", async () => {
    const server = await createServer({
      schema,
      procedures,
      database: drizzle({ client }),
      auth: { user: () => null, memberships: () => [] },
      log: () => undefined,
    });
    const bodies = async () =>
      (await server.api.list({ organizationId: "acme" })).unwrap().data.map((note) => note.body);
    expect(await bodies()).toEqual(["was here"]);
    await client.unsafe("INSERT INTO notes VALUES ('n2', 'acme', 'by SQL')");
    const held = async () =>
      (await client.unsafe("SELECT 1 FROM syncmesh.state_rows WHERE tbl = 'notes'")).length;
    expect(await until(async () => (await held()) === 2)).toBe(true);
    await server.close();
  });

  test("generate writes the tables for drizzle-kit, and the triggers as SQL that runs again", async () => {
    const wrote = await cli("generate", "--out", folder);
    expect(wrote).toMatchObject({ code: 0 });
    expect(wrote.out).not.toContain("warning");
    // a table whose rule says whose a row is, and which no erasure of that person would find
    const schemaFile = join(import.meta.dir, "groups-schema.ts");
    const warned = await cli("generate", "--out", folder, "--schema", schemaFile);
    expect(warned.out).toContain("warning: notes: a rule compares authorId with user.id");
    const tables = await readFile(join(folder, "syncmesh-schema.ts"), "utf8");
    expect(tables).toContain(`export const events = syncmesh.table("events"`);
    expect(new Bun.Transpiler({ loader: "ts" }).scan(tables).exports).toContain("stateRows");
    const triggers = await readFile(join(folder, "syncmesh-triggers.sql"), "utf8");
    expect(triggers).toContain("CREATE TRIGGER");
    await client.unsafe(triggers);
  });

  test("token makes one shown once, lists it without it, and takes it back", async () => {
    const made = JSON.parse(
      (await cli("token", "--allow", "rows", "--name", "nightly", "--json")).out,
    );
    const listed = await cli("token", "list");
    expect(listed.out).toContain("nightly  rows");
    expect(listed.out).not.toContain(made.token);
    expect((await cli("token", "revoke", made.id)).out).toContain("is taken back");
    expect(await cli("token")).toMatchObject({ code: 2 });
  });

  test("detach makes a copy its own: the rows stay, and the old secret does not start it", async () => {
    expect(await cli("detach")).toMatchObject({ code: 2 });
    const detached = await cli("detach", "--yes");
    expect(detached).toMatchObject({ code: 0 });
    const events = async () => client.unsafe("SELECT 1 FROM syncmesh.events");
    expect(await events()).toHaveLength(0);
    const secret = /^SYNCMESH_SECRET=(\S+)$/m.exec(detached.out)?.[1] ?? "";
    const start = (given: string) =>
      createServer({
        schema,
        procedures,
        secret: given,
        database: drizzle({ client }),
        auth: { user: () => null, memberships: () => [] },
        log: () => undefined,
      });
    await expect(start("5e".repeat(32))).rejects.toThrow("syncmesh detach");
    const server = await start(secret);
    const listed = (await server.api.list({ organizationId: "acme" })).unwrap().data;
    expect(listed.map((note) => note.body).sort()).toEqual(["by SQL", "was here"]);
    // taken in again, as the first start does
    expect((await events()).length).toBeGreaterThan(0);
    await server.close();
  });

  test("a command nobody knows says what there is", async () => {
    expect(
      (await run(["frobnicate"], { connectServer, openTokens, purposes: PURPOSES })).out,
    ).toContain("There is no command");
    expect((await cli("secret")).out).toMatch(
      /^SYNCMESH_SECRET=syncmesh-1-[\w-]+\n[\s\S]*\n([a-z]+ ){23}[a-z]+$/,
    );
  });
});

test("files move asks the running server, and says what moved where", async () => {
  const asked: string[] = [];
  const parts = {
    openTokens,
    purposes: PURPOSES,
    connectServer: (options: Parameters<typeof connectServer>[0]) => ({
      ...connectServer(options),
      files: {
        move: (to: "database" | "store") => {
          asked.push(`${options.url} ${to}`);
          return Promise.resolve(Result.ok({ files: 2, bytes: 3 * 1024 * 1024 }));
        },
      },
    }),
  };
  const url = ["--url", "http://localhost:1/sync"];
  expect(await run(["files", "move", ...url], parts)).toEqual({
    code: 0,
    out: "2 files, 3.0 MB, moved to the store.",
  });
  expect((await run(["files", "move", "--to", "database", ...url], parts)).out).toContain(
    "remove `fileStore` before you empty it",
  );
  expect(asked).toEqual(["http://localhost:1/sync store", "http://localhost:1/sync database"]);
  expect(await run(["files", "move", "--to", "mars", ...url], parts)).toMatchObject({ code: 2 });
});
