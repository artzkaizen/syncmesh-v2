import type { ScalarKind } from "@syncmesh/policy";
import type { ColumnKind } from "@syncmesh/schema";

import type { ItemsSql } from "./rule-sql.js";

/** The scalar kind a column's values have in a rule's eyes; a json or blob column is no identity, so nothing matches it. */
export const columnScalarKind = (kind: ColumnKind): ScalarKind | undefined => {
  switch (kind) {
    case "text":
    case "uuid":
      return "string";
    case "integer":
    case "float":
    case "timestamp":
      return "number";
    case "boolean":
      return "boolean";
    default:
      return undefined;
  }
};

/** The column as `evaluate` compares it: numbers as numbers, timestamps as their epoch milliseconds. */
export const columnExpr = (kind: ColumnKind, name: string): string => {
  switch (kind) {
    case "integer":
    case "float":
      return `${name}::float8`;
    case "timestamp":
      return `(EXTRACT(EPOCH FROM ${name}) * 1000)::float8`;
    case "uuid":
      return `${name}::text`;
    default:
      return name;
  }
};

/** The Postgres type a value of each kind is compared as. */
export const PG_KINDS = {
  string: "text",
  number: "float8",
  boolean: "boolean",
  null: "text",
} as const satisfies Readonly<Record<ScalarKind, string>>;

/** The items of a JSON list in Postgres that are of one kind, in the form that kind is compared in. */
export const jsonbItems = (list: string, kind: ScalarKind): ItemsSql => ({
  sql: `SELECT ((e.v) #>> '{}')::${PG_KINDS[kind]} FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${list}) = 'array' THEN ${list} ELSE '[]'::jsonb END) AS e(v) WHERE jsonb_typeof(e.v) = '${kind}'`,
  params: [],
  present: { sql: `COALESCE(jsonb_typeof(${list}) = 'array', FALSE)`, params: [] },
});

const SQLITE_KINDS = {
  string: "'text'",
  number: "'integer', 'real'",
  boolean: "'true', 'false'",
  null: "'null'",
} as const satisfies Readonly<Record<ScalarKind, string>>;

/** A column that holds a JSON list, as the items `x IN (…)` takes. */
export const listColumn = (
  name: string,
  kind: ScalarKind,
  dialect: "sqlite" | "postgres",
): ItemsSql =>
  dialect === "postgres"
    ? jsonbItems(`${name}::jsonb`, kind)
    : {
        sql: `SELECT value FROM json_each(CASE WHEN json_type(${name}) = 'array' THEN ${name} ELSE '[]' END) WHERE type IN (${SQLITE_KINDS[kind]})`,
        params: [],
        present: { sql: `COALESCE(json_type(${name}) = 'array', 0)`, params: [] },
      };
