import { partition, ranked, syncSchema } from "syncmesh";
import { z } from "zod";

import { ACTIVITY_KIND, ISSUE_STATUS, PROJECT_STATUS, REACTION_SUBJECT, ROLES } from "./domain.js";
import {
  activity,
  comment,
  disclosure,
  issue,
  issueLabel,
  label,
  member,
  project,
  reaction,
  team,
} from "./tables.js";

/**
 * The workspace: the unit a device joins and leaves, and the only one. Teams, projects and labels
 * are rows inside it. A team as a partition of its own would make moving somebody between teams a
 * resync, and "everything assigned to me" a query nobody could write.
 *
 * The roles are ranked, senior first: a rule that asks for `member` lets owners and admins in too.
 */
export const workspace = partition("workspace", {
  roles: ranked(...ROLES),
});

/**
 * An embargoed security report, each in a partition of its own that no server can read. The
 * tracker itself is not sealed: numbering issues, reports and corrections need a server that reads.
 */
export const embargo = partition("embargo", {
  sealed: true,
  roles: ranked(...ROLES),
});

/** What syncs, and who may do what to it. Every device judges these rules, and so does the server. */
export const schema = syncSchema({
  presence: {
    /**
     * Who is looking at an issue, and whether they are mid-sentence. Presence and not a table: it
     * is true while a tab is open and false the moment a lid closes.
     */
    viewing: {
      partition: workspace,
      value: z.object({ issueId: z.string(), typing: z.boolean() }),
      ttl: { seconds: 15 },
    },
  },

  tables: {
    /** Only an admin shapes the workspace. A guest, a contractor on one project, reads. */
    team: {
      table: team,
      partition: workspace,
      allow: ({ user }) => ({ read: user.role("guest"), write: user.role("admin") }),
    },

    /** A person edits their own profile; an admin edits anyone's, and adds and removes people. */
    member: {
      table: member,
      partition: workspace,
      allow: ({ user, row, or, eq }) => ({
        read: user.role("guest"),
        insert: user.role("admin"),
        update: or(eq(row.id, user.id), user.role("admin")),
        delete: user.role("admin"),
      }),
    },

    /** Any member makes a project and moves it along. Deleting one takes a quarter's work with it. */
    project: {
      table: project,
      partition: workspace,
      check: ({ row, inArray }) => inArray(row.status, PROJECT_STATUS),
      allow: ({ user }) => ({
        read: user.role("guest"),
        insert: user.role("member"),
        update: user.role("member"),
        delete: user.role("admin"),
      }),
    },

    label: {
      table: label,
      partition: workspace,
      allow: ({ user }) => ({
        read: user.role("guest"),
        insert: user.role("member"),
        update: user.role("member"),
        delete: user.role("admin"),
      }),
    },

    /**
     * The number is the server's to give, and the rule is how that is said: a member's update may
     * not change it, so a client that hands itself `ENG-1` is refused by every device. `views` is
     * a counter: two people who open an issue while apart have both opened it.
     */
    issue: {
      table: issue,
      partition: workspace,
      merge: { views: "counter" },
      check: ({ row, and, gte, lte, inArray }) =>
        and(inArray(row.status, ISSUE_STATUS), gte(row.priority, 0), lte(row.priority, 4)),
      allow: ({ user, row, and, eq, isNull, unchanged }) => ({
        read: user.role("guest"),
        insert: and(user.role("member"), isNull(row.number), eq(row.creatorId, user.id)),
        update: and(user.role("member"), unchanged(row.number)),
        delete: user.role("admin"),
      }),
    },

    /** A label is put on or taken off; there is nothing on the row to edit. */
    issuelabel: {
      table: issueLabel,
      partition: workspace,
      follows: { table: issue, column: issueLabel.issueId },
      allow: ({ user, never }) => ({
        read: user.role("guest"),
        insert: user.role("member"),
        update: never,
        delete: user.role("member"),
      }),
    },

    /**
     * A comment is its author's to write and to change, and nobody else's. An admin may delete
     * anyone's, which is moderation, and may not rewrite what somebody said.
     */
    comment: {
      table: comment,
      partition: workspace,
      follows: { table: issue, column: comment.issueId },
      allow: ({ user, row, or, and, eq }) => ({
        read: user.role("guest"),
        insert: and(user.role("member"), eq(row.authorId, user.id)),
        update: eq(row.authorId, user.id),
        delete: or(eq(row.authorId, user.id), user.role("admin")),
      }),
    },

    /** You add and take back your own reaction. */
    reaction: {
      table: reaction,
      partition: workspace,
      check: ({ row, inArray }) => inArray(row.subject, REACTION_SUBJECT),
      allow: ({ user, row, and, eq, never }) => ({
        read: user.role("guest"),
        insert: and(user.role("member"), eq(row.actorId, user.id)),
        update: never,
        delete: eq(row.actorId, user.id),
      }),
    },

    /** History is appended and never touched again. */
    activity: {
      table: activity,
      partition: workspace,
      check: ({ row, inArray }) => inArray(row.kind, ACTIVITY_KIND),
      allow: ({ user, never }) => ({
        read: user.role("guest"),
        insert: user.role("member"),
        update: never,
        delete: never,
      }),
    },

    disclosure: {
      table: disclosure,
      partition: embargo,
      allow: ({ user }) => ({ read: user.role("admin"), write: user.role("admin") }),
    },
  },
});

export const { query, mutation } = schema;
