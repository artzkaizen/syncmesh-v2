import type { PeerId } from "@syncmesh/kernel";
import type { OperationRefusal, OperationRow, VouchRow } from "@syncmesh/storage";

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

/** One write as its ledger holds it: the record, and who signed for holding the event. */
export interface WriteRecord {
  readonly row: OperationRow;
  readonly vouches: readonly VouchRow[];
}

/** The status of a write nobody but this device has said anything about. */
export const NOT_REACHED: WriteStatus = { server: "not-reached", heldBy: [], refusedBy: [] };

/** The sentence for each tag a status can carry, composed here because a verdict travels as a tag only. */
const SENTENCES = new Map([
  ["access", "it waits for its author's access to arrive"],
  ["unknown-table", "it writes a table that device does not know yet"],
  ["unknown-kind", "it carries a kind of change that device cannot read yet"],
  ["clock-ahead", "its time is ahead of that device's clock"],
  ["NotAllowed", "a rule of the schema refused it"],
  ["SchemaViolation", "a row in it does not fit the table's schema"],
  ["WrongPartition", "it writes a row that belongs to another partition"],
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
  ["ClockAhead", "clock-ahead"],
]);

/** The tag one device's signed verdict is told under, and whether it is a wait or a refusal. */
const verdict = (refusal: OperationRefusal) => {
  const waits = refusal.reason === "refused" ? WAITING.get(refusal.verdict) : refusal.reason;
  if (waits !== undefined) return { waiting: true, tag: waits };
  return {
    waiting: false,
    tag: refusal.verdict === "PolicyDenied" ? "NotAllowed" : refusal.verdict,
  };
};

/** What the server's own node has said about a write, when it has said anything. */
const serverAnswer = (
  record: WriteRecord,
  server: DeviceId,
): Pick<WriteStatus, "server" | "reason"> => {
  const { row, vouches } = record;
  if (row.correction !== undefined)
    return {
      server: "corrected",
      reason: {
        tag: row.correction.reason,
        message: `the server wrote over this write: ${row.correction.reason}`,
      },
    };
  // a signed receipt covers only what its signer's engine judged and stored; what the server
  // wrote itself it stored as it wrote it
  if (row.peer === server || vouches.some((vouch) => vouch.holder === server))
    return { server: "accepted" };
  const refusal = row.refusals?.find((each) => each.by === server);
  if (refusal === undefined) return { server: "not-reached" };
  const { waiting, tag } = verdict(refusal);
  return {
    server: waiting ? "waiting" : "refused",
    reason: { tag, message: `the server has this write, and ${sentence(tag)}` },
  };
};

/**
 * One write's status, composed from its ledger record.
 *
 * @param server - The server's own device. Absent, nothing can be said for the server and
 *   `server` reads `not-reached`.
 */
export const writeStatus = (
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
  held.heldBy.length === read.heldBy.length &&
  held.heldBy.every((holder, at) => holder.device === read.heldBy[at]?.device) &&
  held.refusedBy.length === read.refusedBy.length &&
  held.refusedBy.every(
    (refuser, at) =>
      refuser.device === read.refusedBy[at]?.device && refuser.tag === read.refusedBy[at]?.tag,
  );
