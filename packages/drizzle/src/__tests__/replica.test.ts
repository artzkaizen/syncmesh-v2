import { syncSchema, t, type Row } from "@syncmesh/schema";
import { tableDdl } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { getTableName } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { sqliteReplica } from "../index.js";

test("the SQLite replica uses the declared name, key, nullable columns and codecs", async () => {
  const schema = syncSchema({
    schemas: {
      support: {
        messages: {
          columns: {
            id: t.text().primaryKey(),
            body: t.text().nullable(),
            count: t.integer(),
            score: t.float(),
            sent: t.boolean(),
            at: t.timestamp(),
            payload: t.json<{ team: string }>(),
            data: t.blob(),
          },
        },
      },
    },
  });
  const table = schema.support.messages;
  const messages = sqliteReplica(table);
  expect(getTableName(messages)).toBe("support__messages");
  expect(messages.id.primary).toBe(true);
  using sqlite = new Database(":memory:");
  sqlite.run(tableDdl(table));
  const db = drizzle({ client: sqlite });
  const row: Row<typeof table> = {
    id: "1",
    body: null,
    count: 10,
    score: 1.5,
    sent: true,
    at: Temporal.Instant.fromEpochMilliseconds(42),
    payload: { team: "ops" },
    data: new Uint8Array([0, 255]),
  };
  await db.insert(messages).values(row);
  const rows: readonly Row<typeof table>[] = await db.select().from(messages);
  expect(rows[0]?.at.epochMilliseconds).toBe(42);
  expect(rows[0]).toEqual(row);
});
