import { eq, max } from "drizzle-orm";
import { z } from "zod";

import { Id } from "../domain.js";
import { record } from "../history.js";
import { mutation, workspace } from "../schema.js";
import { issue } from "../tables.js";

/**
 * Gives an issue the next number of its team: `ENG-42`. The server calls it for each issue as the
 * issue arrives (`server/index.ts`); on a device the rule on `issue` refuses it, because only the
 * server holds every team's issues, and only there is `max + 1` a number nobody else is giving.
 *
 * An issue that has a number keeps it, so an issue handed over twice does not use two.
 */
export const number = mutation
  .partition(workspace)
  .input(z.object({ id: Id }))
  .handler(async ({ input, db, user }) => {
    const [row] = await db.select().from(issue).where(eq(issue.id, input.id));
    if (row === undefined || row.number !== null) return;
    // `max` passes over the issues that have none, which `ORDER BY number DESC` does on one
    // database and not on the other
    const [highest] = await db
      .select({ number: max(issue.number) })
      .from(issue)
      .where(eq(issue.teamId, row.teamId));
    const next = (highest?.number ?? 0) + 1;
    await db.update(issue).set({ number: next }).where(eq(issue.id, input.id));
    await record(db, {
      issueId: input.id,
      actorId: user.id,
      kind: "numbered",
      to: String(next),
      when: new Date(),
    });
  });
