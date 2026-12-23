import { useRef } from "react";

import type { IssueDetailRow } from "./view.js";

/** Whether the open issue was here and has gone, which is a deletion and not an issue not yet arrived. */
export function useDeleted(id: string, rows: readonly IssueDetailRow[]): boolean {
  const seen = useRef<string>(undefined);
  if (rows.some((row) => row.id === id)) seen.current = id;
  return seen.current === id && rows.length === 0;
}
