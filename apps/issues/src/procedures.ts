import { labels, members, projects, teams } from "./procedures/catalog.js";
import { number } from "./procedures/numbering.js";
import * as reads from "./procedures/reads.js";
import { comments as commentWrites, history, issueLabels, reactions } from "./procedures/social.js";
import * as writes from "./procedures/writes.js";

/**
 * What the tracker can do. Every one of these runs on the device that calls it, and `issues.number`
 * is called by the server alone (`server/numbering.ts`).
 */
export const issues = {
  list: reads.list,
  board: reads.board,
  get: reads.get,
  search: reads.search,
  counts: reads.counts,
  assigned: reads.assigned,
  summary: reads.summary,
  labels: reads.labels,
  labelTotals: reads.labelTotals,

  create: writes.create,
  edit: writes.edit,
  move: writes.move,
  setStatus: writes.setStatus,
  assign: writes.assign,
  view: writes.view,
  remove: writes.remove,

  number,
};

/** The thread and the three writes over it, in one place, because a UI treats them as one. */
export const comments = { forIssue: reads.thread, total: reads.threadCount, ...commentWrites };

export { history, issueLabels, labels, members, projects, reactions, teams };

/** The procedures, for the client and the server. */
export const procedures = {
  issues,
  comments,
  reactions,
  issueLabels,
  history,
  teams,
  members,
  projects,
  labels,
};

export type Procedures = typeof procedures;
