import {
  type AnyPgColumn,
  boolean,
  foreignKey,
  integer,
  snakeCase,
  text,
  unique,
} from "drizzle-orm/pg-core";
import { getColumnTable, getTableName } from "drizzle-orm";
import { sharedOrgColumn, sharedRows } from "drizzle-tenancy/schema";
import { plainDate } from "drizzle-tenancy/temporal";

import { type Id, id, ref } from "./columns";

/** The id and the nullable org of a table whose `NULL`-org rows are shipped to every practice. */
const sharedKeys = <TTable extends string>(table: TTable) => ({
  id: id(table),
  orgId: sharedOrgColumn().$type<Id<"org">>(),
});

/**
 * One version of one code system: ICD-10-GM 2026, OPS, EBM, GOÄ, LOINC, UCUM, ATC, SNOMED CT (Germany holds a
 * national licence since 2021). Shipped rows have no org; a practice may add its own local systems.
 */
export const codeSystem = snakeCase.table(
  "code_system",
  {
    ...sharedKeys("code_system"),
    /** Canonical URI, e.g. `http://fhir.de/CodeSystem/bfarm/icd-10-gm`. */
    system: text().notNull(),
    version: text().notNull(),
    name: text().notNull(),
    publisher: text(),
    /** Who may use it, when a licence restricts that (PZN needs an ABDATA licence). */
    licence: text(),
    validFrom: plainDate(),
    validUntil: plainDate(),
  },
  (t) => [...sharedRows(t.orgId), unique().on(t.system, t.version)],
);

/**
 * One code in one version of a code system. A single table for every terminology, where Open Dental keeps one
 * table per system (`icd10`, `snomed`, `loinc`, `rxnorm`, `cvx`, `ucum`, `cpt`, `hcpcs`).
 */
export const terminologyConcept = snakeCase.table(
  "terminology_concept",
  {
    ...sharedKeys("terminology_concept"),
    system: text().notNull(),
    version: text().notNull(),
    code: text().notNull(),
    display: text().notNull(),
    parentCode: text(),
    active: boolean().notNull().default(true),
  },
  (t) => [
    ...sharedRows(t.orgId),
    unique().on(t.system, t.version, t.code),
    foreignKey({
      name: "terminology_concept_system_fk",
      columns: [t.system, t.version],
      foreignColumns: [codeSystem.system, codeSystem.version],
    }),
  ],
);

/**
 * A named list of codes a screen picks from: cancel reasons, document categories, common allergens. It replaces
 * Open Dental's `definition` table, which holds every pick list in one table keyed by a category number.
 */
export const valueSet = snakeCase.table(
  "value_set",
  {
    ...sharedKeys("value_set"),
    /** Canonical URL; shipped sets use the platform's, a practice's own sets its own. */
    url: text().notNull(),
    name: text().notNull(),
    /** What the list is for, e.g. `appointment_cancel_reason`. Code reads the set by purpose. */
    purpose: text().notNull(),
    version: text().notNull(),
  },
  (t) => [...sharedRows(t.orgId), unique().on(t.url, t.version)],
);

/** One code in a value set, with the practice's order and an optional label of its own. */
export const valueSetConcept = snakeCase.table(
  "value_set_concept",
  {
    ...sharedKeys("value_set_concept"),
    valueSetId: ref("value_set")
      .notNull()
      .references(() => valueSet.id),
    system: text().notNull(),
    version: text().notNull(),
    code: text().notNull(),
    label: text(),
    sortOrder: integer().notNull().default(0),
    hidden: boolean().notNull().default(false),
  },
  (t) => [
    ...sharedRows(t.orgId),
    unique().on(t.valueSetId, t.system, t.code),
    foreignKey({
      name: "value_set_concept_code_fk",
      columns: [t.system, t.version, t.code],
      foreignColumns: [terminologyConcept.system, terminologyConcept.version, terminologyConcept.code],
    }),
  ],
);

/**
 * A foreign key from a row's {@link coding} columns to `terminology_concept`. Unchecked while any of the three is
 * `NULL` (`MATCH SIMPLE`), so a row may carry display text alone.
 *
 * @example
 * codingFk(t)
 */
export const codingFk = (t: { codeSystem: AnyPgColumn; codeVersion: AnyPgColumn; code: AnyPgColumn }) =>
  foreignKey({
    name: `${getTableName(getColumnTable(t.code))}_code_fk`,
    columns: [t.codeSystem, t.codeVersion, t.code],
    foreignColumns: [terminologyConcept.system, terminologyConcept.version, terminologyConcept.code],
  });
