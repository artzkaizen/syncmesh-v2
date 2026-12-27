import type { ActivityKind } from "./domain.js";
import type { mutation } from "./schema.js";

import { activity } from "./tables.js";

/**
 * One line of an issue's history.
 *
 * Written by the handler that made the change, inside the same transaction, so the fact and the
 * record of it become one event and no device can ever hold one without the other. Deriving the
 * feed from the log instead was the alternative and is worse in the way that matters: the log
 * knows which *cells* moved, a person wants the sentence, and a device that joined last week
 * has had the events before that compacted away while the feed still has to render them.
 *
 * `fromValue` and `toValue` are text for every kind, including the numeric ones. A history row
 * is read, never computed with, and one nullable text column that always means "what it said
 * before" is easier to render than four typed columns of which three are always null.
 */
export interface Change {
  readonly issueId: string;
  readonly actorId: string;
  readonly kind: ActivityKind;
  readonly from?: string | null;
  readonly to?: string | null;
  readonly when: Date;
}

/** A handler's `db`, as far as writing a line of history needs it. */
type Writes = Parameters<Parameters<typeof mutation.handler>[0]>[0]["db"];

export const record = async (db: Writes, change: Change): Promise<void> => {
  await db.insert(activity).values({
    id: crypto.randomUUID(),
    issueId: change.issueId,
    actorId: change.actorId,
    kind: change.kind,
    fromValue: change.from ?? null,
    toValue: change.to ?? null,
    at: change.when,
  });
};
