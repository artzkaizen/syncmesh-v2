import type { StoreFailure, StoredEvent } from "@syncmesh/engine";

import { Result } from "@syncmesh/result";

import type { createAnswers } from "./room-answers.js";
import type { createBlanker } from "./room-blanker.js";
import type { JudgeDeps } from "./room-judge.js";
import type { Outcome } from "./room-slice.js";

import { type Arriving, notTaken } from "./room-settling.js";

/** What Postgres and SQLite call a value that a unique column holds already. */
const POSTGRES = "23505";
const SQLITE = "UNIQUE constraint failed";

/** A write refused for good, its tag, and the blank that stands for it. */
type Blanked = readonly [StoredEvent, string, StoredEvent];

/**
 * Whether a database refused a write because another row has its key or its unique value: the
 * one refusal that asking again never changes.
 */
const isClash = (failure: Error): boolean => {
  for (let at: Error | undefined = failure; at !== undefined;) {
    // SAFETY: an error, read for two members a driver may put on one
    const { code, errno } = at as Error & { readonly code?: string; readonly errno?: string };
    if (code === POSTGRES || errno === POSTGRES || at.message.includes(SQLITE)) return true;
    at = at.cause instanceof Error ? at.cause : undefined;
  }
  return false;
};

/**
 * Settles one write the database would not take by itself. One whose key or unique value another
 * row has is refused for good: unanswered, its author would send it for ever.
 */
export const createClash =
  (
    deps: Pick<JudgeDeps, "waiting" | "answers" | "refusals">,
    given: {
      readonly blank: ReturnType<typeof createBlanker>;
      readonly answer: ReturnType<typeof createAnswers>["answer"];
      /** Told that what waited for this write waits for nothing. */
      readonly freed: (taken: Blanked) => Promise<void>;
    },
  ) =>
  async ({ entry }: Arriving, failure: StoreFailure): Promise<Outcome> => {
    if (!isClash(failure)) return Result.err(failure);
    const { event } = entry;
    const [taken] = await given.blank([[entry, "conflict"]]);
    if (taken === undefined) return Result.err(failure);
    await deps.waiting.settle([event.id]);
    deps.answers.emit(given.answer(event, [event.seqNum, event.seqNum], "refused", "conflict"));
    deps.refusals.emit({ entry, tag: "conflict" });
    await given.freed(taken);
    return notTaken(event, "another row has the same key, or the same value in a unique column");
  };
