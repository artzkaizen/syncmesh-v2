import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  integer,
  jsonb,
  numeric,
  snakeCase,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { encryptedText, sharedOrgColumn, sharedRows, subjectEncrypted } from "drizzle-tenancy/schema";
import { instant, plainDate } from "drizzle-tenancy/temporal";

import { clinicalColumns, clinicalRules } from "./clinical";
import {
  type Id,
  coding,
  id,
  instantRange,
  oneOf,
  patientRef,
  ref,
  stamps,
  tenantFk,
  tenantKeys,
  tenantRules,
} from "./columns";
import { encounter } from "./encounters";
import { patient } from "./patients";
import { byStaff } from "./practice";
import { diagnosticReport } from "./orders";
import { appointment, service } from "./scheduling";
import { codingFk } from "./terminology";

/** A problem or diagnosis (FHIR `Condition`), coded in ICD-10-GM, ICD-10-CM or SNOMED CT. */
export const condition = snakeCase.table(
  "condition",
  {
    ...clinicalColumns("condition"),
    ...coding(),
    /** German diagnosis certainty: `G` confirmed, `V` suspected, `A` excluded, `Z` state after. */
    certainty: text(),
    clinicalStatus: text().notNull(),
    onset: instant(),
    abatement: instant(),
    note: encryptedText(),
  },
  (t) => [
    ...clinicalRules(t, ["unconfirmed", "provisional", "confirmed", "refuted", "entered_in_error"]),
    codingFk(t),
    oneOf(t.certainty, ["G", "V", "A", "Z"]),
    oneOf(t.clinicalStatus, ["active", "recurrence", "relapse", "inactive", "remission", "resolved"]),
  ],
);

/** An allergy or intolerance (FHIR `AllergyIntolerance`). The substance is the coding. */
export const allergy = snakeCase.table(
  "allergy",
  {
    ...clinicalColumns("allergy"),
    ...coding(),
    reaction: encryptedText(),
    severity: text(),
    criticality: text(),
  },
  (t) => [
    ...clinicalRules(t, ["active", "inactive", "resolved", "entered_in_error"]),
    codingFk(t),
    oneOf(t.severity, ["mild", "moderate", "severe"]),
    oneOf(t.criticality, ["low", "high", "unable_to_assess"]),
  ],
);

/** A medication the patient takes (FHIR `MedicationStatement`), coded in PZN, ATC or RxNorm. */
export const medicationStatement = snakeCase.table(
  "medication_statement",
  {
    ...clinicalColumns("medication_statement"),
    ...coding(),
    doseText: encryptedText(),
    period: instantRange(),
  },
  (t) => [
    ...clinicalRules(t, ["active", "completed", "stopped", "on_hold", "entered_in_error"]),
    codingFk(t),
  ],
);

/** A measurement: a vital sign, a lab value, a score (FHIR `Observation`), coded in LOINC with UCUM units. */
export const observation = snakeCase.table(
  "observation",
  {
    ...clinicalColumns("observation"),
    category: text().notNull(),
    ...coding(),
    /** Exact decimal, never a float. */
    valueQuantity: numeric(),
    /** UCUM, e.g. `mm[Hg]`. */
    unit: text(),
    valueText: encryptedText(),
    interpretation: text(),
    effectiveAt: instant().notNull(),
    diagnosticReportId: ref("diagnostic_report"),
  },
  (t) => [
    ...clinicalRules(t, ["registered", "preliminary", "final", "amended", "cancelled", "entered_in_error"]),
    codingFk(t),
    tenantFk(t, t.diagnosticReportId, () => diagnosticReport),
    oneOf(t.category, ["vital_signs", "laboratory", "survey", "social_history", "exam", "imaging"]),
    oneOf(t.interpretation, ["N", "L", "H", "LL", "HH", "A", "AA"]),
  ],
);

