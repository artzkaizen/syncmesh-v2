import type { DerivedRow, DocColumnBytes, RowWrite, WriteKeys } from "@syncmesh/engine";
import type { Table } from "@syncmesh/schema";

import { counterValue, isVisible } from "@syncmesh/kernel";
import { PARTITION_COLUMN } from "@syncmesh/schema";

import type { SqlDriver, SqlValue } from "./driver.js";
import type { RowSync } from "./row-sync.js";

import { driverDialect } from "./dialect.js";
import { folding } from "./guard.js";
import { columnSql, pgRelation, tableColumns, quote, valueColumns } from "./identifiers.js";
import { insertRows } from "./many-rows.js";
import { partitionPlace } from "./partition-place.js";
import { rowKeySql } from "./row-key.js";

/** A cell in the form the column's SQL type holds it on SQLite — what the fold writes and what a compiled rule compares against. */

/** What the fold writes into the app's tables: the state store's projection, applied inside its own commit. */
export interface Projection {
  readonly apply: (rows: readonly RowWrite[]) => Promise<void>;
  /**
   * Sets a row's derived columns (RFC-0023 §16.4), guard at rest: an `UPDATE` of the existing row,
   * so a row the fold has not written yet is left alone. Values for a column the table does not
   * derive are not written.
   */
  readonly derive: (rows: readonly DerivedRow[]) => Promise<void>;
  /**
   * Sets document columns to their snapshot bytes (RFC-0023 §6.1), or `NULL` where none is held,
   * guard at rest: an `UPDATE` of the existing row, so a row the fold has not written yet is left
   * alone. A column the table does not declare as a document is not written.
   */
  readonly writeDocColumns: (writes: readonly DocColumnBytes[]) => Promise<void>;
  readonly clear: () => Promise<void>;
  /** Deletes these rows from the app's tables and their sync state, as a purge does (D45). */
  readonly remove: (keys: WriteKeys) => Promise<void>;
  /** Run once when the state store opens, outside any transaction: what the fold's guard state needs. */
  readonly prepare?: () => Promise<void>;
}

export interface ProjectionOptions {
  /**
   * Keeps the row-sync table in step with every fold, so `rowSyncState(table)` is a column a query
   * joins rather than a lookup an app correlates by hand (book ch. 10). Absent, the table is
   * left alone and a query that selects `rowSyncState` finds nothing.
   */
  readonly rowSync?: RowSync;
  /**
   * The hidden column that receives each row's partition key, for a table that keeps none of its
   * own. Default `_partition` — what `tableDdl` creates on a device. `false` when your table has
   * no such column: the key is then only in the sidecar, and reads cannot be pinned to an
   * instance. A table declared with its own column for the partition's id is written there.
   */
  readonly partitionColumn?: string | false;
}

/**
 * The fold's side of the two writers (D20): a visible record is UPSERTed into its table, a
 * tombstoned one deleted, with the capture guard in its fold state so none of it is logged as the
 * app's own and the strict guard lets it by. Stamps stay in the sidecar; the app's tables hold values only, in the driver's dialect.
 * A document column is left out of both the insert and the update: its cell is the lineage, and
 * the column holds the snapshot the materialiser writes (RFC-0023 §6.1).
 */
