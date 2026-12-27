import type { EventId, PeerId, RowKey, SyncEvent, TableName } from "@syncmesh/kernel";

import type { ValidationError } from "./errors.js";
import type { RowReadApi } from "./row-reads.js";

/** What a write the key holder has not taken waits for, as the tag its author reads (15.16). */
export type WaitTag =
  | "access"
  | "unknown-table"
  | "unknown-rule"
  | "row-not-arrived"
  | "clock-ahead";

/**
 * What a key holder makes of a write its engine did not take (plan/api-redesign.md, 15.1 part
 * 5): it waits for something that may still arrive, or it is refused for good.
 */
export type Ruling =
  | {
      readonly kind: "waiting";
      readonly tag: WaitTag;
      /** The rows whose arrival has the write judged again, with `row-not-arrived`. */
      readonly rows?: readonly (readonly [TableName, RowKey])[];
      /** The events it refers to whose arrival has the write judged again, with `row-not-arrived`. */
      readonly events?: readonly EventId[];
      /** The author whose access has the write judged again, with `access`. */
      readonly author?: PeerId;
    }
  | { readonly kind: "refused"; readonly tag: string };

/** The verdicts a later access record for the author may reverse. A withdrawal is not one. */
const ACCESS = new Set<ValidationError["_tag"]>([
  "NoGrant",
  "GrantStale",
  "GrantDeviceMismatch",
  "PartitionNotGranted",
]);

/** The verdicts a build that knows more may reverse. */
const UNKNOWN = new Set<ValidationError["_tag"]>(["UnknownTable", "UnknownChangeKind"]);

/** The verdicts reached by reading a row, which a row that has not arrived leaves undecided. */
const READS_ROW = new Set<ValidationError["_tag"]>([
  "PolicyDenied",
  "CheckRefused",
  "DocChangeRefused",
]);

/** Whether a verdict was reached by reading a row: a row landing since may have changed it. */
export const readsRow = (verdict: ValidationError): boolean => READS_ROW.has(verdict._tag);

/** The tag a refusal for good is told under: the app's word for a rule's refusal, else the verdict's. */
export const refusalTag = (verdict: ValidationError["_tag"]): string =>
  verdict === "PolicyDenied" ? "NotAllowed" : verdict === "CheckRefused" ? "Invalid" : verdict;

/**
 * The rows `event` changes without inserting them that this engine holds no record of, deleted
 * ones included: rows whose insert has not arrived. Read through `engine`, so the rows are
 * loaded where the engine does not hold them.
 */
export const missingRows = (
  engine: Pick<RowReadApi, "read" | "row" | "deletedAt" | "rowPartition">,
  event: Pick<SyncEvent, "changes">,
): Promise<readonly (readonly [TableName, RowKey])[]> =>
  engine.read(() =>
    event.changes.flatMap((change) => {
      if (change.kind === "insert" || change.kind === "unknown") return [];
      const { table, key } = change;
      const held =
        engine.row(table, key) !== undefined ||
        engine.deletedAt(table, key) !== undefined ||
        engine.rowPartition(table, key) !== undefined;
      return held ? [] : [[table, key] as const];
    }),
  );

/**
 * Rules on one verdict. `missing` is {@link missingRows} for the event, less the rows a blank
 * already named: a row whose own insert was refused is not on its way. `events` are the ones it
 * refers to ({@link SyncEvent.basis}) that the key holder has not been sent.
 */
export function ruleOn(
  event: Pick<SyncEvent, "peerId">,
  verdict: ValidationError,
  missing: readonly (readonly [TableName, RowKey])[],
  events: readonly EventId[] = [],
): Ruling {
  const tag = verdict._tag;
  if (ACCESS.has(tag)) return { kind: "waiting", tag: "access", author: event.peerId };
  if (UNKNOWN.has(tag)) return { kind: "waiting", tag: "unknown-table" };
  if (tag === "RulesUnreadable") return { kind: "waiting", tag: "unknown-rule" };
  if (tag === "ClockAhead") return { kind: "waiting", tag: "clock-ahead" };
  if (READS_ROW.has(tag) && missing.length + events.length > 0)
    return { kind: "waiting", tag: "row-not-arrived", rows: missing, events };
  return { kind: "refused", tag: refusalTag(tag) };
}