/** A vaccination given (FHIR `Immunization`). */
export const immunization = snakeCase.table(
  "immunization",
  {
    ...clinicalColumns("immunization"),
    ...coding(),
    lotNumber: text(),
    occurredAt: instant().notNull(),
    bodySite: text(),
  },
  (t) => [...clinicalRules(t, ["completed", "not_done", "entered_in_error"]), codingFk(t)],
);

/** A procedure done (FHIR `Procedure`), coded in OPS or CPT. */
export const procedure = snakeCase.table(
  "procedure",
  {
    ...clinicalColumns("procedure"),
    ...coding(),
    performedAt: instant().notNull(),
    performerStaffId: ref("staff"),
    note: encryptedText(),
  },
  (t) => [
    ...clinicalRules(t, ["preparation", "in_progress", "completed", "not_done", "entered_in_error"]),
    codingFk(t),
    byStaff(t, t.performerStaffId),
  ],
);

/** A condition in a blood relative (FHIR `FamilyMemberHistory`). Open Dental: `familyhealth`. */
export const familyMemberHistory = snakeCase.table(
  "family_member_history",
  {
    ...clinicalColumns("family_member_history"),
    relationship: text().notNull(),
    ...coding(),
    onsetAge: integer(),
    deceased: boolean(),
    note: encryptedText(),
  },
  (t) => [...clinicalRules(t, ["partial", "completed", "entered_in_error"]), codingFk(t)],
);

/**
 * A note. A trigger in the custom migration refuses any change to a signed note; a correction is a new note whose
 * `amendsId` points at the old one.
 */
export const clinicalNote = snakeCase.table(
  "clinical_note",
  {
    ...clinicalColumns("clinical_note"),
    kind: text().notNull(),
    title: text(),
    /** The structured note, encrypted. */
    body: encryptedText().notNull(),
    signedBy: ref("staff"),
    signedAt: instant(),
    amendsId: ref("clinical_note"),
    template: text(),
  },
  (t) => [
    ...clinicalRules(t, ["final", "signed", "entered_in_error"]),
    byStaff(t, t.signedBy),
    tenantFk(t, t.amendsId, () => t),
    oneOf(t.kind, ["progress", "soap", "letter", "findings", "telehealth"]),
    check(
      "clinical_note_signed_check",
      sql`${t.status} <> 'signed' OR (${t.signedBy} IS NOT NULL AND ${t.signedAt} IS NOT NULL)`,
    ),
  ],
);

/** The autosaved draft behind a note being written. Deleted when the note is signed. */
export const noteDraft = snakeCase.table(
  "note_draft",
  {
    ...tenantKeys("note_draft"),
    encounterId: ref("encounter").notNull(),
    staffId: ref("staff").notNull(),
    body: encryptedText().notNull(),
    baseVersion: integer().notNull().default(0),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.encounterId, t.staffId),
    tenantFk(t, t.encounterId, () => encounter),
    byStaff(t, t.staffId),
  ],
);

/** A stored file: an upload, a letter, a lab report. The bytes live in object storage at `storageKey`. */
export const file = snakeCase.table(
  "file",
  {
    ...tenantKeys("file"),
    /** `org/<org>/<id>`. */
    storageKey: text().notNull(),
    contentType: text().notNull(),
    bytes: bigint({ mode: "number" }).notNull(),
    sha256: text().notNull(),
    uploadedByKind: text().notNull(),
    uploadedBy: text(),
    scannedAt: instant(),
    scanResult: text(),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.storageKey),
    check("file_bytes_check", sql`${t.bytes} BETWEEN 1 AND 26214400`),
    oneOf(t.uploadedByKind, ["staff", "patient", "proxy", "system", "partner"]),
    oneOf(t.scanResult, ["clean", "infected", "error"]),
  ],
);

