import { drizzleTable, ranked, partition, syncSchema } from "@syncmesh/schema";
import { servedReadDdl } from "@syncmesh/storage";
import { expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { pgSchema, pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { z } from "zod";

import { servedReads } from "../served.js";
import { ALICE, POSTGRES_URL, SERVER, runId, served, urlAs } from "./served-fixtures.js";
import { words } from "./words.js";

const { query } = words;

test.skipIf(!POSTGRES_URL)(
  "D43 checks the exact qualified source, even with a shadow on search_path",
  async () => {
    const fx = await served();
    const id = runId();
    const ticketName = "s_" + id,
      chatName = "c_" + id;
    const columns = () => ({ id: text().primaryKey(), owner: text().notNull() });
    const support = pgSchema(ticketName).table("messages", columns());
    const chat = pgSchema(chatName).table("messages", columns());
    const missing = pgSchema("other").table("messages", columns());
    const bare = pgTable("messages", columns());
    const flat = pgTable("legacy_" + id, columns());
    const room = partition("room", { roles: ranked("admin", "owner") });
    const schema = syncSchema({
      tables: {
        supportMessages: drizzleTable(support, {
          partition: room,
          sync: "window",
          allow: ({ deny, owner }) => ({ $default: deny, read: owner("owner") }),
        }),
        chatMessages: drizzleTable(chat, {
          partition: room,
          sync: "window",
          allow: ({ deny, role }) => ({ $default: deny, read: role("admin") }),
        }),
        ["legacy_" + id]: drizzleTable(flat, {
          partition: room,
          sync: "window",
          allow: ({ deny, owner }) => ({ $default: deny, read: owner("owner") }),
        }),
      },
    });
    const client = postgres(urlAs(fx.roles.login, fx.roles.password), { max: 1 });
    try {
      for (const group of [ticketName, chatName]) {
        await fx.pg.unsafe(`CREATE SCHEMA "${group}"`);
        await fx.pg.unsafe(
          `CREATE TABLE "${group}".messages (id text PRIMARY KEY, owner text NOT NULL)`,
        );
        await fx.pg.unsafe(`INSERT INTO "${group}".messages VALUES ('1','alice'),('2','bob')`);
      }
      for (const group of ["public", ticketName]) {
        await fx.pg.unsafe(
          `CREATE TABLE "${group}".legacy_${id} (id text PRIMARY KEY, owner text NOT NULL)`,
        );
        await fx.pg.unsafe(`INSERT INTO "${group}".legacy_${id} VALUES ($1,'alice')`, [group]);
      }
      for (const ddl of servedReadDdl(schema, { role: fx.roles.reader, grantTo: fx.roles.login }))
        await fx.pg.unsafe(ddl);
      await client.unsafe(`SET search_path = "${ticketName}", public`);
      const page = query.input(z.object({}));
      const source = servedReads({
        schema,
        db: drizzle({ client }),
        principal: ALICE,
        self: SERVER,
        readRole: fx.roles.reader,
        onCommit: () => () => undefined,
        router: {
          support: page.handler(({ db }) =>
            db.select().from(support).where(eq(support.id, "1")).orderBy(support.id).limit(5),
          ),
          rls: page.handler(({ db }) =>
            db
              .select({
                id: flat.id,
                visible: sql`(SELECT count(*)::text FROM ${support}) || '/' || (SELECT count(*)::text FROM ${chat})`,
              })
              .from(flat)
              .limit(1),
          ),
          chat: page.handler(({ db }) => db.select().from(chat).orderBy(chat.id).limit(5)),
          missing: page.handler(({ db }) => db.select().from(missing).limit(5)),
          bare: page.handler(({ db }) => db.select().from(bare).limit(5)),
          legacy: page.handler(({ db }) => db.select().from(flat).limit(5)),
        },
      });
      const read = (path: string) => source.readPage({ path, input: {} });
      const allowed = (await read("support")).unwrap();
      expect(allowed.rows.map((row) => row.key)).toEqual(["1"]);
      expect(allowed.tables.has(ticketName + ".messages")).toBe(true);
      expect(allowed.tables.has(chatName + ".messages")).toBe(false);
      const counts = (await read("rls")).unwrap().rows[0];
      expect(counts && Object.fromEntries(counts.row)["visible"]).toBe("1/0");
      expect((await read("chat")).unwrap().rows).toEqual([]);
      expect((await read("legacy")).unwrap().rows.map((row) => row.key)).toEqual(["public"]);
      for (const path of ["missing", "bare"]) {
        const result = await read(path);
        expect(result.isErr() && result.error.message).toContain("is not served");
      }
    } finally {
      await client.end();
      for (const group of [ticketName, chatName])
        await fx.pg.unsafe(`DROP SCHEMA IF EXISTS "${group}" CASCADE`);
      await fx.pg.unsafe(`DROP TABLE IF EXISTS public.legacy_${id}`);
      await fx.close();
    }
  },
);
