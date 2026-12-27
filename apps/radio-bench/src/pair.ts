import type { PhoneTrial } from "@syncmesh/experiment/trial-link";
import type { FileRef } from "syncmesh";

import { createChangeLog } from "@syncmesh/experiment/change-log";
import { createCounted } from "@syncmesh/experiment/counted";
import { relayTransport, webSocketDial } from "@syncmesh/relay/client";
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
const access = sharedKey("the phones of the radio bench", {
  partition: bench.membership("bench", "admin"),
});

/**
 * Every phone that runs this app is in one partition, and says what happens to its links.
 *
 * @param trial What the computer asked for, where the app was opened for a run: then the phone has
 *   Bluetooth, the network and the relay, ranks its links as asked, and records every change.
 */
export const openBench = (trial?: PhoneTrial) => {
  if (trial === undefined)
    return {
      client: createClient({
        schema,
        procedures,
        access,
        transports: [ble(), lan(), awdl(), wifiAware(), hotspot()],
        log: (entry) => console.log(`BENCH log ${entry.level} ${entry.message}`),
      }),
    };
  const record = createChangeLog({
    about: trial.about,
    device: trial.name,
    // on the computer's clock, so that what two phones say can be set side by side
    now: () => Date.now() - trial.aheadMs,
    ranking: trial.ranking,
    write: (line) => console.log(`TRIAL ${line}`),
  });
  const online =
    trial.relay === undefined
      ? []
      : [
          relayTransport({
            dial: createCounted(webSocketDial(trial.relay), record.relayed),
            name: "relay",
          }),
        ];
  const client = createClient({
    schema,
    procedures,
    access,
    transports: [ble(), lan(), ...online],
    log: record.log,
    "~ranking": trial.ranking,
  });
  return { client, record, trial };
};
export type Bench = ReturnType<typeof openBench>;