/** A document in the record: a letter, a lab report, a certificate (FHIR `DocumentReference`). */
export const document = snakeCase.table(
  "document",
  {
    ...tenantKeys("document"),
    patientId: patientRef().notNull(),
    encounterId: ref("encounter"),
    category: text().notNull(),
    title: text().notNull(),
    fileId: ref("file").notNull(),
    status: text().notNull().default("draft"),
    approvedBy: ref("staff"),
    patientVisible: boolean().notNull().default(false),
    releasedAt: instant(),
    releasedBy: ref("staff"),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.encounterId, () => encounter),
    tenantFk(t, t.fileId, () => file),
    byStaff(t, t.approvedBy),
    byStaff(t, t.releasedBy),
    oneOf(t.category, ["letter", "lab_report", "imaging", "certificate", "consent", "upload", "other"]),
    oneOf(t.status, ["draft", "approved", "sent", "entered_in_error"]),
  ],
);

/**
 * A form definition (FHIR `Questionnaire` JSON). Shipped forms have no org. Open Dental has two form systems,
 * `sheet*` and `eform*`, and stores pixel positions and fonts on every filled-in field.
 */
export const questionnaire = snakeCase.table(
  "questionnaire",
  {
    id: id("questionnaire"),
    orgId: sharedOrgColumn().$type<Id<"org">>(),
    name: text().notNull(),
    version: text().notNull(),
    definition: jsonb().notNull(),
    status: text().notNull().default("draft"),
    ...stamps(),
  },
  (t) => [
    ...sharedRows(t.orgId),
    uniqueIndex().on(t.orgId, t.name, t.version),
    oneOf(t.status, ["draft", "active", "retired"]),
  ],
);

/** A filled-in form. Can gate joining a video visit when the service requires it. */
export const questionnaireResponse = snakeCase.table(
  "questionnaire_response",
  {
    ...tenantKeys("questionnaire_response"),
    patientId: patientRef().notNull(),
    questionnaireId: ref("questionnaire")
      .notNull()
      .references(() => questionnaire.id),
    /** The answers, sealed under the patient's own keyring. */
    answers: subjectEncrypted(text(), { subjectColumn: "patientId" }).notNull(),
    status: text().notNull().default("in_progress"),
    submittedByKind: text().notNull(),
    appointmentId: ref("appointment"),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.appointmentId, () => appointment),
    oneOf(t.status, ["in_progress", "completed", "amended", "entered_in_error"]),
    oneOf(t.submittedByKind, ["patient", "proxy", "staff"]),
  ],
);

/** A plan of care (FHIR `CarePlan`). */
export const carePlan = snakeCase.table(
  "care_plan",
  {
    ...clinicalColumns("care_plan"),
    title: text().notNull(),
    period: instantRange(),
    description: encryptedText(),
  },
  (t) => [...clinicalRules(t, ["draft", "active", "on_hold", "completed", "revoked", "entered_in_error"])],
);

/** One goal of a care plan (FHIR `Goal`). */
export const carePlanGoal = snakeCase.table(
  "care_plan_goal",
  {
    ...tenantKeys("care_plan_goal"),
    carePlanId: ref("care_plan").notNull(),
    description: encryptedText().notNull(),
    ...coding(),
    dueOn: plainDate(),
    status: text().notNull().default("proposed"),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.carePlanId, () => carePlan),
    codingFk(t),
    oneOf(t.status, ["proposed", "active", "achieved", "cancelled"]),
  ],
);

/** A patient due back: a check-up, a follow-up. Open Dental: `recall`, `recalltype`. */
export const recall = snakeCase.table(
  "recall",
  {
    ...tenantKeys("recall"),
    patientId: patientRef().notNull(),
    dueOn: plainDate().notNull(),
    precision: text().notNull().default("day"),
    reason: text().notNull(),
    serviceId: ref("service"),
    source: text().notNull().default("manual"),
    status: text().notNull().default("due"),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.serviceId, () => service),
    oneOf(t.precision, ["day", "month"]),
    oneOf(t.source, ["manual", "cohort"]),
    oneOf(t.status, ["due", "contacted", "booked", "done", "cancelled"]),
  ],
);
