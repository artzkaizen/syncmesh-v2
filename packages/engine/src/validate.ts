import type { DocColumns, PartitionKey } from "@syncmesh/kernel";
import type {
  Change,
  ColumnName,
  Hlc,
  PeerId,
  Row,
  RowKey,
  SyncEvent,
  TableName,
} from "@syncmesh/kernel";
import type { TableState } from "@syncmesh/kernel";
import type { Temporal } from "@syncmesh/temporal";
import type { Grant } from "@syncmesh/wire";

import { type AllowBlock, type Operation, type RoleSet } from "@syncmesh/policy";
import { Result, omitUndefined } from "@syncmesh/result";
import { type Table } from "@syncmesh/schema";

import { checkAuthor } from "./author.js";
import { RESERVED_TABLE_NAMES, correctedRow, correctedRows } from "./authority.js";
import { checkClock } from "./clock-check.js";
import { checkCells, policyPatch } from "./doc-rules.js";
import {
  LocalOnly,
  PartitionNotGranted,
  ReadOnlyPartition,
  WrongPartition,
  type ValidationError,
} from "./errors.js";
import {
  type PolicyQuestion,
  createRuleDenied,
  policyContext,
  refusedOperation,
  sourced,
} from "./policy-why.js";
import { type ReliedCell, reliedColumns } from "./reliance.js";
import { checkReserved } from "./reserved.js";
import { resolveEntry, retiredColumn } from "./retired.js";
import { resolveAuthority, type RetiredAuthority } from "./rotation.js";
import { syncedRules } from "./rules.js";

/** What validation needs from a schema, structurally, so any concrete `Schema<P, R, C>` fits. */
export interface ValidatorSchema {
  readonly entries: readonly {
    readonly table: Table;
    readonly partition: string;
    readonly visibility: "partition" | "authority";
    readonly allow?: AllowBlock;
    /** A retired table (D31): its events fold, this device's own writes to it are refused. */
    readonly retired?: true;
  }[];
  /**
   * Tables the manifest dropped (D31). A change to one is `TableDropped`, not `UnknownTable`, so
   * an older build's writes park apart from a newer build's tables. Absent, nothing was dropped.
   */
  readonly dropped?: ReadonlySet<string>;
  /** The roles a kind's rules may name, and whether their order is seniority. */
  kindRoles(kind: string): RoleSet;
  /** The manifest's own tables (`_policy`, `_corrections`); absent, they cannot be written at all. */
  readonly reserved?: readonly Table[];
}

/**
 * The event before it has a sequence number: everything validation reads. A probe carries no
 * `hlc` because it has not been stamped yet — which reads as "now", the only honest answer for
 * a write that has not happened.
 */
export type ProbeEvent = Pick<SyncEvent, "peerId" | "partition" | "changes" | "local"> & {
  readonly hlc?: Hlc;
  /** Absent on a probe, which is not numbered yet; what a genesis's lineage is derived from. */
  readonly seqNum?: SyncEvent["seqNum"];
};

/** The row a change applies to, as the device holds it; `undefined` when absent. */
export type RowLookup = (table: TableName, key: RowKey) => Row | undefined;

/** What the device holds about the rows an event touches. */
export interface StateLookup {
  readonly row: RowLookup;
  /**
   * Every record in a table, as the device holds it. The one reader that needs more than a key:
   * a fact filed under its own digest cannot be fetched by name, so resolving one is a fold over
   * the set. The map identity is stable until the table changes, which is what lets that fold be
   * remembered rather than repeated (see `accounts.ts`).
   *
   * Optional because most callers never need it, and a lookup that cannot enumerate simply
   * resolves no links — which is the same verdict a mesh with `accounts` off already reaches.
   */
  readonly records?: (table: TableName) => TableState | undefined;
  /** The partition the row was first written in; `undefined` when absent or unpartitioned. */
  readonly partition: (table: TableName, key: RowKey) => PartitionKey | undefined;
}

