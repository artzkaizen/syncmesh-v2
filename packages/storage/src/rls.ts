import type { Principal, StoreFailure, ValidatorSchema } from "@syncmesh/engine";
import type { CellValue, JsonValue } from "@syncmesh/kernel";
import type { PartitionKey } from "@syncmesh/kernel";
import type { AllowBlock, PolicyNode, RoleSet, ScalarKind } from "@syncmesh/policy";
import type { Result } from "@syncmesh/result";
import type { Table } from "@syncmesh/schema";

import { ABILITIES, OUTER_ROLES } from "@syncmesh/kernel";
import { resolveAllow, scalarKind } from "@syncmesh/policy";

import type { SqlDriver, SqlValue } from "./driver.js";

import { pgRelation, tableColumns } from "./identifiers.js";
import { partitionPlace } from "./partition-place.js";
import { PG_KINDS, columnExpr, columnScalarKind, jsonbItems, listColumn } from "./rule-columns.js";
import { compileRule, type Compiled, type RuleSqlSource, type ValueSql } from "./rule-sql.js";
import { attempt } from "./sql.js";

/**
 * The schema's `read` rules as Postgres row-level security (D20 §2, the server half): the caller's
 * principal rides in transaction-local settings, and a policy compiled from the same AST every
 * device evaluates filters every `SELECT` — so a plain `db.select().from(jobs)` on an authority is
 * already the caller's view, with no wrapper at the call site. Writes are deliberately open at
 * this layer: capture judges them against the same rules before COMMIT.
 */

/** A scalar as SQL text in the form its kind takes; the caller has already proved the kind. */
const sqlLiteral = (kind: ScalarKind, value: CellValue): string => {
  if (kind === "string") {
    // SAFETY: the caller matched scalarKind(value) against `kind`, so this one is a string
    return str(value as string);
  }
  if (kind === "boolean") return value === true ? "TRUE" : "FALSE";
  return String(Number(value));
};

const GUC = {
  account: "syncmesh.account",
  role: "syncmesh.role",
  claims: "syncmesh.claims",
  partition: "syncmesh.partition",
} as const;

/** A setting's value, absent-or-empty normalised to SQL NULL. */
const setting = (name: string): string => `NULLIF(current_setting('${name}', TRUE), '')`;

/**
 * Where a policy reads the principal from, as SQL: its account and role as text, its claims as
 * `jsonb`, each NULL when there is none.
 */
export interface PrincipalSource {
  readonly account: string;
  readonly role: string;
  readonly claims: string;
}

/** The principal in the transaction's `syncmesh.*` settings, as `principalSettings` sets them. */
export const SETTINGS = {
  account: setting(GUC.account),
  role: setting(GUC.role),
  claims: `${setting(GUC.claims)}::jsonb`,
} as const satisfies PrincipalSource;

export const str = (value: string): string => `'${value.replaceAll("'", "''")}'`;

/** `claimAt`'s dot-path walk: each step yields NULL unless the value so far is an object. */
const claimExpr = (claims: string, path: string): string => {
  let current = claims;
  for (const segment of path.split(".")) {
    current = `(CASE WHEN jsonb_typeof(${current}) = 'object' THEN (${current}) -> ${str(segment)} ELSE NULL END)`;
  }
  return current;
};

/** What nobody can fail to have an answer to: no account and no role are a no, and `NOT` flips it. */
const leaf = (sql: string): string => `COALESCE(${sql}, FALSE)`;

/**
 * The table's `read` rule as SQL. The principal is read from `from`: the transaction's
 * settings unless told otherwise.
 */
export function policyPredicate(
  table: Table,
  roles: RoleSet,
  allow: AllowBlock,
  from: PrincipalSource = SETTINGS,
): string {
  return rulePredicate(table, roles, resolveAllow(allow, "read"), from);
}

