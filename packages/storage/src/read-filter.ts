import type { Principal } from "@syncmesh/engine";
import type { CellValue, JsonValue } from "@syncmesh/kernel";
import type { AllowBlock, PolicyNode, RoleSet, ScalarKind } from "@syncmesh/policy";
import type { AnyColumn, Table } from "@syncmesh/schema";

import { heldAbilities, outerRoles } from "@syncmesh/kernel";
import { claimAt, resolveAllow, roleAtLeast, scalarKind } from "@syncmesh/policy";

import type { SqlDialect } from "./driver.js";

import { POSTGRES, SQLITE } from "./dialect.js";
import { tableColumns } from "./identifiers.js";
import { PG_KINDS, columnExpr, columnScalarKind, listColumn } from "./rule-columns.js";
import {
  compileRule,
  type Compiled,
  type ItemsSql,
  type RuleSqlSource,
  type ValueSql,
} from "./rule-sql.js";

export type { Compiled } from "./rule-sql.js";
export { columnScalarKind } from "./rule-columns.js";

export interface CompileOptions {
  /** Whose constants and cell forms the predicate uses. Default `sqlite`. */
  readonly dialect?: SqlDialect;
}

/** What a rule names, for one principal this device or server already knows. */
const knownSource = (
  columns: ReadonlyMap<string, { readonly name: string; readonly column: AnyColumn }>,
  roles: RoleSet,
  principal: Principal,
  dialect: typeof POSTGRES,
): RuleSqlSource => {
  const yes: Compiled = always({ dialect: dialect.name });
  const no: Compiled = { sql: dialect.name === "postgres" ? "FALSE" : "0", params: [] };
  const postgres = dialect.name === "postgres";
  const bound = (value: JsonValue | undefined): ValueSql | undefined => {
    const kind = scalarKind(value);
    if (kind === undefined || kind === "null") return undefined;
    const form = kind === "string" ? "text" : kind === "boolean" ? "boolean" : "float";
    // SAFETY: scalarKind just proved the value a scalar, which is a CellValue
    const params = [dialect.cell(form, value as CellValue)];
    return { sql: postgres ? `?::${PG_KINDS[kind]}` : "?", params, kind };
  };
  const vouched = (name: string) =>
    name === "id" ? principal.account : claimAt(principal.claims, name);
  const listed = (list: readonly JsonValue[], kind: ScalarKind): ItemsSql => {
    const items = list.flatMap((item) => (scalarKind(item) === kind ? (bound(item) ?? []) : []));
    return {
      sql: items.map((item) => item.sql).join(", "),
      params: items.flatMap((item) => item.params),
      present: { sql: "1 = 1", params: [] },
    };
  };
  return {
    column: (name) => {
      const found = columns.get(name);
      const kind = found && columnScalarKind(found.column.def.kind);
      if (found === undefined || kind === undefined) return undefined;
      const sql = postgres ? columnExpr(found.column.def.kind, found.name) : found.name;
      return { sql, params: [], kind };
    },
    constant: bound,
    user: (name) => bound(vouched(name)),
    userMissing: (name) => ({
      sql: (vouched(name) ?? null) === null ? "1 = 1" : "1 = 0",
      params: [],
    }),
    items: (list, kind) => {
      if (list.of === "row" || list.of === "next") {
        const found = columns.get(list.column);
        return found === undefined || found.column.def.kind !== "json"
          ? undefined
          : listColumn(found.name, kind, dialect.name);
      }
      const held =
        list.of === "const" ? list.value : list.of === "user" ? vouched(list.name) : null;
      return Array.isArray(held) ? listed(held, kind) : undefined;
    },
    role: (name) => (roleAtLeast(roles, principal.role, name) ? yes : no),
    outerRole: (partition, admits) =>
      admits.includes(outerRoles(principal.claims)[partition] ?? "") ? yes : no,
    granted: (ability) => (heldAbilities(principal.claims).includes(ability) ? yes : no),
    userHas: (name, value) => {
      const held = vouched(name);
      if (!Array.isArray(held)) return { sql: "NULL", params: [] };
      return held.some((item) => item === value) ? yes : no;
    },
    always: yes,
    never: no,
    collate: postgres ? ' COLLATE "C"' : "",
  };
};

export function compileRead(
  table: Table,
  roles: RoleSet,
  allow: AllowBlock | undefined,
  principal: Principal,
  options: CompileOptions = {},
): Compiled {
  // a table with no rules is readable by anyone who holds it — what can() says for "read"
  if (allow === undefined) return always(options);
  return compileFor(table, roles, resolveAllow(allow, "read"), principal, options);
}

/**
 * One field rule (E06, D40) as the `WHERE` it would be: what a scoped source puts behind
 * `CASE WHEN … THEN column ELSE NULL END`, so a caller the rule refuses reads `null` there.
 */
export const compileField = compileFor;

const always = (options: CompileOptions): Compiled => ({
  sql: options.dialect === "postgres" ? "TRUE" : "1",
  params: [],
});

/** One policy node for one principal, as SQL over the table's columns. */
function compileFor(
  table: Table,
  roles: RoleSet,
  rule: PolicyNode,
  principal: Principal,
  options: CompileOptions = {},
): Compiled {
  const dialect = options.dialect === "postgres" ? POSTGRES : SQLITE;
  const columns = new Map(
    tableColumns(table).map(([key, , column, sql]) => [key, { name: sql, column }]),
  );
  return compileRule(rule, knownSource(columns, roles, principal, dialect));
}
