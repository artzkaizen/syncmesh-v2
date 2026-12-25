import { asc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { Id, IssueStatus, Priority } from "../domain.js";
import { record } from "../history.js";
import { between } from "../rank.js";
import { mutation, workspace } from "../schema.js";
import { issue } from "../tables.js";

/**
 * The writes to an issue. Who is writing is `user`, which the server signed for the device: no call
 * says it, so nobody can say it of somebody else. Each write carries its line of history with it, and
 * the two arrive together or not at all.
 */

const NewIssue = z.object({
  teamId: Id,
  title: z.string().min(1).max(256),
  description: z.string().max(20_000).optional(),
  status: IssueStatus.optional(),
  priority: Priority.optional(),
  assigneeId: Id.nullable().optional(),
  projectId: Id.nullable().optional(),
  parentId: Id.nullable().optional(),
  estimate: z.int().min(0).max(21).nullable().optional(),
  dueDate: z.iso.datetime().nullable().optional(),
});

/**
 * Files an issue, at the top of its team. It arrives with no `number`: the server gives it one when
 * it gets there, and until then it is filed and usable without.
 */
export const create = mutation
  .partition(workspace)
  .input(NewIssue)
  .handler(async ({ input, db, user }) => {
    const now = new Date();
    const [top] = await db
      .select({ rank: issue.rank })
      .from(issue)
      .where(eq(issue.teamId, input.teamId))
      .orderBy(asc(issue.rank), asc(issue.id))
      .limit(1);
    const id = crypto.randomUUID();
    await db.insert(issue).values({
      id,
      number: null,
      teamId: input.teamId,
      projectId: input.projectId ?? null,
      parentId: input.parentId ?? null,
      title: input.title,
      description: input.description ?? "",
      status: input.status ?? "triage",
      priority: input.priority ?? 0,
      assigneeId: input.assigneeId ?? null,
      creatorId: user.id,
      estimate: input.estimate ?? null,
      dueDate: input.dueDate == null ? null : new Date(input.dueDate),
      rank: between(null, top?.rank ?? null),
      views: 0,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      completedAt: null,
    });
    await record(db, { issueId: id, actorId: user.id, kind: "created", when: now });
    return { id };
  });

/** The fields a person edits in the detail panel. Only what was named is written. */
export const edit = mutation
  .partition(workspace)
  .input(
    z.object({
      id: Id,
      title: z.string().min(1).max(256).optional(),
      description: z.string().max(20_000).optional(),
      priority: Priority.optional(),
      estimate: z.int().min(0).max(21).nullable().optional(),
      dueDate: z.iso.datetime().nullable().optional(),
      projectId: Id.nullable().optional(),
    }),
  )
  .handler(async ({ input, db, user }) => {
    const now = new Date();
    const { id, workspaceId: _, dueDate, ...rest } = input;
    const actorId = user.id;
    const patch = { ...rest, updatedAt: now };
    if (dueDate !== undefined)
      Object.assign(patch, { dueDate: dueDate === null ? null : new Date(dueDate) });
    await db.update(issue).set(patch).where(eq(issue.id, id));
    if (rest.title !== undefined)
      await record(db, { issueId: id, actorId, kind: "title", to: rest.title, when: now });
    if (rest.priority !== undefined)
      await record(db, {
        issueId: id,
        actorId,
        kind: "priority",
        to: String(rest.priority),
        when: now,
      });
    return { id };
  });

/**
 * Status and manual order in one write, because a drag across a board is one gesture. Splitting
 * them would leave a window in which the card is in the new column at the old rank — visible on
 * every other device, for as long as the second event takes to arrive.
 *
 * `previousId` and `nextId` are the neighbours the card was dropped between, as the UI already
 * knows them; `null` on either side is the end of the list. The handler reads their ranks rather
 * than trusting a rank from the client, so the key is computed against what *this* device
 * currently believes the order to be.
 */
export const move = mutation
  .partition(workspace)
  .input(
    z.object({
      id: Id,
      status: IssueStatus.optional(),
      previousId: Id.nullable().optional(),
      nextId: Id.nullable().optional(),
    }),
  )
  .handler(async ({ input, db, user }) => {
    const now = new Date();
    const rankOf = async (id: string | null) => {
      if (id === null) return null;
      const [row] = await db.select({ rank: issue.rank }).from(issue).where(eq(issue.id, id));
      return row?.rank ?? null;
    };
    const before = await rankOf(input.previousId ?? null);
    const after = await rankOf(input.nextId ?? null);
    const patch = { rank: between(before, after), updatedAt: now };
    if (input.status !== undefined) Object.assign(patch, statusPatch(input.status, now));
    await db.update(issue).set(patch).where(eq(issue.id, input.id));
    if (input.status !== undefined)
      await record(db, {
        issueId: input.id,
        actorId: user.id,
        kind: "status",
        to: input.status,
        when: now,
      });
    return { id: input.id, rank: patch.rank };
  });

/** The timestamps a status change implies, so "when did this start" is a column and not a scan. */
const statusPatch = (status: IssueStatus, now: Date) => ({
  status,
  startedAt: status === "started" ? now : null,
  completedAt: status === "done" || status === "canceled" ? now : null,
});

/** Status on its own — the keyboard shortcut, as against the drag. */
export const setStatus = mutation
  .partition(workspace)
  .input(z.object({ id: Id, status: IssueStatus }))
  .handler(async ({ input, db, user }) => {
    const now = new Date();
    const [current] = await db
      .select({ status: issue.status })
      .from(issue)
      .where(eq(issue.id, input.id));
    await db
      .update(issue)
      .set({ ...statusPatch(input.status, now), updatedAt: now })
      .where(eq(issue.id, input.id));
    await record(db, {
      issueId: input.id,
      actorId: user.id,
      kind: "status",
      from: current?.status ?? null,
      to: input.status,
      when: now,
    });
    return { id: input.id };
  });

/** Assignment, including unassignment — `null` is a value here, not an omission. */
export const assign = mutation
  .partition(workspace)
  .input(z.object({ id: Id, assigneeId: Id.nullable() }))
  .handler(async ({ input, db, user }) => {
    const now = new Date();
    const [current] = await db
      .select({ assigneeId: issue.assigneeId })
      .from(issue)
      .where(eq(issue.id, input.id));
    await db
      .update(issue)
      .set({ assigneeId: input.assigneeId, updatedAt: now })
      .where(eq(issue.id, input.id));
    await record(db, {
      issueId: input.id,
      actorId: user.id,
      kind: "assignee",
      from: current?.assigneeId ?? null,
      to: input.assigneeId,
      when: now,
    });
    return { id: input.id };
  });

/**
 * Opening an issue counts as a view.
 *
 * The one column here that is not last-writer-wins. Written as plain SQL — `views + 1` — and
 * merged as a PN-counter, because the delta is what the engine captures, not the result: two
 * people opening the same issue on two planes have both opened it, and a column that kept only
 * the newer `1` would be quietly wrong in a way nobody ever notices.
 *
 * Reactions are *not* modelled this way, on purpose. A reaction has a name attached and can be
 * taken back, so it is a row; a view has neither, and a row per view is unbounded rubbish in a
 * log that replays forever. The test is whether the thing being counted has an identity.
 *
 * `updatedAt` is deliberately left alone: a view is not an edit, and bumping it would float every
 * issue anyone glanced at to the top of "recently updated".
 *
 * **What counts as an opening is the caller's to decide, and it is not "every mount".** This
 * procedure is the increment and nothing else — call it twice and the column moves twice, which is
 * what a counter is for. The screen coalesces to one view per issue per tab; `app/detail.tsx`'s
 * `counted` says why, and the number it replaced is why it says it at length.
 */
export const view = mutation
  .partition(workspace)
  .input(z.object({ id: Id }))
  .handler(async ({ input, db }) => {
    await db
      .update(issue)
      .set({ views: sql`${issue.views} + 1` })
      .where(eq(issue.id, input.id));
    return { id: input.id };
  });

/** Deleting an issue is an admin's; the manifest refuses it to anyone else. */
export const remove = mutation
  .partition(workspace)
  .input(z.object({ id: Id }))
  .handler(async ({ input, db }) => {
    await db.delete(issue).where(eq(issue.id, input.id));
    return { id: input.id };
  });
