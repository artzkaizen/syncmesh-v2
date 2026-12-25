import type { EventId, LineageCellRefused, PeerId, Procedure } from "@syncmesh/kernel";
import type { PolicyStep } from "@syncmesh/policy";
import type { RowError } from "@syncmesh/schema";

import { TaggedError } from "@syncmesh/result";

import type { QuarantineEvicted, UnreadableEvent } from "./quarantine.js";
import type { StoreFailure } from "./store.js";
import type { StrandedWrites } from "./stranded.js";

export class EmptyMutation extends TaggedError("EmptyMutation")<{
  procedure: Procedure;
  message: string;
}> {}

export class CannotRevert extends TaggedError("CannotRevert")<{
  eventId: EventId;
  message: string;
}> {}

/** Nothing persists state, so the log is its only copy and nothing may be removed from it. */
export class CompactionRefused extends TaggedError("CompactionRefused")<{ message: string }> {}

/**
 * Work that reads every row an engine keeps, or its whole log, was asked of one that loads rows
 * on demand (`EngineOptions.rows`): a server whose database is its only store. It holds neither
 * in memory, and there is no honest short answer. Nothing was read and nothing was changed.
 */
export class HoldsNoTable extends TaggedError("HoldsNoTable")<{
  work: "purge" | "compact";
  message: string;
}> {}

export class ListenerFailure extends TaggedError("ListenerFailure")<{
  hook: "onFoldBatch" | "onOutbound" | "onAcknowledge" | "onAdopt" | "onStored" | "onDisplaced";
  message: string;
  cause: unknown;
}> {}

export type MutateError = EmptyMutation | ValidationError | StoreFailure;

export type RevertError = CannotRevert | MutateError;

/**
 * Reported through `onError`: a listener threw, the state cache refused a commit, the quarantine
 * dropped an event it was holding, the log was found holding writes nobody here can send, or the
 * state cache held a lineage cell of a rule this build does not run and was rebuilt from the log —
 * the things that go wrong beside a call rather than inside one, so no caller is standing there
 * to be handed a `Result`.
 */
export type EngineError =
  | ListenerFailure
  | StoreFailure
  | QuarantineEvicted
  | UnreadableEvent
  | StrandedWrites
  | LineageCellRefused
  | BlankRefused;

/**
 * A blank arrived that this device does not act on: signed by a device that is not the key
 * holder it was configured with, or with none configured, or made from another write than the
 * one this device holds under its number. Dropped, and nothing it names is touched.
 */
export class BlankRefused extends TaggedError("BlankRefused")<{
  id: EventId;
  signer: PeerId;
  message: string;
}> {}

export class NoGrant extends TaggedError("NoGrant")<{ peer: PeerId; message: string }> {}
export class GrantDeviceMismatch extends TaggedError("GrantDeviceMismatch")<{
  peer: PeerId;
  device: PeerId;
  message: string;
}> {}
export class GrantRevoked extends TaggedError("GrantRevoked")<{
  peer: PeerId;
  partition: string;
  message: string;
}> {}
/**
 * The write names a user it was made for (plan/api-redesign.md, E2) and its author is not the
 * server, whose word alone that is. Nothing reverses it: it is refused wherever it arrives.
 */
export class UserForged extends TaggedError("UserForged")<{
  peer: PeerId;
  user: string;
  message: string;
}> {}
/**
 * The author's grant was too old when the write was made: it had ended, or the instance being
 * written to set a grace window (RFC-0016) and the grant was inside it. Its own tag and not
 * `NoGrant`: "renew and try again" is a different thing to put in front of a person than "we do
 * not know who you are", and only one of them is recoverable. The write is kept and taken once a
 * newer grant for its author arrives.
 */
export class GrantStale extends TaggedError("GrantStale")<{
  peer: PeerId;
  expiresAt: string;
  message: string;
}> {}
/** Which of `checkLink`'s rungs a `_links` row failed; the cheap ones run before the signature. */
export type LinkRung = "key" | "isolation" | "author" | "monotonic" | "columns" | "signature";

/**
 * A `_links` row nobody should fold, and the rung that says why (D21). One tag for all six,
 * because every one of them has the same remedy — none. A link is a claim two keys make
 * together, so a row that fails any rung is not a weaker claim, it is not that claim at all.
 */
export class LinkRefused extends TaggedError("LinkRefused")<{
  /** The row it was filed under: `instance:device`. */
  key: string;
  rung: LinkRung;
  message: string;
}> {}
export class UnknownTable extends TaggedError("UnknownTable")<{ table: string; message: string }> {}
/**
 * A table this build declared once and has since dropped (D31's contract step) — an older build's
 * write, still arriving. Its own tag and its own bucket, `dropped-table`, rather than
 * `UnknownTable`: that one is what a *newer* build's table looks like, which an upgrade clears,
 * and this one no upgrade ever will. A receipt names it with this tag under `refused`.
 */
export class TableDropped extends TaggedError("TableDropped")<{ table: string; message: string }> {}
/**
 * This device's own write to a table or column the schema marks `retired` (D31). Refused before
 * the write is numbered, as a value; the same change arriving from an older build still folds,
 * which is what lets a fleet retire something without a cliff.
 */
export class RetiredWrite extends TaggedError("RetiredWrite")<{
  table: string;
  /** Absent when the whole table is retired. */
  column?: string;
  message: string;
}> {}
/**
 * A change kind the kernel here has no fold for — a newer build's change arriving at an older
 * one (D13). Its own tag and not `SchemaViolation`: this is the refusal an upgrade is expected
 * to reverse, so it has to be distinguishable from the refusals that no upgrade will.
 */
