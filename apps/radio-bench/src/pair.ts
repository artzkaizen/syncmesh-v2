import type { FileRef } from "syncmesh";

import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { fileRef, partition, ranked, sharedKey, syncSchema } from "syncmesh";
import { createClient } from "syncmesh/expo";
import { awdl, ble, hotspot, lan, wifiAware } from "syncmesh/transports";
import { z } from "zod";

const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  benchId: text().notNull(),
  from: text().notNull(),
  file: text({ mode: "json" }).$type<FileRef>(),
});
const bench = partition("bench", { roles: ranked("admin", "member") });
const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: bench,
      files: { file: {} },
      allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
    },
  },
});
const procedures = {
  add: schema.mutation
    .partition(bench)
    .input(z.object({ id: z.string(), from: z.string(), file: fileRef().optional() }))
    .handler(async ({ db, input }) => {
      await db.insert(notes).values(input);
    }),
  list: schema.query.partition(bench).handler(({ db }) => db.select().from(notes)),
};

/** Every phone that runs this app is in one partition, and says what happens to its links. */
export const client = createClient({
  schema,
  procedures,
  access: sharedKey("the phones of the radio bench", {
    partition: bench.membership("bench", "admin"),
  }),
  transports: [ble(), lan(), awdl(), wifiAware(), hotspot()],
  log: (entry) => console.log(`BENCH log ${entry.level} ${entry.message}`),
});
export const { api } = client;
