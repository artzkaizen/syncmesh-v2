import { sql } from "drizzle-orm";
import { integer, snakeCase, text, uniqueIndex } from "drizzle-orm/pg-core";
import { encryptedText } from "drizzle-tenancy/schema";
import { instant } from "drizzle-tenancy/temporal";

import { document } from "./chart";
import { oneOf, patientRef, ref, tenantFk, tenantKeys, tenantRules } from "./columns";
import { patient } from "./patients";
import { byStaff } from "./practice";

/** A staff member's standing relationship to a patient; under `care_team` visibility, it decides who sees the chart. */
export const careTeamMember = snakeCase.table(
  "care_team_member",
  {
    ...tenantKeys("care_team_member"),
    patientId: patientRef().notNull(),
    staffId: ref("staff").notNull(),
    relationship: text().notNull(),
    startedAt: instant().notNull().default(sql`now()`),
    endedAt: instant(),
    addedBy: ref("staff").notNull(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    byStaff(t, t.staffId),
    byStaff(t, t.addedBy),
    uniqueIndex()
      .on(t.orgId, t.patientId, t.staffId)
      .where(sql`${t.endedAt} IS NULL`),
    oneOf(t.relationship, ["attending", "primary", "nursing", "consulting", "front_desk"]),
  ],
);

/** Time-boxed access to one patient for someone outside the care team. */
export const visibilityGrant = snakeCase.table(
  "visibility_grant",
  {
    ...tenantKeys("visibility_grant"),
    patientId: patientRef().notNull(),
    staffId: ref("staff").notNull(),
    reason: text().notNull(),
    expiresAt: instant().notNull(),
    grantedBy: ref("staff").notNull(),
    revokedAt: instant(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    byStaff(t, t.staffId),
    byStaff(t, t.grantedBy),
  ],
);

/** Emergency access past the normal rules, reviewed afterwards. */
export const breakGlassAccess = snakeCase.table(
  "break_glass_access",
  {
    ...tenantKeys("break_glass_access"),
    patientId: patientRef().notNull(),
    staffId: ref("staff").notNull(),
    reason: encryptedText().notNull(),
    openedAt: instant().notNull().default(sql`now()`),
    expiresAt: instant().notNull(),
    reviewedBy: ref("staff"),
    reviewOutcome: text(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    byStaff(t, t.staffId),
    byStaff(t, t.reviewedBy),
    oneOf(t.reviewOutcome, ["justified", "unjustified", "escalated"]),
  ],
);

/** Consent kinds the platform asks for. */
export const consentKind = [
  "treatment",
  "telehealth",
  "recording",
  "data_sharing",
  "portal",
  "ai_scribe",
  "sms",
  "email",
] as const;

/** A consent given or withdrawn. Append-only: withdrawal sets `withdrawnAt`, never deletes. */
export const consent = snakeCase.table(
  "consent",
  {
    ...tenantKeys("consent"),
    patientId: patientRef().notNull(),
    kind: text().notNull(),
    /** The version of the consent text agreed to. */
    version: integer().notNull(),
    grantedAt: instant().notNull(),
    withdrawnAt: instant(),
    method: text().notNull(),
    documentId: ref("document"),
    recordedBy: ref("staff"),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.documentId, () => document),
    byStaff(t, t.recordedBy),
    oneOf(t.kind, consentKind),
    oneOf(t.method, ["signed", "verbal_attested", "portal"]),
  ],
);
