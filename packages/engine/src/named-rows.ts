import type { Change } from "@syncmesh/kernel";

import { requestedRow } from "./moves.js";
import { placedBy } from "./placed.js";
import { type RowKeys, withheldBy } from "./withheld.js";

/** The rows of the app's tables a change to a reserved one hides, brings back or puts elsewhere. */
export const namedBy = (change: Change): RowKeys =>
  new Map([...withheldBy(change), ...placedBy(change)]);

/** The rows judging or folding a change reads beside the row it writes. */
export const readBeside = (change: Change): RowKeys =>
  new Map([...namedBy(change), ...requestedRow(change)]);
