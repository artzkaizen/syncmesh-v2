import type { ColumnName } from "@syncmesh/kernel";

import { panic } from "@syncmesh/result";

import type { Columns, PrimaryKey, Table } from "./table.js";

import { t } from "./column.js";
import { parseColumnName, reservedTableName } from "./names.js";

/** A table the manifest installs under a `_` name; never reachable through `table()`. */
export function reservedTable<const C extends Columns>(
  name: string,
  columns: C,
): Table<C, PrimaryKey<C>> {
  const parsedName = reservedTableName(name);
  if (parsedName.isErr()) panic(`${name}: ${parsedName.error.message}`);
  const columnNames: Record<string, ColumnName> = {};
  for (const key of Object.keys(columns)) {
    const parsed = parseColumnName(key);
    if (parsed.isErr()) panic(`${name}.${key}: ${parsed.error.message}`);
    columnNames[key] = parsed.value;
  }
  const primaryKeys = Object.entries(columns)
    .filter(([, c]) => c.def.primaryKey)
    .map(([k]) => k);
  if (primaryKeys.length !== 1) panic(`${name}: expected exactly one primaryKey column`);
  // SAFETY: exactly one primary key was found and it is a key of C; columnNames was built from Object.keys(columns)
  return {
    name: parsedName.value,
    columns,
    primaryKey: primaryKeys[0] as PrimaryKey<C>,
    columnNames: columnNames as Table<C>["columnNames"],
  };
}

/** The synced policy row: the manifest's rules as data, so every peer runs the same ones (RFC-0008). */
export const policyTable = reservedTable("_policy", {
  id: t.text().primaryKey(),
  rules: t.json(),
  version: t.integer(),
  /**
   * Milliseconds a grant stops being trusted *before* it expires, in this instance only
   * (RFC-0016). A column and not a key in `rules`, which is keyed by table name and would
   * collide with a table called `grace`. Null is the ordinary rule: trusted until it expires.
   */
  grace: t.integer().nullable(),
});

/** An authority's overwrite together with its reason, as one signed row (RFC-0014 §4). */
export const correctionsTable = reservedTable("_corrections", {
  id: t.text().primaryKey(),
  eventId: t.text(),
  table: t.text(),
  key: t.text(),
  reason: t.text(),
  detail: t.json().nullable(),
});

/**
 * A device's powers withdrawn, as one signed row in the instance it concerns (RFC-0016). Keyed
 * by `instance:device`, because a device removed from one org keeps whatever it holds elsewhere.
 */
export const revocationsTable = reservedTable("_revocations", {
  id: t.text().primaryKey(),
  /** Epoch milliseconds. A grant issued after this instant is unaffected — re-issuing readmits. */
  at: t.integer(),
  reason: t.text(),
});

/**
 * An account's claim on one of its devices, as one signed row in the instance it holds in
 * (D21). Keyed `instance:device` for the reason `_revocations` is: a device that is Alice's in
 * one org may mean nothing in another, and the claim must travel to exactly the peers it binds.
 *
 * The only reserved table whose rows carry their **own subject's** signature rather than the
 * authority's. `wire` is the row's one source of truth; `account`, `kind` and `at` are columns
 * as well as core fields because resolving a device to its account is a hot path that must
 * never decode a blob to answer.
 */
export const linksTable = reservedTable("_links", {
  id: t.text().primaryKey(),
  /** The account's Ed25519 public key as hex — the id **is** the key `wire` is checked against. */
  account: t.text(),
  /** `0` links, `1` unlinks. A link ends with an unlink row, never with a delete. */
  kind: t.integer(),
  /** Epoch milliseconds, as the signed core states them; a link only ever moves forward. */
  at: t.integer(),
  /** The `[core, sig]` bytes the account signed. Every column above must say what these say. */
  wire: t.blob(),
});

/**
 * How far one change source has been read, as a single row per source (RFC-0021). The row is
 * **our** state, not the database's: it is written in the same event as the last change it
 * covers, so the watermark can never run ahead of a change that is not yet durable. A crash
 * before it lands replays the transaction instead, and a replay of the same values converges —
 * which is the failure we choose, because the other one loses a change with nothing left that
 * could re-request it.
 */
export const cdcTable = reservedTable("_cdc", {
  /** The source's own name. One row per source, because a replication slot has one reader. */
  id: t.text().primaryKey(),
  /**
   * The source's position in its own terms — an LSN, an outbox id, a counter. Text and never a
   * number, and never our clock: the only property we rely on is that lexicographic order is
   * stream order, which is what lets a resume say "after this" without knowing what it means.
   */
  watermark: t.text(),
});

/**
 * Rows the key holder put out of use, as one signed act per partition and batch
 * (plan/api-redesign.md, 15.5 and 15.14). Every device that folds it takes the rows out of its
 * app's tables; a write to one of them is refused from then on.
 */
export const withheldTable = reservedTable("_withheld", {
  id: t.text().primaryKey(),
  /** The act this row is a part of: an erasure's or a restriction's id. */
  act: t.text(),
  /** `erased` or `restricted`. */
  kind: t.text(),
  /** Epoch milliseconds. */
  at: t.integer(),
  /** The rows' keys, by table. */
  rows: t.json(),
  /** `1` where the whole partition is out of use and takes no write. */
  whole: t.integer().nullable(),
  /** `1` once it was taken back: the rows are in use again. */
  ended: t.integer().nullable(),
  /** `1` once the key holder holds the values no longer. */
  destroyed: t.integer().nullable(),
  /** What stands in the log for each write that touched them: a CBOR list of signed blanks. */
  blanks: t.blob().nullable(),
});

/**
 * Requests to move a row to another partition (plan/api-redesign.md, 15.7), each an ordinary
 * signed write of whoever asks, in the partition the row is in. The key holder answers one by
 * moving the row and filling in `ended`.
 */
export const movesTable = reservedTable("_moves", {
  /** This request: the id of the write that asked. */
  id: t.text().primaryKey(),
  table: t.text(),
  key: t.text(),
  /** The partition's key it is to go to. */
  to: t.text(),
  /** The role the user has there, on a request the server made for them: believed from its key alone. */
  role: t.text().nullable(),
  /** `moved`, or why it was not; empty while it waits. Only the key holder writes it. */
  ended: t.text().nullable(),
});

/**
 * Where moved rows are, as one signed row beside the rows it names, in the partition they left and
 * in the one they went to. The latest that names a row says where it is.
 */
export const placedTable = reservedTable("_placed", {
  id: t.text().primaryKey(),
  /** The partition's key the rows are in from now on. */
  to: t.text(),
  /** The rows' keys, by table. */
  rows: t.json(),
});

export const reservedTables = [
  policyTable,
  correctionsTable,
  revocationsTable,
  linksTable,
  cdcTable,
  withheldTable,
  movesTable,
  placedTable,
] as const;

/**
 * The reserved tables' branded names, taken from the tables themselves.
 *
 * `reservedTable` has already parsed each one, so this is the name a validator or a reader
 * should use rather than casting the same string again — three copies of `"_policy" as
 * TableName` were how the engine, its rules and the client each spelled the same fact.
 */
export const RESERVED = {
  policy: policyTable.name,
  corrections: correctionsTable.name,
  revocations: revocationsTable.name,
  links: linksTable.name,
  cdc: cdcTable.name,
  withheld: withheldTable.name,
  moves: movesTable.name,
  placed: placedTable.name,
} as const;
