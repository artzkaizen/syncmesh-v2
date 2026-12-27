import type { api } from "./sync.js";
import type { Filters } from "./view.js";

/**
 * How many rows each question is worth asking for. A filtered list is the screen's whole content
 * and is scrolled; a search is a lookup somebody is about to click one result of.
 */
const LISTED = 500;
const SEARCHED = 100;

/**
 * **The one descriptor this screen reads, chosen rather than filtered.**
 *
 * Search and filter are two procedures — `issues.search` and `issues.list` — and the header's box
 * being empty or not decides which of them the screen is asking. Both are always constructible
 * (an empty box means no search, not a missing argument) and both `SELECT` the same row out of
 * the same table, so the honest shape is one call picked here and handed to one hook.
 *
 * **Do not "simplify" this into two hooks with `enabled` on each.** That is what it used to be,
 * with `undefined` in place of the flag, and it read as if it cost nothing: `text === ""` was
 * evaluated three times, two `useQuery` calls ran so that one answer could be thrown away, and
 * the disabled one still had to be kept in step with the live one. `enabled` would have tidied
 * the ternaries and left every bit of that in place — the flag is for a query that should not run
 * *yet*, not for choosing between two that both could. One call means one subscription, one
 * result, and the condition stated once, where a reader can see that the two branches really are
 * the same question narrowed two ways.
 *
 * Exported apart from the hook so `__tests__/use-issues.test.ts` can put the same question to a
 * real device without a DOM — including the one that matters, that clearing the search box gets
 * back the exact list, and the exact subscription key, that was there before anyone typed.
 */
export const issuesCall = (from: typeof api, filters: Filters, perStatus: number) => {
  const text = filters.text.trim();
  return text === ""
    ? from.issues.list({
        teamId: filters.teamId ?? undefined,
        assigneeId: filters.assigneeId ?? undefined,
        creatorId: filters.creatorId ?? undefined,
        openOnly: filters.openOnly,
        // the board pages per column: a flat limit fills whichever statuses rank first and
        // starves the rest, however far somebody scrolls (`procedures/reads.ts` has the why)
        perStatus,
        limit: LISTED,
      })
    : from.issues.search({ text, limit: SEARCHED });
};

/** The first window every board opens on, and the step each "Show more" adds to it. */
export const PER_STATUS = 50;
