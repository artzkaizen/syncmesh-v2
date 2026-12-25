import type { PeerId } from "@syncmesh/kernel";
import type { OperationRefusal, OperationRow, VouchRow } from "@syncmesh/storage";
import type { Table as DrizzleTable } from "drizzle-orm";

import { rowStatus } from "@syncmesh/drizzle";

/** A phone, a laptop, a browser: the id a device signs its writes with. */
export type DeviceId = PeerId;

/** What has happened to one write since this device committed it (plan/api-redesign.md, 5.7). */
export interface WriteStatus {
  // absent in a mesh with no server
  readonly server: "not-reached" | "waiting" | "accepted" | "refused" | "corrected";
  // with "refused", "corrected" or "waiting": a tag, and a sentence composed on this device from the tag
  readonly reason?: { readonly tag: string; readonly message: string };
  // when the write names files (15.4): how many of them the server has
  readonly files?: { readonly total: number; readonly onServer: number };
  // other devices that have signed for holding this write
  readonly heldBy: readonly { readonly device: DeviceId; readonly user?: string }[];
  // devices whose own check turned it away, and why
  readonly refusedBy: readonly {
    readonly device: DeviceId;
    readonly tag: string;
    readonly message: string;
  }[];
}

/** What the server has said of the last write to a row, as a query selects it. */
export type RowWriteStatus = Pick<WriteStatus, "server" | "reason">;

/**
 * The status of the last write to each row, as a column to select beside the row's own: whether
 * the server has accepted it, still judges it, or turned it away, and why. A live query that
 * selects it runs again when the server answers. A row somebody else wrote reads `accepted`: it
 * came from the server.
 *
 * @example
 * list: query
 *   .partition(organization)
 *   .handler(({ db }) => db.select({ ...columns(notes), sync: writeStatus(notes) }).from(notes)),
 */
export const writeStatus = (table: DrizzleTable) =>
  rowStatus(table, ({ server, tag }): RowWriteStatus => {
    if (tag === null || server === "accepted" || server === "not-reached") return { server };
    return { server, reason: server === "corrected" ? overwritten(tag) : because(tag) };
  });

/** One write as its ledger holds it: the record, and who signed for holding the event. */
export interface WriteRecord {
  readonly row: OperationRow;
  readonly vouches: readonly VouchRow[];
}

/** What became of a move a write asked for, where it asked for one. */
export interface AskedMoveState {
  /** `moved`, or why it was not; absent while it waits for the server. */
  readonly ended: string | undefined;
}

/** A write's status where it asked for a row to be moved: it waits until the row has gone, or was not let go. */
export const withMove = (status: WriteStatus, move: AskedMoveState | undefined): WriteStatus => {
  if (move === undefined || status.server !== "accepted" || move.ended === "moved") return status;
  return move.ended === undefined
    ? { ...status, server: "waiting", reason: because("move-pending") }
    : { ...status, server: "refused", reason: because(move.ended) };
};

/** The status of a write nobody but this device has said anything about. */
export const NOT_REACHED: WriteStatus = { server: "not-reached", heldBy: [], refusedBy: [] };

/** The sentence for each tag a status can carry, composed here because a verdict travels as a tag only. */
const SENTENCES = new Map([
  ["access", "it waits for its author's access to arrive"],
  ["unknown-table", "it writes a table that device does not know yet"],
  ["row-not-arrived", "it changes a row that device has not been sent yet"],
  ["unknown-rule", "it is judged by rules that device cannot read yet"],
  ["unknown-kind", "it carries a kind of change that device cannot read yet"],
  ["clock-ahead", "its time is ahead of that device's clock"],
  ["NotAllowed", "a rule of the schema refused it"],
  ["Invalid", "a row in it breaks its table's check"],
  ["SchemaViolation", "a row in it does not fit the table's schema"],
  ["WrongPartition", "it writes a row that belongs to another partition"],
  ["UserForged", "it names a user it was made for, which only the server may say"],
  ["RowWithheld", "it changes a row that was erased or is restricted"],
  ["move-pending", "the row has not been moved yet"],
  ["replaced", "a later request moves the same row"],
  ["row-gone", "the row was no longer there to move"],
  ["sealed", "a row the server cannot read stays where it is"],
  ["TableDropped", "it writes a table that device no longer has"],
]);

const sentence = (tag: string): string => SENTENCES.get(tag) ?? `it was turned away as ${tag}`;

/** Verdicts that mean a device has the write and has not judged it, under the tag 15.16 gives each. */
const WAITING = new Map([
  ["NoGrant", "access"],
  ["GrantStale", "access"],
  ["GrantRevoked", "access"],
  ["GrantDeviceMismatch", "access"],
  ["PartitionNotGranted", "access"],
  ["UnknownTable", "unknown-table"],
  ["UnknownChangeKind", "unknown-kind"],
  ["RulesUnreadable", "unknown-rule"],
  ["ClockAhead", "clock-ahead"],
]);

