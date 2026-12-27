import type { Procedure } from "@syncmesh/kernel";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- a procedure is a `table.op` label */
/** One row of a table the server hands out row by row, as it stands, for each device that may have it. */
export const SHOW = "rows.show" as Procedure;
/** What a write that also touched such a table said of the tables beside it. */
export const BESIDE = "rows.beside" as Procedure;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/** Writes that say again, for devices, what one before them did: `server.watch` has told of it. */
export const SAID_AGAIN: ReadonlySet<Procedure> = new Set([SHOW, BESIDE]);