export function tablesProjection(
  driver: SqlDriver,
  tables: readonly Table[],
  options: ProjectionOptions = {},
): Projection {
  const dialect = driverDialect(driver);
  const hidden = options.partitionColumn ?? PARTITION_COLUMN;
  const byName = new Map(tables.map((t) => [String(t.name), t]));
  const relation = (table: Table) =>
    dialect.name === "postgres" ? pgRelation(table) : quote(table.name);
  const statements = new Map(
    tables.map((table) => {
      const columns = valueColumns(table);
      const names = columns.map(([, , , sql]) => sql);
      // the partition column is never a schema column: the hidden one, or the app's own for the id
      const place = partitionPlace(table, { dialect: dialect.name, hidden });
      if (place !== undefined) names.push(...place.columns);
      const pk = table.columnNames[table.primaryKey];
      const key = rowKeySql(table, dialect.name);
      const updates = names.map((n) => `${n} = excluded.${n}`).join(", ");
      const marks = names
        .map((_, i) => dialect.placeholder(i + 1, columns[i]?.[2].def.kind))
        .join(", ");
      const upsert = `INSERT INTO ${relation(table)} (${names.join(", ")}) VALUES (${marks}) ON CONFLICT(${key.columns.join(", ")}) DO UPDATE SET ${updates}`;
      const remove = `DELETE FROM ${relation(table)} WHERE ${key.is(dialect.placeholder(1))}`;
      const derived = new Map(
        tableColumns(table)
          .filter(([, , column]) => column.def.derived !== undefined)
          .map(([, name, column]) => [name, column] as const),
      );
      const documents = new Map(
        tableColumns(table)
          .filter(([, , column]) => column.def.doc !== undefined)
          .map(([, name, column, sql]) => [
            name,
            `UPDATE ${relation(table)} SET ${sql} = ${dialect.placeholder(1, column.def.kind)} WHERE ${key.is(dialect.placeholder(2))}`,
          ]),
      );
      return [
        String(table.name),
        {
          table,
          columns,
          upsert,
          remove,
          key,
          pk,
          place,
          derived,
          documents,
          target: relation(table),
        },
      ] as const;
    }),
  );
  const rowSync = options.rowSync;
  const projection: Projection = {
    apply: async (rows) => {
      // the same commit the rows land in: a query cannot see a row without its sync state
      await rowSync?.apply(rows);
      // per table, one multi-row upsert for what is visible: a round trip per chunk, not per row
      const upserts = new Map<string, SqlValue[][]>();
      for (const { table, key, record } of rows) {
        const plan = statements.get(String(table));
        if (plan === undefined) continue;
        // a record whose insert has not arrived holds no key column: an edit folded ahead of
        // its row has nothing to be a row of yet, and lands with the insert, already merged
        const inserted = plan.pk === undefined || record.cells.has(plan.pk);
        if (!isVisible(record) || !inserted) {
          await driver.run(plan.remove, [String(key)]);
          continue;
        }
        const values = plan.columns.map(([, name, column]) => {
          const held = record.cells.get(name)?.value ?? null;
          // a counter cell stores individual increments; the app's table holds the read — their sum
          const value = column.def.merge === "counter" && held !== null ? counterValue(held) : held;
          return dialect.cell(column.def.kind, value);
        });
        if (plan.place !== undefined) values.push(...plan.place.held(record.partition));
        const held = upserts.get(plan.upsert);
        if (held === undefined) upserts.set(plan.upsert, [values]);
        else held.push(values);
      }
      for (const [upsert, values] of upserts) await insertRows(driver, upsert, values);
    },
    derive: async (rows) => {
      for (const { table, key, values } of rows) {
        const plan = statements.get(String(table));
        const set = [...values].flatMap(([name, value]) => {
          const column = plan?.derived.get(name);
          return column === undefined ? [] : [[name, column, value] as const];
        });
        if (plan === undefined || set.length === 0) continue;
        const assignments = set
          .map(
            ([name, column], i) =>
              `${columnSql(plan.table, name)} = ${dialect.placeholder(i + 1, column.def.kind)}`,
          )
          .join(", ");
        await driver.run(
          `UPDATE ${plan.target} SET ${assignments} WHERE ${plan.key.is(dialect.placeholder(set.length + 1))}`,
          [...set.map(([, column, value]) => dialect.cell(column.def.kind, value)), String(key)],
        );
      }
    },
    writeDocColumns: async (writes) => {
      for (const { table, key, column, bytes } of writes) {
        const update = statements.get(String(table))?.documents.get(column);
        if (update !== undefined) await driver.run(update, [bytes ?? null, String(key)]);
      }
    },
    clear: async () => {
      await rowSync?.clear();
      for (const table of byName.values()) await driver.run(`DELETE FROM ${relation(table)}`);
    },
    remove: async (keys) => {
      await rowSync?.remove(keys);
      for (const [table, set] of keys) {
        const plan = statements.get(table);
        if (plan === undefined) continue;
        for (const key of set) await driver.run(plan.remove, [key]);
      }
    },
  };
  // every write here is the fold's, so each passes the strict guard (gaps U5) and only these do
  return {
    apply: (rows) => folding(driver, () => projection.apply(rows)),
    derive: (rows) => folding(driver, () => projection.derive(rows)),
    writeDocColumns: (writes) => folding(driver, () => projection.writeDocColumns(writes)),
    clear: () => folding(driver, () => projection.clear()),
    remove: (keys) => folding(driver, () => projection.remove(keys)),
    prepare: async () => {
      for (const sql of dialect.capture.guardRow) await driver.run(sql);
    },
  };
}
