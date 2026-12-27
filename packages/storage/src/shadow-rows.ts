import type { RowWrite } from "@syncmesh/engine";
import type { PolicyNode } from "@syncmesh/policy";
import type { Table } from "@syncmesh/schema";

import { counterValue } from "@syncmesh/kernel";
import { NO_ROLES } from "@syncmesh/policy";
import { panic } from "@syncmesh/result";

import type { SqlDriver, SqlValue } from "./driver.js";

import { driverDialect } from "./dialect.js";
import { pgRelation, quote, valueColumns } from "./identifiers.js";
import { insertRows } from "./many-rows.js";
import { compileField } from "./read-filter.js";
import { rowKeySql } from "./row-key.js";
import { inTransaction } from "./sql.js";

/** What some rows are asked: a query over their table that answers keys, or a rule about one user. */
export type AskedRows =
  | { readonly sql: string; readonly params: readonly SqlValue[] }
  | { readonly where: PolicyNode; readonly user: string };

let asked = 0;

/** The query that answers the keys, as this driver writes one. */
const question = (driver: SqlDriver, table: Table, ask: AskedRows) => {
  if ("sql" in ask) return ask;
  const { name } = driverDialect(driver);
  const principal = { account: ask.user, claims: {} };
  const { sql, params } = compileField(table, NO_ROLES, ask.where, principal, { dialect: name });
  let at = 0;
  const placed = name === "postgres" ? sql.replaceAll("?", () => `$${String((at += 1))}`) : sql;
  const key = rowKeySql(table, name).text();
  return { sql: `SELECT ${key} FROM ${quote(table.name)} WHERE ${placed}`, params };
};

/**
 * Which of some rows a condition holds of, where the rows are in no table: they are written to a
 * temporary one that stands in for the app's own, on this connection and for this question, and
 * is gone when it is answered.
 */
export async function rowsWithin(
  driver: SqlDriver,
  table: Table,
  rows: readonly RowWrite[],
  ask: AskedRows,
): Promise<readonly string[]> {
  const dialect = driverDialect(driver);
  const postgres = dialect.name === "postgres";
  const relation = postgres ? pgRelation(table) : `main.${quote(table.name)}`;
  // a query names a table of the default schema bare, which is what lets another stand in for it
  if (postgres && !/^"?public"?\./.test(relation) && relation.includes("."))
    return panic(
      `${table.name} is in a schema of its own, so rows of it that are sealed cannot be found by a condition: erase the whole partition`,
    );
  const bare = quote(table.name);
  const stand = `${postgres ? "pg_temp" : "temp"}.${bare}`;
  const columns = valueColumns(table);
  const pk = table.columnNames[table.primaryKey];
  const names = columns.map(([, , , sql]) => sql).join(", ");
  const marks = columns.map(([, , column], at) => dialect.placeholder(at + 1, column.def.kind));
  const values = rows.flatMap(({ record }) =>
    pk !== undefined && !record.cells.has(pk)
      ? []
      : [
          columns.map(([, name, column]) => {
            const held = record.cells.get(name)?.value ?? null;
            const read =
              column.def.merge === "counter" && held !== null ? counterValue(held) : held;
            return dialect.cell(column.def.kind, read);
          }),
        ],
  );
  const { sql, params } = question(driver, table, ask);
  return inTransaction(driver, async () => {
    await driver.run(`CREATE TEMP TABLE ${bare} AS SELECT * FROM ${relation} WHERE 1 = 0`);
    try {
      await insertRows(
        driver,
        `INSERT INTO ${stand} (${names}) VALUES (${marks.join(", ")})`,
        values,
      );
      // a text of its own: a statement prepared before would go on reading the app's table
      const found = await driver.all(`${sql} /* opened ${String((asked += 1))} */`, [...params]);
      return found.map(([key]) => String(key));
    } finally {
      await driver.run(`DROP TABLE ${stand}`);
    }
  });
}
