import type { StoredEvent } from "@syncmesh/engine";
import type { RowKey, SyncEvent, TableName } from "@syncmesh/kernel";

import { issueBlank } from "@syncmesh/wire";

import type { JudgeDeps } from "./room-judge.js";

/** The rows a write inserts: what its blank says are not on their way from its author. */
export const insertedRows = (event: SyncEvent): (readonly [TableName, RowKey])[] =>
  event.changes.flatMap((change) => (change.kind === "insert" ? [[change.table, change.key]] : []));

/** What turns the writes a server refuses for good into blanks (plan/api-redesign.md, 15.0 part 3). */
export function createBlanker(deps: Pick<JudgeDeps, "engine" | "blanks" | "holder" | "position">) {
  const { engine, blanks, holder } = deps;

  /**
   * Stores the blanks of writes refused for good, each in its write's place, and then records
   * them. Answers the writes whose blank the log now holds: a refusal is said only for those.
   */
  const blank = async (
    refused: readonly (readonly [StoredEvent, string])[],
  ): Promise<readonly (readonly [StoredEvent, string, StoredEvent])[]> => {
    if (refused.length === 0) return [];
    const signed = refused.map(([entry, tag]) => {
      // over the bytes its author signed: what every other holder of the write has too
      const ruling = { reason: "refused", tag } as const;
      const { event, core, sig } = issueBlank(holder, entry.event, ruling, entry.core);
      return [entry, tag, { event, core, sig }] as const;
    });
    const stored = await engine.receiveJudged(signed.map(([, , made]) => made));
    if (stored.isErr()) {
      engine.log.warn("storage.notice", "a refused write could not be blanked", {
        cause: stored.error,
      });
      return [];
    }
    const recorded = await blanks.record(
      signed.map(([entry, , made]) => ({ blank: made, inserted: insertedRows(entry.event) })),
      deps.position(),
    );
    if (recorded.isErr())
      engine.log.warn("storage.notice", "a blank was stored and could not be recorded", {
        cause: recorded.error,
      });
    return signed;
  };

  return blank;
}