/** What a rule names, read from the session: nobody is known until a statement runs. */
const sessionSource = (table: Table, roles: RoleSet, from: PrincipalSource): RuleSqlSource => {
  const columns = new Map(
    tableColumns(table).map(([key, , column, sql]) => [key, { name: sql, column }]),
  );
  const raw = (sql: string): Compiled => ({ sql, params: [] });
  const claim = (name: string) => claimExpr(from.claims, name);
  const written = (value: JsonValue): ValueSql | undefined => {
    const kind = scalarKind(value);
    // SAFETY: a value with a scalar kind is a CellValue
    return kind === undefined || kind === "null"
      ? undefined
      : { ...raw(sqlLiteral(kind, value as CellValue)), kind };
  };
  return {
    column: (name) => {
      const found = columns.get(name);
      const kind = found && columnScalarKind(found.column.def.kind);
      if (found === undefined || kind === undefined) return undefined;
      return { ...raw(columnExpr(found.column.def.kind, found.name)), kind };
    },
    constant: written,
    user: (name, kind) => {
      if (name === "id") return { ...raw(from.account), kind: "string" };
      const held = claim(name);
      return {
        ...raw(
          `(CASE WHEN jsonb_typeof(${held}) = ${str(kind)} THEN ((${held}) #>> '{}')::${PG_KINDS[kind]} END)`,
        ),
        kind,
      };
    },
    userMissing: (name) => raw(`COALESCE(jsonb_typeof(${claim(name)}) = 'null', TRUE)`),
    items: (list, kind) => {
      if (list.of === "user") return jsonbItems(claim(list.name), kind);
      if (list.of === "row" || list.of === "next") {
        const found = columns.get(list.column);
        return found?.column.def.kind === "json"
          ? listColumn(found.name, kind, "postgres")
          : undefined;
      }
      if (list.of !== "const" || !Array.isArray(list.value)) return undefined;
      const items = list.value.flatMap((item) =>
        scalarKind(item) === kind ? (written(item)?.sql ?? []) : [],
      );
      return { ...raw(items.join(", ")), present: raw("TRUE") };
    },
    // `roleAtLeast` in SQL: a ladder admits the wanted rung and every one before it, a flat set
    // admits exactly the wanted name, and a role the set does not know admits nobody
    role: (name) => {
      const needed = roles.names.indexOf(name);
      if (needed === -1) return raw("FALSE");
      if (!roles.ordered) return raw(leaf(`${from.role} = ${str(name)}`));
      const array = `ARRAY[${roles.names.map(str).join(", ")}]::text[]`;
      return raw(leaf(`array_position(${array}, ${from.role}) <= ${needed + 1}`));
    },
    outerRole: (partition, admits) => {
      const role = `(${from.claims}) -> ${str(OUTER_ROLES)} ->> ${str(partition)}`;
      return raw(
        admits.length === 0 ? "FALSE" : leaf(`(${role}) IN (${admits.map(str).join(", ")})`),
      );
    },
    granted: (ability) =>
      raw(leaf(`(${from.claims}) -> ${str(ABILITIES)} @> ${str(JSON.stringify(ability))}::jsonb`)),
    userHas: (name, value) =>
      raw(
        `(CASE WHEN jsonb_typeof(${claim(name)}) = 'array' THEN (${claim(name)}) @> ${str(JSON.stringify(value))}::jsonb END)`,
      ),
    always: raw("TRUE"),
    never: raw("FALSE"),
    collate: ' COLLATE "C"',
  };
};

/**
 * One rule as SQL — a table's resolved `read` rule, or a column's field rule (E06, D40): true for
 * exactly the rows a device lets through, and NULL, which no policy lets through, where it fails.
 */
export function rulePredicate(
  table: Table,
  roles: RoleSet,
  rule: PolicyNode,
  from: PrincipalSource = SETTINGS,
): string {
  return compileRule(rule, sessionSource(table, roles, from)).sql;
}

/**
 * The open policy `servedReadDdl` gives a table that had no row-level security, so serving it
 * changes nothing for other roles. {@link rlsDdl} drops it: its own policies are the table's.
 */
export const SERVED_OPEN_POLICY = "syncmesh_served_others";

export interface RlsOptions {
  /** The column holding the partition key, pinned when the `partition` setting is set. Default `_partition`; `false` when the table has no such column. */
  readonly partitionColumn?: string | false;
}