export interface ValidatorOptions {
  readonly schema: ValidatorSchema;
  /**
   * `null` is ungranted mode: grant and policy steps are skipped; schema never is. So a `deny`
   * rule is not enforced here — there is nobody to deny, because no write names a grant.
   *
   * Otherwise the newest grant held for the peer, **ended or not** (`GrantRegistry.latest`):
   * whether it was still good is read against the stamp each event carries, never against the
   * moment this validator happens to run.
   */
  readonly getGrant: ((peer: PeerId) => Grant | undefined) | null;
  /** The one peer whose events may write `global` tables; named like the issuer is, checked against the event's author. Absent, global tables are read-only everywhere. */
  readonly authority?: PeerId;
  /**
   * Authorities trusted before a key rotation. An event a retired authority wrote up to `through`
   * is judged as the authority's, so the history it wrote stays valid on a device that replays it;
   * a later one is refused. By sequence number, never by stamp: a stamp is the author's word, and
   * a retired key that leaked could back-date whatever it liked.
   */
  readonly retired?: readonly RetiredAuthority[];
  /** Reads the wall clock for the grace rung. Absent, a partition's grace window is not applied at all — a validator with no clock never starts refusing what it used to admit. */
  readonly now?: () => Temporal.Instant;
  /**
   * Resolves an author to the account a `_links` row binds it to, where no grant is held (D21).
   * Absent, links are not consulted at all — the same shape `now` has, and shipped config on
   * every peer like `issuer` and `authority` is, never a capability: a peer's verdict may not
   * depend on which keys it happens to hold. Rollout is one-way, since accounts-off admits
   * strictly more and never less.
   */
  readonly accounts?: boolean;
  /**
   * The mesh's document columns and the adapter each declares (RFC-0023 §4.1). Shipped config on
   * every peer, like `authority`: a doc change is judged against it, never against which adapters
   * a device happens to hold, so the verdict is the same with the adapter and without.
   */
  readonly docs?: DocColumns;
  /**
   * The most a stamp may lead `now()` and still be admitted (D34). Needs `now`; absent either,
   * no stamp is judged by the clock — which is what every validator built before the bound
   * existed keeps getting.
   */
  readonly maxDrift?: Temporal.Duration;
}

export interface Validator {
  /** Ladder: clock → grant → device → revocation → grace → partition → schema → policy. The first failure is the verdict. */
  readonly validate: (event: ProbeEvent, before: StateLookup) => Result<void, ValidationError>;
  /**
   * The stored cells the permission of an allowed event was read from: what its author names the
   * writers of ({@link SyncEvent.basis}). Read over the state the verdict was reached over.
   */
  readonly relied?: (event: ProbeEvent, before: StateLookup) => readonly ReliedCell[];
  /** The peer whose events may write `global` tables, as {@link ValidatorOptions.authority} named it. */
  readonly authority?: PeerId;
  /**
   * Whether the schema marks the column retired (D31). What a compensation leaves out, so undoing
   * a delete brings the row back without writing a column this build refuses. Absent, none is.
   */
  readonly retiredColumn?: (table: TableName, column: ColumnName) => boolean;
  /**
   * Whether the schema puts the table in the `local` kind: its rows never leave this device, so a
   * snapshot this engine serves leaves them out (gaps U36). Absent, none is.
   */
  readonly localTable?: (table: TableName) => boolean;
}

const RESERVED = new Set(["global", "user", "local"]);

export function createValidator(options: ValidatorOptions): Validator {
  const { schema, now, maxDrift } = options;
  const entries = new Map(schema.entries.map((e) => [String(e.table.name), e]));
  const reserved = new Map((schema.reserved ?? []).map((t) => [String(t.name), t]));

  const validate: Validator["validate"] = (event, before) => {
    const clock = checkClock(event, now, maxDrift);
    if (clock !== undefined) return Result.err(clock);
    const writer = resolveWriter(event, before, options);
    if (writer.isErr()) return writer;
    const { authority, author } = writer.value;
    const corrected = correctedRows(event, authority);
    for (const [index, change] of event.changes.entries()) {
      const table = String(change.table);
      if (RESERVED_TABLE_NAMES.has(table)) {
        const reservedVerdict = checkReserved(table, change, event, reserved, authority);
        if (reservedVerdict.isErr()) return reservedVerdict;
        continue;
      }
      const declared = resolveEntry(table, entries.get(table), event, schema.dropped);
      if (declared.isErr()) return declared;
      const entry = declared.value;
      const partition = checkPartition(table, entry, event, author, authority);
      if (partition.isErr()) return partition;
      const held = before.partition(change.table, change.key);
      if (held !== undefined && held !== event.partition) {
        return Result.err(
          new WrongPartition({ table, expected: held, message: `the row belongs to ${held}` }),
        );
      }
      const cells = checkCells(entry.table, options.docs, change, event, index, before.row);
      if (cells.isErr()) return cells;
      if (cells.value === "settled") continue;
      // the authority's overwrite of a row it is correcting is not a member's write
      if (corrected.has(correctedRow(table, String(change.key)))) continue;
      const question = policyQuestion(entry, event, change, author, before.row, schema);
      const policy = question === undefined ? Result.ok(undefined) : checkPolicy(question, change);
      if (policy.isErr()) return policy;
    }
    return Result.ok(undefined);
  };

  const relied: Validator["relied"] = (event, before) => {
    const author = resolveWriter(event, before, options).unwrapOr(undefined)?.author;
    return event.changes.flatMap((change) => {
      const { table, key } = change;
      const entry = entries.get(String(table));
      if (entry === undefined || change.kind === "unknown") return [];
      const question = policyQuestion(entry, event, change, author, before.row, schema);
      if (question === undefined) return [];
      return reliedColumns(question).map((column) => ({ table, key, column }));
    });
  };

  return {
    validate,
    relied,
    ...(options.authority !== undefined && { authority: options.authority }),
    retiredColumn: (table, column) => {
      const entry = entries.get(table);
      return entry !== undefined && retiredColumn(entry.table, column);
    },
    localTable: (table) => entries.get(table)?.partition === "local",
  };
}

