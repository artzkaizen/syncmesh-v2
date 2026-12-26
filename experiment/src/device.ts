import type { LinkRanking, Transport } from "@syncmesh/transport";

import { createPlaintextVault } from "@syncmesh/client";
import { openClient } from "@syncmesh/procedures/device";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, sharedKey, syncSchema } from "syncmesh";
import { z } from "zod";

import { createChangeLog } from "./change-log.js";

const tasks = sqliteTable("tasks", {
  id: text().primaryKey(),
  eventId: text().notNull(),
  title: text().notNull(),
});
const event = partition("event", { roles: ranked("lead", "staff") });
const schema = syncSchema({
  tables: {
    tasks: {
      table: tasks,
      partition: event,
      allow: ({ user }) => ({ read: user.role("staff"), write: user.role("staff") }),
    },
  },
});
const procedures = {
  add: schema.mutation
    .partition(event)
    .input(z.object({ id: z.string(), title: z.string() }))
    .handler(async ({ db, input }) => {
      await db.insert(tasks).values(input);
    }),
};

/** One member of the staff of an event, whose device records its run. */
export const openDevice = (options: {
  readonly name: string;
  readonly ranking: LinkRanking;
  readonly about: string;
  readonly transports: (record: ReturnType<typeof createChangeLog>) => readonly Transport[];
  readonly write: (line: string) => void;
}) => {
  const { name, ranking, about, transports, write } = options;
  const record = createChangeLog({ about, device: name, ranking, write });
  const client = openClient(
    {
      access: sharedKey("the staff of one event", {
        partition: event.membership("venue", "staff"),
      }),
      log: record.log,
      procedures,
      schema,
      storage: { dialect: "sqlite", driver: bunSqliteDriver(":memory:") },
      transports: transports(record),
      "~ranking": ranking,
    },
    { vault: createPlaintextVault() },
  );
  let count = 0;
  return {
    record,
    add: async (): Promise<void> => {
      count += 1;
      const id = `${name}-${String(count)}`;
      (await client.api.add({ eventId: "venue", id, title: `Task ${id} at the gate` })).unwrap();
    },
    reaches: () => client.devices.get().length,
    close: client.close,
  };
};
