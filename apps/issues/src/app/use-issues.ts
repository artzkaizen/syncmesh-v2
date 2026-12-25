import type { QueryReading } from "syncmesh/react";

import { useQuery } from "syncmesh/react";

import type { Filters, IssueRow, StatusCount } from "./view.js";

import { issuesCall } from "./issues-call.js";
import { api } from "./sync.js";

/**
 * The screen's one read of the issues, held above {@link List} so the detail panel is judged
 * against the same rows rather than against a second opinion of them.
 *
 * That single result is the point of the file: `route.tsx` hands it to the list *and* to the
 * `ShownRows` provider the panel reads, so the two cannot disagree about which rows exist. A
 * panel whose own read comes back empty about a row the list is drawing has not learned that the
 * row is absent — `view.ts`'s `issuePanel` has the measurement — and it can only make that
 * comparison because both views are looking at one array from one subscription.
 *
 * Beside `list.tsx` rather than inside it for the reason `context.ts` gives at length: a hook
 * exported from a `.tsx` file costs Fast Refresh for every module that imports it.
 */
export function useIssues(filters: Filters, perStatus: number): QueryReading<IssueRow> {
  return useQuery(issuesCall(api, filters, perStatus));
}

/**
 * The badges, as their own read — **never the length of {@link useIssues}'s rows**.
 *
 * A page and a count are two questions, and the whole reason this hook exists beside that one is
 * that they have different completeness: the page is capped at {@link LISTED} and the count is a
 * `GROUP BY` with no `LIMIT`. Counting the page instead is the bug that makes a tracker show 50,
 * then 1,240 after a scroll — and the same bug, in its quieter form, is a status that sits at 0
 * while rows are being written into it because none of them were on the first page.
 *
 * **Disabled for the two views SQL cannot count.** A text search is `issues.search`, a different
 * procedure with a `LIKE` this `GROUP BY` does not carry; a label filter is tested against the
 * catalog on this device rather than joined (`list.tsx` says why). In both cases the hook returns
 * no rows, `statusCounts` falls back to counting what is on screen, and the badge renders `+`
 * whenever that was a page. Saying "at least" is the honest answer there; a confident wrong
 * number is not.
 */
export function useIssueCounts(filters: Filters): QueryReading<StatusCount> {
  const countable = filters.text.trim() === "" && filters.labelId === null;
  return useQuery(
    countable
      ? api.issues.counts({
          teamId: filters.teamId ?? undefined,
          assigneeId: filters.assigneeId ?? undefined,
          creatorId: filters.creatorId ?? undefined,
          openOnly: filters.openOnly,
        })
      : undefined,
  );
}
