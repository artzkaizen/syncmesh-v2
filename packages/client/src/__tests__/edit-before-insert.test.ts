import { ladder, partition, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { createIdentity } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { createMesh } from "../harness.js";
import { sqlite } from "../index.js";

const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  body: text().notNull(),
  number: integer(),
});
const org = partition("org", { roles: ladder("member") });
const schema = () =>
  syncSchema({
    tables: {
      notes: {
        columns: { id: t.text().primaryKey(), body: t.text(), number: t.integer().nullable() },
        partition: org,
        allow: ({ role }) => ({ $default: role("member") }),
      },
    },
  });

const node = async (n: number) =>
  (
    await createMesh({
      schema: schema(),
      identity: createIdentity(Uint8Array.from({ length: 32 }, (_, i) => n + i)).unwrap(),
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    })
  ).unwrap();

describe("an edit that is folded before its row's insert", () => {
  test("is no row until the insert arrives, and then one row with the edit merged in", async () => {
    const [author, editor, late] = await Promise.all([node(1), node(60), node(120)]);
    await author.on("org:acme").unwrap().db.insert(notes).values({ id: "n1", body: "from a" });
    const insert = (await author.engine.eventsSince(new Map())).unwrap();
    (await editor.engine.receiveBatch(insert)).unwrap();
    await editor
      .on("org:acme")
      .unwrap()
      .db.update(notes)
      .set({ number: 1 })
      .where(eq(notes.id, "n1"));
    const edit = (await editor.engine.eventsSince(new Map()))
      .unwrap()
      .filter((entry) => entry.event.peerId === editor.engine.peerId);

    // the other author's edit first, as a catch-up paged by author hands it over
    const rows = () => late.on("org:acme").unwrap().db.select().from(notes);
    (await late.engine.receiveBatch(edit)).unwrap();
    // it used to be written as a row whose key was NULL, which the insert then sat beside for good
    expect(await rows()).toEqual([]);
    (await late.engine.receiveBatch(insert)).unwrap();
    expect(await rows()).toEqual([{ id: "n1", body: "from a", number: 1 }]);
    await Promise.all([author.stop(), editor.stop(), late.stop()]);
  });
});
