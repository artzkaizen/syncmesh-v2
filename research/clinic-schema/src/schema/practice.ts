import { sql } from "drizzle-orm";
import { type AnyPgColumn, boolean, jsonb, snakeCase, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { orgIsolation } from "drizzle-tenancy/schema";

import { organization } from "./auth.generated";
import { file } from "./chart";
import { codingFk } from "./terminology";
import {
  type Id,
  contactPoint,
  contactSystem,
  contactUse,
  coding,
  identifier,
  instantRange,
  oneOf,
  personName,
  ref,
  stamps,
  tenantFk,
  tenantKeys,
  tenantRules,
} from "./columns";

/**
 * A foreign key from a staff column (`recordedBy`, `signedBy`, …) to `staff`.
 *
 * @example
 * byStaff(t, t.recordedBy)
 */
export const byStaff = (t: { orgId: AnyPgColumn }, column: AnyPgColumn) => tenantFk(t, column, () => staff);

/** One practice: the tenant. Its `orgId` is the Better Auth organization's id. */
export const practiceProfile = snakeCase.table(
  "practice_profile",
  {
    orgId: uuid()
      .$type<Id<"org">>()
      .primaryKey()
      .references(() => organization.id),
    legalName: text().notNull(),
    /** The group this practice belongs to, when several practices share one owner. */
    parentOrgId: uuid().$type<Id<"org">>(),
    visibilityMode: text().notNull().default("care_team"),
    /** IANA zone, e.g. `Europe/Berlin`. */
    timeZone: text().notNull(),
    /** BCP 47, e.g. `de-DE`. */
    locale: text().notNull(),
    /** Jurisdiction whose rules apply: `DE` or `US`. Decides which identifiers and code systems are expected. */
    jurisdiction: text().notNull(),
    audioStorageEnabled: boolean().notNull().default(false),
    recordingEnabled: boolean().notNull().default(false),
    ...stamps(),
  },
  (t) => [
    orgIsolation(t.orgId),
    oneOf(t.visibilityMode, ["practice", "care_team"]),
    oneOf(t.jurisdiction, ["DE", "US"]),
  ],
);

/** A practice's own numbers: IK and BSNR in Germany, NPI and tax id in the US. `siteId` set when one site holds it. */
export const practiceIdentifier = snakeCase.table(
  "practice_identifier",
  {
    ...tenantKeys("practice_identifier"),
    siteId: ref("site"),
    ...identifier(text),
  },
  (t) => [...tenantRules(t), tenantFk(t, t.siteId, () => site)],
);

/** A place where the practice sees patients. */
export const site = snakeCase.table(
  "site",
  {
    ...tenantKeys("site"),
    name: text().notNull(),
    timeZone: text().notNull(),
    /** The KV region whose rules apply here (DE), e.g. `BW`, `NRW`. */
    kvRegion: text(),
    active: boolean().notNull().default(true),
    ...stamps(),
  },
  (t) => [...tenantRules(t)],
);

/** A schedulable room, chair or device. */
export const resource = snakeCase.table(
  "resource",
  {
    ...tenantKeys("resource"),
    siteId: ref("site").notNull(),
    kind: text().notNull(),
    name: text().notNull(),
    active: boolean().notNull().default(true),
  },
  (t) => [...tenantRules(t), tenantFk(t, t.siteId, () => site), oneOf(t.kind, ["room", "chair", "device"])],
);

/** A member of the practice's team: one per Better Auth member. Names are not patient data, so they stay plain. */
export const staff = snakeCase.table(
  "staff",
  {
    ...tenantKeys("staff"),
    memberId: uuid().$type<Id<"member">>().notNull().unique(),
    userId: uuid().$type<Id<"user">>().notNull(),
    ...personName(text),
    /** How the person is shown in lists, e.g. `Dr. Weber`. */
    displayName: text().notNull(),
    clinical: boolean().notNull().default(false),
    active: boolean().notNull().default(true),
    signatureImageFileId: ref("file"),
    /** When set, the person works only at the sites in `staff_site`. Open Dental: `userod.ClinicIsRestricted`. */
    siteRestricted: boolean().notNull().default(false),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.userId),
    tenantFk(t, t.signatureImageFileId, () => file),
  ],
);

/** A staff member's own numbers: LANR (DE), NPI or DEA (US). */
export const staffIdentifier = snakeCase.table(
  "staff_identifier",
  {
    ...tenantKeys("staff_identifier"),
    staffId: ref("staff").notNull(),
    ...identifier(text),
  },
  (t) => [...tenantRules(t), byStaff(t, t.staffId)],
);

/** A specialty or licence, e.g. Facharzt für Allgemeinmedizin (FHIR `Practitioner.qualification`). */
export const staffQualification = snakeCase.table(
  "staff_qualification",
  {
    ...tenantKeys("staff_qualification"),
    staffId: ref("staff").notNull(),
    ...coding(),
    issuer: text(),
    period: instantRange(),
  },
  (t) => [...tenantRules(t), byStaff(t, t.staffId), codingFk(t)],
);

/** The sites a site-restricted staff member may work at. Open Dental: `userclinic`. */
export const staffSite = snakeCase.table(
  "staff_site",
  {
    ...tenantKeys("staff_site"),
    staffId: ref("staff").notNull(),
    siteId: ref("site").notNull(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.staffId, t.siteId),
    byStaff(t, t.staffId),
    tenantFk(t, t.siteId, () => site),
  ],
);

/** A staff member's work phone or e-mail. */
export const staffTelecom = snakeCase.table(
  "staff_telecom",
  {
    ...tenantKeys("staff_telecom"),
    staffId: ref("staff").notNull(),
    ...contactPoint(text),
  },
  (t) => [
    ...tenantRules(t),
    byStaff(t, t.staffId),
    oneOf(t.system, contactSystem),
    oneOf(t.use, contactUse),
  ],
);

/** Who is on duty when, for routing and escalation. */
export const onDutyShift = snakeCase.table(
  "on_duty_shift",
  {
    ...tenantKeys("on_duty_shift"),
    staffId: ref("staff").notNull(),
    siteId: ref("site"),
    period: instantRange().notNull(),
    role: text().notNull(),
  },
  (t) => [...tenantRules(t), byStaff(t, t.staffId), tenantFk(t, t.siteId, () => site)],
);

/**
 * One setting, for the practice or for one site. Code declares and validates every key; a setting other rows
 * depend on (time zone, recording) is a column on `practice_profile` instead. Open Dental: `preference`, `clinicpref`.
 */
export const practiceSetting = snakeCase.table(
  "practice_setting",
  {
    ...tenantKeys("practice_setting"),
    siteId: ref("site"),
    key: text().notNull(),
    value: jsonb().notNull(),
    updatedBy: ref("staff").notNull(),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex()
      .on(t.orgId, t.key, t.siteId)
      .where(sql`${t.siteId} IS NOT NULL`),
    uniqueIndex()
      .on(t.orgId, t.key)
      .where(sql`${t.siteId} IS NULL`),
    tenantFk(t, t.siteId, () => site),
    byStaff(t, t.updatedBy),
  ],
);
