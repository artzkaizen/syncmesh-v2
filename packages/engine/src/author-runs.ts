import type { SeqNum } from "@syncmesh/kernel";

/**
 * What a holder of the whole log knows about one author's run above the cursor it holds
 * contiguously, as far as a reader in one slice of the log is concerned.
 */
export interface RunMarks {
  /** The highest sequence below which the log holds every event of the author. */
  readonly cursor: SeqNum | undefined;
  /** The sequences above the cursor whose events the log holds: folded past a gap. */
  readonly held: readonly SeqNum[];
  /**
   * Whether a sequence the log does not hold may be stepped over for this reader: an event the
   * reader will never be sent from here. A write still waiting in a partition the reader holds
   * is not one, so the run stops below it.
   */
  readonly passes: (seq: SeqNum) => boolean;
}

/**
 * How far an author's whole run goes for one reader: the highest sequence below which every
 * event is one the log holds or one the reader is not owed. A reader told this number is sent
 * every held event at or below it that it may read, and nothing else below it will ever be sent.
 *
 * @example
 * // 1 held, 2 waiting in a partition the reader does not hold, 3 held
 * roomRun({ cursor: 1, held: [3], passes: (seq) => seq === 2 }); // 3
 */
export function roomRun(marks: RunMarks): SeqNum | undefined {
  const held = new Set<number>(marks.held);
  let at = marks.cursor;
  for (;;) {
    // SAFETY: one above a sequence number, or the first one
    const next = ((at ?? 0) + 1) as SeqNum;
    if (!held.has(next) && !marks.passes(next)) return at;
    at = next;
  }
}
