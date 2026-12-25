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

import { type AllowBlock, type Operation, type PolicyNode, type RoleSet } from "@syncmesh/policy";
import { Result, omitUndefined } from "@syncmesh/result";
import { RESERVED, type SchemaEntry, type Table } from "@syncmesh/schema";

import type { Author } from "./principal.js";

import { checkAuthor } from "./author.js";
import { RESERVED_TABLE_NAMES, correctedRow, correctedRows } from "./authority.js";
import { checkClock } from "./clock-check.js";
import { checkCells, policyPatch } from "./doc-rules.js";
import { RulesUnreadable, type ValidationError } from "./errors.js";
import { goesWithParent } from "./follows.js";
import { checkMove } from "./moves.js";
import { checkPartition } from "./partition-check.js";
import { checkPlace, withoutCounts } from "./placed.js";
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
import { checkedColumns, checkRow } from "./row-check.js";
import { UNREADABLE, publishedRules } from "./rules.js";
import { checkWithheld } from "./withheld.js";

/** What validation needs from a schema, structurally, so any concrete `Schema<P, R, C>` fits. */
export interface ValidatorSchema {
  readonly entries: readonly {
    readonly table: Table;
    readonly partition: string;
    readonly visibility: "partition" | "authority";
    readonly allow?: AllowBlock;
    /** What is true of every row, whoever writes it. */
    readonly check?: PolicyNode;
    /** The row these rows belong with, whose delete takes them. */
    readonly follows?: SchemaEntry["follows"];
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
  /** A kind and the kinds around it, outermost first; absent, no kind is within another. */
  kindPath?(kind: string): readonly string[];
  /** The manifest's own tables (`_policy`, `_corrections`); absent, they cannot be written at all. */
  readonly reserved?: readonly Table[];
}

/**
 * The event before it has a sequence number: everything validation reads. A probe carries no
 * `hlc` because it has not been stamped yet — which reads as "now", the only honest answer for
 * a write that has not happened.
 */
export type ProbeEvent = Pick<SyncEvent, "peerId" | "partition" | "changes" | "local" | "user"> & {
  readonly hlc?: Hlc;
  /** On a probe: the write records what the database already holds, which no `check` is asked of. */
  readonly recorded?: true;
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
  /** This engine is the key holder's own, which refuses every write to a row it put out of use. */
  readonly holder?: boolean;
}

export interface Validator {
  /** Ladder: clock → user → grant → device → revocation → grace → partition → schema → policy. The first failure is the verdict. */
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

export function createValidator(options: ValidatorOptions): Validator {
  const { schema, now, maxDrift } = options;
  /** When an event was made; a probe is not stamped yet, and is being made now. */
  const writtenAt = (event: ProbeEvent) =>
    event.hlc?.[0].epochMilliseconds ?? now?.().epochMilliseconds;
  const entries = new Map(schema.entries.map((e) => [String(e.table.name), e]));
  const reserved = new Map((schema.reserved ?? []).map((t) => [String(t.name), t]));

  /** One change under one reading of who made it, once its table is known to be the app's own. */
  const checkChange = (
    change: Change,
    index: number,
    entry: Entry,
    judged: { readonly event: ProbeEvent; readonly before: StateLookup } & Judged,
  ): Result<void, ValidationError> => {
    const { event, before, author, authority, ruled, checked } = judged;
    const table = String(change.table);
    const madeAt = event.hlc?.[0].epochMilliseconds;
    const gone = checkWithheld(change, event.partition, madeAt, before, options.holder === true);
    if (gone !== undefined) return Result.err(gone);
    const partition = checkPartition(
      table,
      entry,
      event,
      author,
      authority,
      schema.kindPath?.(entry.partition),
    );
    if (partition.isErr()) return partition;
    const elsewhere = checkPlace(change, event, authority, before);
    if (elsewhere !== undefined) return Result.err(elsewhere);
    const said = event.peerId === authority ? withoutCounts(change, event) : change;
    const cells = checkCells(entry.table, options.docs, said, event, index, before.row);
    if (cells.isErr()) return cells;
    if (cells.value === "settled") return Result.ok(undefined);
    const at = writtenAt(event);
    if (ruled(change) && !goesWithParent(entry, change, event.changes, before.row)) {
      const question = policyQuestion(entry, { ...event, at }, change, author, before.row, schema);
      if (question === UNREADABLE) return Result.err(rulesUnreadable(table, event.partition));
      const allowed = question === undefined ? Result.ok(undefined) : checkPolicy(question, change);
      if (allowed.isErr()) return allowed;
    }
    return checked(change) ? checkRow(entry, change, before.row, at) : Result.ok(undefined);
  };

  /** Every change of an event, under one reading of who made it. */
  const judge = (event: ProbeEvent, before: StateLookup, judged: Judged) => {
    for (const [index, change] of event.changes.entries()) {
      const table = String(change.table);
      if (RESERVED_TABLE_NAMES.has(table)) {
        const verdict = checkReserved(table, change, event, reserved, judged.authority).andThen(
          () =>
            table === RESERVED.moves
              ? checkMove(change, { ...judged, event, before, at: writtenAt(event) }, options)
              : Result.ok(undefined),
        );
        if (verdict.isErr()) return verdict;
        continue;
      }
      const verdict = resolveEntry(table, entries.get(table), event, schema.dropped).andThen(
        (entry) => checkChange(change, index, entry, { ...judged, event, before }),
      );
      if (verdict.isErr()) return verdict;
    }
    return Result.ok(undefined);
  };

  const validate: Validator["validate"] = (event, before) => {
    const clock = checkClock(event, now, maxDrift);
    if (clock !== undefined) return Result.err(clock);
    const writer = resolveWriter(event, before, options);
    if (writer.isErr()) return writer;
    const { authority, standings, server } = writer.value;
    // what the server writes for itself, and its overwrite of a row it corrects, is no member's
    const corrected = correctedRows(event, authority);
    // a row put back as it stood may have been written before the table said what is true of it
    const put = ({ table, key }: Change): boolean =>
      corrected.has(correctedRow(table, String(key)));
    // what the server writes for itself is held to a check where it is made, and by nobody after:
    // a row it recorded may have been there before the check was
    const own = server && (event.seqNum !== undefined || event.recorded === true);
    const checked = (change: Change): boolean => !own && !put(change);
    const ruled = (change: Change): boolean => !server && !put(change);
    const [first, ...since] = standings;
    const verdict = judge(event, before, { author: first, authority, ruled, checked });
    if (verdict.isOk() || since.length === 0) return verdict;
    const allowed = since.some((author) =>
      judge(event, before, { author, authority, ruled, checked }).isOk(),
    );
    return allowed ? Result.ok(undefined) : verdict;
  };

  const relied: Validator["relied"] = (event, before) => {
    const writer = resolveWriter(event, before, options).unwrapOr(undefined);
    if (writer === undefined) return [];
    const [author] = writer.standings;
    const at = writtenAt(event);
    return event.changes.flatMap((change) => {
      const { table, key } = change;
      const entry = entries.get(String(table));
      if (entry === undefined || change.kind === "unknown") return [];
      const question = writer.server
        ? undefined
        : policyQuestion(entry, { ...event, at }, change, author, before.row, schema);
      const read = question === undefined || question === UNREADABLE ? [] : reliedColumns(question);
      const columns = new Set([...read, ...checkedColumns(entry.check, change, before.row)]);
      return [...columns].map((column) => ({ table, key, column }));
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
    checkAuthor(event, before, { ...options, ...omitUndefined({ authority }) }).map((writer) => ({
      ...writer,
      authority,
    })),
  );

type Entry = ValidatorSchema["entries"][number];

/** One reading of who made an event, and which of its changes the tables' rules bind. */
interface Judged {
  readonly author: Author | undefined;
  readonly authority: PeerId | undefined;
  readonly ruled: (change: Change) => boolean;
  /** Which of its changes the tables' checks bind: everybody's, bar a row a correction puts back. */
  readonly checked: (change: Change) => boolean;
}

const rulesUnreadable = (table: string, partition: PartitionKey | undefined) =>
  new RulesUnreadable({
    table,
    partition: String(partition),
    message: `the rules published for ${String(partition)} use something this build cannot judge: update it`,
  });

/** What the rules in force are asked of one change; `undefined` when there is no rule or no author. */
function policyQuestion(
  entry: Entry,
  event: Pick<ProbeEvent, "partition"> & { readonly at: number | undefined },
  change: Change,
  author: Author | undefined,
  before: RowLookup,
  schema: ValidatorSchema,
): PolicyQuestion | typeof UNREADABLE | undefined {
  const { table } = entry;
  const published = publishedRules(event.partition, before);
  if (published === UNREADABLE) return UNREADABLE;
  const synced = published?.[table.name];
  const rules =
    synced === undefined ? sourced(entry.allow, "manifest") : sourced(synced, "policy-doc");
  if (author === undefined || rules === undefined) return undefined;
  const op: Operation =
    change.kind === "doc" ? (change.genesis === true ? "replace" : "update") : change.kind;
  const row = before(change.table, change.key);
  const roles = schema.kindRoles(entry.partition);
  const context = policyContext(author, roles, row, policyPatch(change), event.at);
  return { op, table, rules, context };
}

function checkPolicy(question: PolicyQuestion, change: Change): Result<void, ValidationError> {
  const { op, table, rules, context } = question;
  const refused = refusedOperation(op, context.row, table, rules.block, context);
  if (refused === undefined) return Result.ok(undefined);
  return Result.err(createRuleDenied(table.name, change.key, refused, rules, context));
}