/**
 * The DDL that puts a table's `read` rule into the database itself: RLS enabled and forced (so
 * the table's owner is filtered too), one SELECT policy from the rule, and open write policies —
 * writes are capture's to judge. The open policy a served table was given before ({@link
 * SERVED_OPEN_POLICY}) is dropped, as it would OR every row back in. Idempotent; superusers and BYPASSRLS roles are outside RLS by
 * Postgres's own rules, so serve the app through a plain role.
 */
export function rlsDdl(
  table: Table,
  roles: RoleSet,
  allow: AllowBlock | undefined,
  options: RlsOptions = {},
): readonly string[] {
  const name = pgRelation(table);
  const place = partitionPlace(table, {
    dialect: "postgres",
    hidden: options.partitionColumn,
  });
  const filters: string[] = [];
  // a table with no rules is readable by anyone who holds it — what can() says for "read"
  if (allow !== undefined) filters.push(policyPredicate(table, roles, allow));
  if (place !== undefined)
    filters.push(
      `(${setting(GUC.partition)} IS NULL OR ${place.key()} = ${setting(GUC.partition)})`,
    );
  const predicate = filters.length === 0 ? "TRUE" : filters.map((f) => `(${f})`).join(" AND ");
  return [
    `ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE ${name} FORCE ROW LEVEL SECURITY`,
    // permissive policies OR together: an open one beside the rule would read every row
    `DROP POLICY IF EXISTS "${SERVED_OPEN_POLICY}" ON ${name}`,
    `DROP POLICY IF EXISTS "syncmesh_read" ON ${name}`,
    `CREATE POLICY "syncmesh_read" ON ${name} FOR SELECT USING (${predicate})`,
    `DROP POLICY IF EXISTS "syncmesh_insert" ON ${name}`,
    `CREATE POLICY "syncmesh_insert" ON ${name} FOR INSERT WITH CHECK (TRUE)`,
    `DROP POLICY IF EXISTS "syncmesh_update" ON ${name}`,
    `CREATE POLICY "syncmesh_update" ON ${name} FOR UPDATE USING (TRUE) WITH CHECK (TRUE)`,
    `DROP POLICY IF EXISTS "syncmesh_delete" ON ${name}`,
    `CREATE POLICY "syncmesh_delete" ON ${name} FOR DELETE USING (TRUE)`,
  ];
}

/** Installs the read policies for every table the manifest syncs; idempotent. */
export function installRls(
  driver: SqlDriver,
  schema: ValidatorSchema,
  options: RlsOptions = {},
): Promise<Result<void, StoreFailure>> {
  return attempt("could not install row-level security", async () => {
    for (const entry of schema.entries) {
      const roles = schema.kindRoles(entry.partition);
      for (const sql of rlsDdl(entry.table, roles, entry.allow, options)) await driver.run(sql);
    }
  });
}

export interface PrincipalStatement {
  readonly sql: string;
  readonly params: readonly SqlValue[];
}

/** The settings that make a transaction the principal's, as `[setting, value]`. */
export const principalValues = (
  principal: Principal | undefined,
  partition: PartitionKey | undefined,
): readonly (readonly [string, string])[] => [
  // an empty value reads back as NULL through the policies' NULLIF: no principal is nobody, not somebody blank
  [GUC.account, principal?.account ?? ""],
  [GUC.role, principal?.role ?? ""],
  [GUC.claims, principal === undefined ? "" : JSON.stringify(principal.claims)],
  [GUC.partition, partition === undefined ? "" : String(partition)],
];

/**
 * The statements that make a transaction the principal's: `set_config(…, true)` is transaction-
 * local, so the settings die with COMMIT or ROLLBACK and the pooled connection carries nothing
 * over. Run them first, inside the transaction the reads will use.
 */
export function principalSettings(
  principal: Principal | undefined,
  options: { readonly partition?: PartitionKey } = {},
): readonly PrincipalStatement[] {
  return principalValues(principal, options.partition).map(([name, value]) => ({
    sql: `SELECT set_config('${name}', $1, TRUE)`,
    params: [value],
  }));
}
