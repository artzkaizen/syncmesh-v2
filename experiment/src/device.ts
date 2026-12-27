import type { LinkRanking, Transport } from "@syncmesh/transport";

import { createPlaintextVault } from "@syncmesh/client";
import { openClient } from "@syncmesh/procedures/device";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { eq } from "drizzle-orm";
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
const task = z.object({ id: z.string(), title: z.string() });
const procedures = {
  add: schema.mutation
    .partition(event)
    .input(task)
    .handler(async ({ db, input }) => {
      await db.insert(tasks).values(input);
    }),
  rename: schema.mutation
    .partition(event)
    .input(task)
    .handler(async ({ db, input }) => {
      await db.update(tasks).set({ title: input.title }).where(eq(tasks.id, input.id));
    }),
};

export interface DeviceOptions {
  readonly name: string;
  readonly ranking: LinkRanking;
  readonly about: string;
  readonly transports: (record: ReturnType<typeof createChangeLog>) => readonly Transport[];
  readonly write: (line: string) => void;
  /** Where it keeps its copy, for one whose app starts again; in memory, where nothing is said. */
  readonly file?: string | undefined;
  /** By how many milliseconds its clock is ahead. */
  readonly aheadMs?: number;
}

/** One member of the staff of an event, whose device records its run. */
export const openDevice = (options: DeviceOptions) => {
  const { name, ranking, about, transports, write, file = ":memory:", aheadMs = 0 } = options;
  const record = createChangeLog({ about, device: name, ranking, write });
  const driver = bunSqliteDriver(file);
  let knock = (): void => undefined;
  const client = openClient(
    {
      access: sharedKey("the staff of one event", {
        partition: event.membership("venue", "staff"),
      }),
      clock: () => Temporal.Now.instant().add({ milliseconds: aheadMs }),
      log: record.log,
      procedures,
      schema,
      storage: { dialect: "sqlite", driver },
      transports: transports(record),
      "~ranking": ranking,
    },
    {
      knocks: [
        (wake) => {
          knock = wake;
          return () => (knock = () => undefined);
        },
      ],
      vault: createPlaintextVault(),
    },
  );
  return {
    record,
    add: async (id: string, more = ""): Promise<void> => {
      const title = `Task ${id} at the gate${more}`;
      (await client.api.add({ eventId: "venue", id, title })).unwrap();
    },
    rename: async (id: string, title: string): Promise<void> => {
      (await client.api.rename({ eventId: "venue", id, title })).unwrap();
    },
    /** What the app would show: every row as it is here, one after the other. */
    rows: async (): Promise<string> =>
      JSON.stringify(await driver.all("SELECT * FROM tasks ORDER BY id")),
    reaches: () => client.devices.get().length,
    /** The phone says that its network changed, as phones do. */
    knock: (): void => knock(),
    close: client.close,
  };
};
