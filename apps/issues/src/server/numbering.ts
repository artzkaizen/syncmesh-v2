import type { Server } from "syncmesh/server";

import type { Procedures } from "../procedures.js";

import { issue } from "../tables.js";

/** The two members of a server this uses. */
type Numbering = Pick<Server<Procedures>, "api" | "watch">;

/**
 * `ENG-42`: gives each issue its number as it arrives. The server hands its watcher one change at a
 * time and in the order they arrived, so no two issues are given one number.
 */
export const numberIssues = (server: Numbering): (() => void) =>
  server.watch(issue, async ({ row }) => {
    if (row === undefined || row.number !== null) return;
    const numbered = await server.api.issues.number({ workspaceId: row.workspaceId, id: row.id });
    // thrown, so the watch hands the issue over again rather than leaving it without a number
    if (numbered.isErr()) throw numbered.error;
  });
