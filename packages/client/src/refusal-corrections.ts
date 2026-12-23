import type { FoldableChange, PeerId, SyncEvent } from "@syncmesh/kernel";

import {
  RESERVED_TABLE_NAMES,
  correct,
  correctionKey,
  type Engine,
  type ValidationError,
} from "@syncmesh/engine";
import { Result } from "@syncmesh/result";
import { RESERVED } from "@syncmesh/schema";

/**
 * The verdicts no later fact reverses, as the authority reaches them: a rule refused the write,
 * or its author's powers had been withdrawn before it was written. A missing or ended grant is
 * not one, since a renewal takes those writes; neither is a clock that runs ahead.
 */
const FINAL = new Set<ValidationError["_tag"]>(["PolicyDenied", "CheckRefused", "GrantRevoked"]);

type Fix = Parameters<typeof correct>[2];

/**
 * What puts one row back as the authority holds it, or `undefined` where there is nothing to put
 * back yet. A refused insert of a row the authority does not hold is taken out. A refused update
 * or delete of a row it does not hold is left alone: the row has not arrived, and the write is
 * offered again when it does.
 */
function restoring(engine: Engine, change: FoldableChange): Fix | undefined {
  if (change.kind === "doc") return undefined;
  const held = engine.row(change.table, change.key);
  if (held !== undefined) return (tx) => tx.update(change.table, change.key, held);
  return change.kind === "insert" ? (tx) => tx.delete(change.table, change.key) : undefined;
}

/**
 * Corrects each row of a write this authority refused for good: one signed event per row,
 * carrying the row as the authority holds it and the verdict as the reason. Every peer that took
 * the refused write folds the correction over it by the ordinary merge, the device that made the
 * write included, so the devices end up holding what the authority holds.
 */
async function correctRefused(
  engine: Engine,
  event: SyncEvent,
  verdict: ValidationError["_tag"],
): Promise<void> {
  if (event.partition === undefined) return;
  for (const change of event.changes) {
    if (change.kind === "unknown") continue;
    const { table, key } = change;
    if (RESERVED_TABLE_NAMES.has(String(table))) continue;
    // an event parked once is reported each time it is offered again: one correction answers it
    const filed = correctionKey(event.id, table, key);
    // read through the engine: an authority that loads rows on demand holds neither row now
    const fix = await engine.read(() =>
      engine.row(RESERVED.corrections, filed) === undefined ? restoring(engine, change) : undefined,
    );
    if (fix === undefined) continue;
    const written = await correct(
      engine,
      {
        event: event.id,
        table,
        key,
        reason: verdict,
        partition: event.partition,
        after: event.hlc,
      },
      fix,
    );
    if (written.isErr())
      engine.log.warn("mesh.correction.failed", "a refused write could not be corrected", {
        fields: { table, verdict },
        cause: written.error,
      });
  }
}

const idle = () => Promise.resolve();

/**
 * On the authority, answers every write it refuses for good with a correction (D52). Without it a
 * device that took the write keeps it for ever: nothing contradicts a value the authority only
 * declined to fold. On any other peer it does nothing, since only the authority's refusal is the
 * last word. Each correction queues behind the last, and `close` waits for them, so a mesh never
 * closes its log under one.
 */
export function createRefusalCorrections(engine: Engine, authority: PeerId | undefined) {
  if (engine.peerId !== authority) return { settled: idle, close: idle };
  let corrections = Promise.resolve();
  const off = engine.onQuarantine(({ event, reason }) => {
    if (!FINAL.has(reason._tag)) return;
    corrections = corrections.then(async () => {
      // a rejection is a panic, and it is said here: left on the chain it would skip every later
      // correction and reject `close`
      const tried = await Result.tryPromise(() => correctRefused(engine, event, reason._tag));
      if (tried.isErr())
        engine.log.warn("mesh.correction.failed", "a refused write could not be corrected", {
          cause: tried.error,
        });
    });
  });
  return {
    settled: () => corrections,
    close: async (): Promise<void> => {
      off();
      await corrections;
    },
  };
}
