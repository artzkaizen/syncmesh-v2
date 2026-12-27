import type { InferInsertModel, Table as DrizzleTable } from "drizzle-orm";

import {
  commentRows,
  draftWith,
  feedRows,
  issueRows,
  labelRows,
  memberRows,
  projectRows,
  reactionRows,
  tagRows,
  teamRows,
} from "./seed-rows.js";
import {
  activity,
  comment,
  issue,
  issueLabel,
  label,
  member,
  project,
  reaction,
  team,
} from "./tables.js";

/**
 * A workspace worth looking at: three teams, twelve people, six projects, and issues with labels,
 * comments, reactions and a history. The same options give the same rows, every time.
 */
export interface SeedOptions {
  /** Fixes the generator. The same number is the same workspace, every time. */
  readonly seed?: number;
  /** How many issues to make. 120 is enough for a board that scrolls and a list that virtualises. */
  readonly issues?: number;
  /** The instant the workspace is seeded "now"; everything else is dated backwards from it. */
  readonly now?: Date;
  /** Whom every seeded comment and reaction is by. */
  readonly as?: string;
}

/** What was made, by id, so a test or a devtool can ask about it without querying for it. */
export interface SeededWorkspace {
  readonly teamIds: Readonly<Record<string, string>>;
  readonly memberIds: readonly string[];
  readonly labelIds: readonly string[];
  readonly projectIds: readonly string[];
  readonly issueIds: readonly string[];
}

/** The one member of a server this uses: a server in a process of its own and a test's have it. */
interface Importing {
  readonly import: ImportRows;
}
type ImportRows = <T extends DrizzleTable>(
  table: T,
  rows: Iterable<InferInsertModel<T>>,
) => Promise<{ readonly unwrap: () => object }>;

const DEFAULT_NOW = new Date("2026-09-01T09:00:00Z");
const DEFAULT_SEED = 20_260_901;

/** Writes the workspace as the server's own rows, which is how rows that already exist come in. */
export async function seedWorkspace(
  server: Importing,
  options: SeedOptions = {},
): Promise<SeededWorkspace> {
  const now = options.now ?? DEFAULT_NOW;
  const draft = draftWith(options.seed ?? DEFAULT_SEED, now, options.as ?? "acct_ada");

  const teams = teamRows();
  const teamIds = Object.fromEntries(teams.map((row) => [row.key, row.id]));
  const members = memberRows();
  const memberIds = members.map((row) => row.id);
  const labels = labelRows(teamIds);
  const projects = projectRows(draft, teamIds, memberIds);
  const issues = issueRows(draft, options.issues ?? 120, teamIds, projects, memberIds);
  const tags = tagRows(draft, issues, labels);
  const comments = commentRows(draft, issues);
  const reactions = reactionRows(draft, comments);

  // what a row names goes in before it, so no device is sent a comment on an issue it lacks
  (await server.import(team, teams)).unwrap();
  (await server.import(member, members)).unwrap();
  (await server.import(label, labels)).unwrap();
  (await server.import(project, projects)).unwrap();
  (await server.import(issue, issues)).unwrap();
  (await server.import(issueLabel, tags)).unwrap();
  (await server.import(comment, comments)).unwrap();
  (await server.import(reaction, reactions)).unwrap();
  (await server.import(activity, feedRows(issues))).unwrap();

  return {
    teamIds,
    memberIds,
    labelIds: labels.map((row) => row.id),
    projectIds: projects.map((row) => row.id),
    issueIds: issues.map((row) => row.id),
  };
}
