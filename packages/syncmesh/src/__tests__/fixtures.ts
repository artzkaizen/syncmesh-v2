import type { Schedule } from "@syncmesh/procedures/device";

import { Temporal } from "@syncmesh/temporal";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { partition, ranked, syncSchema } from "syncmesh";
import { z } from "zod";

export const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
  authorId: text().notNull(),
});

/** Above the roles a person holds is the server's own node, until an event can name its user. */
export const organization = partition("organization", {
  roles: ranked("server", "admin", "member"),
});

export const schema = syncSchema({
  user: z.object({ name: z.string() }),
  tables: {
    notes: {
      table: notes,
      partition: organization,
      allow: ({ user, row, and, or, eq: same }) => ({
        read: user.role("member"),
        insert: or(user.role("server"), and(user.role("member"), same(row.authorId, user.id))),
        update: same(row.authorId, user.id),
        delete: user.role("admin"),
      }),
    },
  },
});

const { query, mutation } = schema;

export const procedures = {
  notes: {
    list: query.partition(organization).handler(({ db }) => db.select().from(notes)),
    add: mutation
      .partition(organization)
      .input(z.object({ id: z.string(), body: z.string() }))
      .handler(async ({ db, input, user }) => {
        await db.insert(notes).values({ id: input.id, body: input.body, authorId: user.id });
      }),
    remove: mutation
      .partition(organization)
      .input(z.object({ id: z.string() }))
      .handler(async ({ db, input }) => {
        await db.delete(notes).where(eq(notes.id, input.id));
      }),
  },
};

export const T0 = Temporal.Instant.from("2026-12-19T09:00:00Z");
export const hours = (n: number) => Temporal.Duration.from({ hours: n });

/**
 * A clock a test moves, and the timers that run by it: the engine's `now` seam and the client's
 * `schedule` seam, so no test waits for time to pass.
 */
export const createTime = (start = T0) => {
  let now = start;
  const pending = new Set<{ readonly at: Temporal.Instant; readonly run: () => void }>();
  const schedule: Schedule = (run, after) => {
    const timer = { at: now.add(after), run };
    pending.add(timer);
    return () => void pending.delete(timer);
  };
  return {
    now: () => now,
    schedule,
    /** Moves the clock on and runs whatever came due on the way, oldest first. */
    advance: (by: Temporal.Duration): void => {
      now = now.add(by);
      const due = [...pending]
        .filter((timer) => Temporal.Instant.compare(timer.at, now) <= 0)
        .sort((a, b) => Temporal.Instant.compare(a.at, b.at));
      for (const timer of due) {
        pending.delete(timer);
        timer.run();
      }
    },
  };
};

/** Waits for work already started to finish: turns of the event loop, never a stretch of time. */
export const until = async (holds: () => boolean | Promise<boolean>, turns = 2000) => {
  for (let turn = 0; turn < turns; turn += 1) {
    if (await holds()) return true;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  return false;
};
