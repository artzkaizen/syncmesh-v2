import type { Principal } from "@syncmesh/engine";
import type { PolicyNode, RoleSet } from "@syncmesh/policy";
import type { Table } from "@syncmesh/schema";

import type { SqlDriver } from "./driver.js";

import { driverDialect } from "./dialect.js";
import { pgRelation, quote } from "./identifiers.js";
import { compileField } from "./read-filter.js";
import { rowKeySql } from "./row-key.js";
import { turnTakingDriver } from "./sql.js";

/** Whether a rule holds of one row of the app's own table, for one user. */
export async function rowAllows(
  connection: SqlDriver,
  { table, key }: { readonly table: Table; readonly key: string },
  asked: { readonly rule: PolicyNode; readonly roles: RoleSet; readonly user: Principal },
): Promise<boolean> {
  const { name } = driverDialect(connection);
  const { sql, params } = compileField(table, asked.roles, asked.rule, asked.user, {
    dialect: name,
  });
  const postgres = name === "postgres";
  let at = 0;
  const placed = postgres ? sql.replaceAll("?", () => `$${String((at += 1))}`) : sql;
  const where = rowKeySql(table, name).is(postgres ? `$${String(params.length + 1)}` : "?");
  const relation = postgres ? pgRelation(table) : quote(table.name);
  const found = await turnTakingDriver(connection).all(
    `SELECT 1 FROM ${relation} WHERE ${placed} AND ${where}`,
    [...params, key],
  );
  return found.length > 0;
}