/** The tag one device's signed verdict is told under, and whether it is a wait or a refusal. */
const verdict = (refusal: OperationRefusal) => {
  const waits = refusal.reason === "refused" ? WAITING.get(refusal.verdict) : refusal.reason;
  if (waits !== undefined) return { waiting: true, tag: waits };
  return {
    waiting: false,
    tag: APP_TAGS.get(refusal.verdict) ?? refusal.verdict,
  };
};

/** The engine's verdicts an app knows by another word. */
const APP_TAGS = new Map([
  ["PolicyDenied", "NotAllowed"],
  ["CheckRefused", "Invalid"],
]);

type Said = Pick<WriteStatus, "server" | "reason">;

const because = (tag: string): NonNullable<WriteStatus["reason"]> => ({
  tag,
  message: `the server has this write, and ${sentence(tag)}`,
});

const overwritten = (tag: string): NonNullable<WriteStatus["reason"]> => ({
  tag,
  message: `the server wrote over this write: ${tag}`,
});

/**
 * The server's signed answer as a status (plan/api-redesign.md, 15.1 part 4): `accepted` says its
 * engine judged the write and its database committed it. `later` says it dropped a waiting write
 * to keep an organization inside its budget and holds nothing of it, which reads as not reached:
 * this device sends the write again.
 */
const answered = (answer: NonNullable<WriteRecord["row"]["answer"]>): Said => {
  if (answer.verdict === "accepted") return { server: "accepted" };
  if (answer.verdict === "later") return { server: "not-reached" };
  const tag = answer.tag ?? answer.verdict;
  return { server: answer.verdict, reason: because(tag) };
};

/**
 * What a server that signs no answers has said about a write, read off its receipts: the reading
 * of a server that keeps a relay's log beside its own (the surface before one copy). A server
 * that answers sends its authors no receipt, so there this reads `not-reached` until its answer
 * arrives: a receipt signs for a run that counts a blank as held, and would read a refused write
 * as accepted.
 */
const receipted = (record: WriteRecord, server: DeviceId): Said => {
  const { row, vouches } = record;
  if (vouches.some((vouch) => vouch.holder === server)) return { server: "accepted" };
  const refusal = row.refusals?.find((each) => each.by === server);
  if (refusal === undefined) return { server: "not-reached" };
  const { waiting, tag } = verdict(refusal);
  return { server: waiting ? "waiting" : "refused", reason: because(tag) };
};

/** What the server has said about a write, when it has said anything. */
const serverAnswer = (record: WriteRecord, server: DeviceId): Said => {
  const { row } = record;
  if (row.correction !== undefined)
    return {
      server: "corrected",
      reason: overwritten(row.correction.reason),
    };
  // what the server wrote itself it stored as it wrote it
  if (row.peer === server) return { server: "accepted" };
  return row.answer === undefined ? receipted(record, server) : answered(row.answer);
};

/**
 * One write's status, composed from its ledger record.
 *
 * @param server - The server's own device. Absent, nothing can be said for the server and
 *   `server` reads `not-reached`.
 */
export const readStatus = (
  record: WriteRecord | undefined,
  server: DeviceId | undefined,
): WriteStatus => {
  if (record === undefined) return NOT_REACHED;
  const answer =
    server === undefined ? { server: "not-reached" as const } : serverAnswer(record, server);
  return {
    ...answer,
    heldBy: record.vouches
      .filter((vouch) => vouch.holder !== server)
      .map((vouch) => ({ device: vouch.holder })),
    refusedBy: (record.row.refusals ?? [])
      .filter((refusal) => refusal.by !== server)
      .map((refusal) => {
        const { tag } = verdict(refusal);
        return {
          device: refusal.by,
          tag,
          message: `that device has this write, and ${sentence(tag)}`,
        };
      }),
  };
};

/** Whether two readings of one write say the same thing. */
export const sameStatus = (held: WriteStatus, read: WriteStatus): boolean =>
  held.server === read.server &&
  held.reason?.tag === read.reason?.tag &&
  held.files?.onServer === read.files?.onServer &&
  held.files?.total === read.files?.total &&
  held.heldBy.length === read.heldBy.length &&
  held.heldBy.every((holder, at) => holder.device === read.heldBy[at]?.device) &&
  held.refusedBy.length === read.refusedBy.length &&
  held.refusedBy.every(
    (refuser, at) =>
      refuser.device === read.refusedBy[at]?.device && refuser.tag === read.refusedBy[at]?.tag,
  );