/** The authority an event is judged against, a retired one for its own history, and who wrote it. */
const resolveWriter = (event: ProbeEvent, before: StateLookup, options: ValidatorOptions) =>
  resolveAuthority(event, options.authority, options.retired).andThen((authority) =>
    checkAuthor(event, before, { ...options, ...omitUndefined({ authority }) }).map((author) => ({
      authority,
      author,
    })),
  );

type Entry = ValidatorSchema["entries"][number];

function checkPartition(
  table: string,
  entry: Entry,
  event: ProbeEvent,
  author: Author | undefined,
  authority: PeerId | undefined,
): Result<void, ValidationError> {
  const kind = entry.partition;
  if (entry.visibility === "authority") {
    // D24-A: the authority is the only author. Checked on authorship, never on a local flag —
    // the same event must reach the same verdict on every peer, and a device that authored one
    // would hold a row the authority quarantined with nothing able to correct it
    return authority !== undefined && event.peerId === authority
      ? Result.ok(undefined)
      : Result.err(
          new ReadOnlyPartition({
            table,
            message: "an authority-visibility table is written by the authority",
          }),
        );
  }
  if (kind === "local") {
    return event.local === true
      ? Result.ok(undefined)
      : Result.err(new LocalOnly({ table, message: "a local table never travels" }));
  }
  if (kind === "global") {
    // authorship, never a local flag: the same event must get the same verdict on every peer
    const allowed = authority !== undefined && event.peerId === authority;
    return allowed
      ? Result.ok(undefined)
      : Result.err(
          new ReadOnlyPartition({ table, message: "global tables are written by the authority" }),
        );
  }
  const prefix = `${kind}:`;
  const actual = event.partition === undefined ? "" : String(event.partition);
  const matches =
    kind === "user" && author !== undefined
      ? actual === `user:${author.account}`
      : actual.startsWith(prefix) && actual.length > prefix.length;
  if (!matches) {
    return Result.err(
      new WrongPartition({ table, expected: kind, message: `expected a ${kind} partition` }),
    );
  }
  return checkConfined(table, kind, actual, author);
}

/**
 * Whether whatever vouched for the author confined it to instances, and named this one.
 *
 * `partitions === undefined` is "nothing here has anything to hold this to" and not "no
 * partitions": a link signs no partition list, so refusing on its absence would mean switching
 * accounts on in a device-key-only mesh refused every `org:` write.
 */
function checkConfined(
  table: string,
  kind: string,
  actual: string,
  author: Author | undefined,
): Result<void, ValidationError> {
  const partitions = author?.partitions;
  if (partitions === undefined || RESERVED.has(kind)) return Result.ok(undefined);
  if (partitions.some((p) => String(p) === actual)) return Result.ok(undefined);
  return Result.err(
    new PartitionNotGranted({
      table,
      partition: actual,
      message: "the author's grant does not list this partition",
    }),
  );
}

/** What the rules in force are asked of one change; `undefined` when there is no rule or no author. */
function policyQuestion(
  entry: Entry,
  event: Pick<ProbeEvent, "partition">,
  change: Change,
  author: Author | undefined,
  before: RowLookup,
  schema: ValidatorSchema,
): PolicyQuestion | undefined {
  const { table } = entry;
  const synced = syncedRules(table.name, event.partition, before);
  const rules =
    synced === undefined ? sourced(entry.allow, "manifest") : sourced(synced, "policy-doc");
  if (author === undefined || rules === undefined) return undefined;
  const op: Operation =
    change.kind === "doc" ? (change.genesis === true ? "replace" : "update") : change.kind;
  const row = before(change.table, change.key);
  const roles = schema.kindRoles(entry.partition);
  return { op, table, rules, context: policyContext(author, roles, row, policyPatch(change)) };
}

function checkPolicy(question: PolicyQuestion, change: Change): Result<void, ValidationError> {
  const { op, table, rules, context } = question;
  const refused = refusedOperation(op, context.row, table, rules.block, context);
  if (refused === undefined) return Result.ok(undefined);
  return Result.err(createRuleDenied(table.name, change.key, refused, rules, context));
}

/** Who a rule is evaluated for: what a grant says about its holder, or an actor a server vouches for. */
export type Principal = Pick<Grant, "account" | "role" | "claims">;

/**
 * A principal as `checkAuthor` resolved it, with the partitions it is confined to when whatever
 * vouched for it named any. A {@link Grant} already satisfies this; a link does not name
 * partitions, and `undefined` is "this rung has nothing to say" rather than "no partitions".
 */
export type Author = Principal & { readonly partitions?: readonly PartitionKey[] };
