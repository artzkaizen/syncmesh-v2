import type { Table } from "@syncmesh/schema";

import type { SqlDriver } from "./driver.js";

import { driverDialect } from "./dialect.js";
const unreachable = (): never => {
  throw new Error("a DDL-only driver stand-in never executes");
};

/**
 * Change capture (D20): the app writes its tables with its ORM; triggers log every row's
 * before and after into `_syncmesh_changes`; at commit the log becomes the kernel changes one
 * event carries. Only the columns whose value changed enter an update, so concurrent edits to
 * different columns of one row both survive the merge.
 */

/**
 * `CREATE TABLE` for a synced table in the driver's dialect: one column per schema column under
 * its database name, plus the column that holds each row's partition (the hidden `_partition`,
 * or the app's own for the id), only the key constrained (D19 — absence reads as `null`).
 */
export const tableDdl = (
  table: Table,
  driver: SqlDriver = { dialect: "sqlite", run: unreachable, all: unreachable },
): string => driverDialect(driver).capture.tableDdl(table);

/** The log and the triggers in the driver's dialect; see `CaptureSql`. */
export const captureDdl = (
  tables: readonly Table[],
  driver: SqlDriver = { dialect: "sqlite", run: unreachable, all: unreachable },
): readonly string[] => driverDialect(driver).capture.captureDdl(tables);
