import type { LogPlacement } from "@syncmesh/storage";

import { databaseName } from "@syncmesh/schema";
import { logTable, rowSyncTableName } from "@syncmesh/storage";
import { Column, SQL, Table, getColumns, getTableName, is, sql } from "drizzle-orm";

import type { ReadSchema } from "./read.js";

import { tableIdentity } from "./tree.js";

/** What the server has said of the last write to a row, as the database answers it. */
export interface RowAnswer {
  readonly server: "not-reached" | "waiting" | "accepted" | "refused" | "corrected";
  /** Why, as a tag: with a write that waits, was refused or was written over. */
  readonly tag: string | null;
}

/** Where a handle's rows and its ledger are, for the statement a row's status compiles to. */
export interface StatusPlace {
  /** The server's own database: everything in it the server has accepted. */
  readonly server: boolean;
  /** Where a device's ledger is, beside or in the file its rows are in. */
  readonly log: LogPlacement;
}

interface Asked {
  readonly table: Table;
  readonly read: (answer: RowAnswer) => object;
}

/**
 * Marks a column `rowStatus` handed out: it is replaced by its statement when it is selected. A
 * registered symbol, because an app's build may hold this module twice.
 */
const ASKED = Symbol.for("syncmesh:row-status");

interface Marked {
  readonly [ASKED]?: Asked;
}

/**
 * A column that says what the server has said of the last write to each row, for a query to select
 * beside the row's own. It stands for a statement only a handle's own `db` can write, since where
 * the ledger is differs between a device and a server.
 *
 * @param read Turns the database's answer into what the query's rows carry.
 */
export function rowStatus<T extends object>(table: Table, read: (answer: RowAnswer) => T): SQL<T> {
  const asked: Asked = { table, read };
  return Object.assign(sql<T>`null`, { [ASKED]: asked });
}

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof -- walks what a `select` was handed: a plain object of columns, each Drizzle's own or the app's */

const keyColumn = (table: Table): Column | undefined =>
  Object.values(getColumns(table)).find((column) => column.primary);

const parse = (answer: string): RowAnswer =>
  // SAFETY: the statement below builds this object, and nothing else is decoded by it
  JSON.parse(answer) as RowAnswer;

/**
 * Writes the statement each `rowStatus` column in a selection stands for.
 *
 * A write of this device is in its ledger, under the row's own stamp. A row with no entry there
 * was written by somebody else and came from the server, or by this device before the server took
 * it: the server has it either way.
 */
export function createStatusWriter(schema: ReadSchema, place: StatusPlace) {
  const operations = logTable("operations", place.log);
  const answers = logTable("write_answers", place.log);
  const statement = ({ table, read }: Asked): SQL => {
    const key = keyColumn(table);
    const identity = tableIdentity(table);
    const declared = schema.entries.find(({ table: each }) => databaseName(each) === identity);
    // Drizzle hands a decoder whatever the driver answered: here the text of a JSON object
    const decode = (answer: unknown) => read(parse(String(answer)));
    if (place.server || key === undefined || declared === undefined)
      return sql`${sql.raw(`'{"server":"accepted","tag":null}'`)}`.mapWith(decode);
    // named in full: the ledger has an `id` of its own, and Drizzle leaves a lone table's name out
    const row = sql.identifier(getTableName(table));
    const name = `'${String(declared.table.name).replaceAll("'", "''")}'`;
    // the newest answer that covers the write: one that waited is answered again
    const said = (what: string) =>
      `(SELECT ${what} FROM ${answers} a WHERE a.peer = o.peer AND o.seq BETWEEN a.seq AND a.through ORDER BY a.issued_ms DESC LIMIT 1)`;
    return sql`(SELECT json_object(
        'server', CASE
          WHEN o.id IS NULL THEN 'accepted'
          WHEN o.corrected_reason IS NOT NULL THEN 'corrected'
          ELSE COALESCE(NULLIF(${sql.raw(said("a.verdict"))}, 'later'), 'not-reached') END,
        'tag', COALESCE(o.corrected_reason, ${sql.raw(said("a.tag"))}))
      FROM ${sql.raw(rowSyncTableName())} rs LEFT JOIN ${sql.raw(operations)} o
        ON o.peer = rs.peer AND o.hlc_ms = rs.hlc_ms AND o.hlc_logical = rs.hlc_logical
      WHERE rs.tbl = ${sql.raw(name)} AND rs.key = ${row}.${sql.identifier(key.name)})`.mapWith(
      decode,
    );
  };
  const written = (value: unknown): unknown => {
    if (typeof value !== "object" || value === null) return value;
    // SAFETY: only `rowStatus` puts anything under this symbol
    const column = (value as Marked)[ASKED];
    if (column !== undefined) return statement(column);
    if (is(value, SQL) || is(value, Column) || is(value, Table)) return value;
    if (Object.getPrototypeOf(value) !== Object.prototype) return value;
    return Object.fromEntries(Object.entries(value).map(([name, each]) => [name, written(each)]));
  };
  return written;
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof */
