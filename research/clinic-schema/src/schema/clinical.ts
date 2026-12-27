import { type AnyPgColumn, integer, text } from "drizzle-orm/pg-core";

import { suggestion } from "./ai";
import { oneOf, patientRef, recorded, ref, tenantFk, tenantKeys, tenantRules } from "./columns";
import { encounter } from "./encounters";
import { patient } from "./patients";
import { byStaff } from "./practice";

/** Where a clinical row came from. `ai_accepted` rows exist only because a person accepted a suggestion. */
export const clinicalSource = ["staff", "patient", "device", "import", "ai_accepted"] as const;

/**
 * The columns every clinical row shares: whose record it is, which visit, who recorded it and when, its status
 * and version, and where it came from.
 */
export const clinicalColumns = <TTable extends string>(table: TTable) => ({
  ...tenantKeys(table),
  patientId: patientRef().notNull(),
  encounterId: ref("encounter"),
  ...recorded(),
  status: text().notNull(),
  version: integer().notNull().default(1),
  source: text().notNull().default("staff"),
  suggestionId: ref("suggestion"),
});

/**
 * The rules for {@link clinicalColumns}, with the statuses this row allows.
 *
 * @example
 * (t) => [...clinicalRules(t, ["active", "resolved", "entered_in_error"])]
 */
export const clinicalRules = (
  t: {
    orgId: AnyPgColumn;
    id: AnyPgColumn;
    patientId: AnyPgColumn;
    encounterId: AnyPgColumn;
    recordedBy: AnyPgColumn;
    status: AnyPgColumn;
    source: AnyPgColumn;
    suggestionId: AnyPgColumn;
  },
  statuses: readonly string[],
) => [
  ...tenantRules(t),
  tenantFk(t, t.patientId, () => patient),
  tenantFk(t, t.encounterId, () => encounter),
  tenantFk(t, t.suggestionId, () => suggestion),
  byStaff(t, t.recordedBy),
  oneOf(t.status, statuses),
  oneOf(t.source, clinicalSource),
];