export class UnknownChangeKind extends TaggedError("UnknownChangeKind")<{
  table: string;
  kind: string;
  message: string;
}> {}
export class PartitionNotGranted extends TaggedError("PartitionNotGranted")<{
  table: string;
  partition: string;
  message: string;
}> {}
export class WrongPartition extends TaggedError("WrongPartition")<{
  table: string;
  expected: string;
  message: string;
}> {}
export class LocalOnly extends TaggedError("LocalOnly")<{ table: string; message: string }> {}
export class ReadOnlyPartition extends TaggedError("ReadOnlyPartition")<{
  table: string;
  message: string;
}> {}
export class SchemaViolation extends TaggedError("SchemaViolation")<{
  table: string;
  key: string;
  cause: RowError;
  message: string;
}> {}
/**
 * Which rule a doc change broke (RFC-0023 §10, §11). Every one is decided from the schema and the
 * event alone, so every peer at one schema version parks the same set.
 *
 * - `column` — the column is declared, but not as a document.
 * - `adapter` — the change names another adapter than the column declares.
 * - `lineage` — a genesis that names no lineage, one that is not the derivation of where it sits,
 *   or two geneses for one document in one event.
 * - `local` — a doc change in a local event; documents live on synced rows.
 */
export type DocRung = "column" | "adapter" | "lineage" | "local";

/** A doc change nobody should fold, and the rung that says why. */
export class DocChangeRefused extends TaggedError("DocChangeRefused")<{
  table: string;
  key: string;
  column: string;
  rung: DocRung;
  message: string;
}> {}

/**
 * A row write naming a document column (RFC-0023 §6.4) or a column derived from one (§4.1). A
 * document column's cell is the lineage cell and its SQL column the materialised snapshot; a
 * derived column is computed by every replica and never travels. None is a value a row write may
 * set.
 */
export class DocColumnWrite extends TaggedError("DocColumnWrite")<{
  table: string;
  key: string;
  column: string;
  message: string;
}> {}

/**
 * Which rule a policy verdict was reached under (U2): the operation, the entry of the allow block
 * that answered for it, and where that block came from.
 */
export interface PolicyRule {
  readonly op: string;
  /** The allow-block key the rule was found under: the operation's own, `write`, `update` or `$default`. */
  readonly entry: string;
  /** `policy-doc`: the instance's synced `_policy` row; `manifest`: the block the build bundles. */
  readonly source: "policy-doc" | "manifest";
}

/**
 * The policy rung said no. `rule` is which rule, `because` the leaves of it that failed — a
 * reading, carried with the verdict so whoever reads it is told why and not only that. A server
 * acting as a caller (`actor`) can be refused before any rule is read: the table has none and its
 * kind does not allow the write, or nothing names the caller. Then both are absent and the message
 * says which; a validator an app writes by hand may leave them out too.
 */
export class PolicyDenied extends TaggedError("PolicyDenied")<{
  table: string;
  key: string;
  op: string;
  rule?: PolicyRule;
  because?: readonly PolicyStep[];
  message: string;
}> {}
/**
 * The row would not be what its table's `check` says every row is. `because` holds the parts of
 * the check that failed. It binds every writer, so no other grant would have let it through.
 */
export class CheckRefused extends TaggedError("CheckRefused")<{
  table: string;
  key: string;
  because: readonly PolicyStep[];
  message: string;
}> {}
/**
 * The partition's published rules use something this build has no evaluator for. The write is
 * kept and passed on and not judged by older rules: two devices never judge one write by two
 * rules. An update of the app reads them.
 */
export class RulesUnreadable extends TaggedError("RulesUnreadable")<{
  table: string;
  partition: string;
  message: string;
}> {}
/**
 * The stamp runs further ahead of this device's clock than the drift bound allows (D34). Not a
 * forgery verdict — a phone with its clock set wrong writes exactly this — but a stamp admitted
 * as it stands would win every `lww` cell it touches and drag every receiver's clock after it.
 * Parked rather than dropped: the author's cursor stops below it, and a retry admits it once
 * the wall clock has caught up with the claim.
 */
export class ClockAhead extends TaggedError("ClockAhead")<{
  peer: PeerId;
  /** The stamp's instant, ISO. */
  at: string;
  /** The latest instant this device would have believed when it looked, ISO. */
  limit: string;
  message: string;
}> {}

/** The row was put out of use by the key holder: erased for good, or restricted until that is lifted. */
export class RowWithheld extends TaggedError("RowWithheld")<{
  table: string;
  key: string;
  kind: "erased" | "restricted";
  message: string;
}> {}

/** Why an event is refused, in ladder order: clock → user → grant → device → revocation → grace → partition → schema → policy; a reserved row also answers to its table's author class. */
export type ValidationError =
  | ClockAhead
  | NoGrant
  | LinkRefused
  | UnknownChangeKind
  | GrantDeviceMismatch
  | GrantRevoked
  | UserForged
  | GrantStale
  | UnknownTable
  | TableDropped
  | RetiredWrite
  | PartitionNotGranted
  | WrongPartition
  | LocalOnly
  | ReadOnlyPartition
  | SchemaViolation
  | DocChangeRefused
  | DocColumnWrite
  | PolicyDenied
  | CheckRefused
  | RulesUnreadable
  | RowWithheld;
