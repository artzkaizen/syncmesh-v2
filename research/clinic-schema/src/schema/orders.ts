import { sql } from "drizzle-orm";
import { check, integer, numeric, snakeCase, text } from "drizzle-orm/pg-core";
import { encryptedText } from "drizzle-tenancy/schema";
import { instant } from "drizzle-tenancy/temporal";

import { document } from "./chart";
import { clinicalColumns, clinicalRules } from "./clinical";
import { coding, dateRange, oneOf, ref, tenantFk, tenantKeys, tenantRules } from "./columns";
import { directoryOrganization, directoryPractitioner } from "./directory";
import { byStaff } from "./practice";
import { codingFk } from "./terminology";

/** A prescription (FHIR `MedicationRequest`). It can't reach `sent` without someone's approval. */
export const medicationRequest = snakeCase.table(
  "medication_request",
  {
    ...clinicalColumns("medication_request"),
    ...coding(),
    doseText: encryptedText(),
    quantity: numeric(),
    refills: integer().notNull().default(0),
    checkedBy: ref("staff"),
    approvedBy: ref("staff"),
    signatureTaskId: ref("signature_task"),
    /** E-Rezept id (DE) or the eRx vendor's id (US). */
    externalId: text(),
  },
  (t) => [
    ...clinicalRules(t, [
      "draft",
      "checked",
      "queued_for_signature",
      "signed",
      "sent",
      "cancelled",
      "entered_in_error",
    ]),
    codingFk(t),
    byStaff(t, t.checkedBy),
    byStaff(t, t.approvedBy),
    tenantFk(t, t.signatureTaskId, () => signatureTask),
    check("medication_request_sent_check", sql`${t.status} <> 'sent' OR ${t.approvedBy} IS NOT NULL`),
  ],
);

/** A certificate of incapacity for work (DE: eAU). */
export const sickNote = snakeCase.table(
  "sick_note",
  {
    ...clinicalColumns("sick_note"),
    period: dateRange().notNull(),
    initial: text().notNull().default("initial"),
    signatureTaskId: ref("signature_task"),
  },
  (t) => [
    ...clinicalRules(t, ["draft", "queued_for_signature", "signed", "sent", "cancelled", "entered_in_error"]),
    tenantFk(t, t.signatureTaskId, () => signatureTask),
    oneOf(t.initial, ["initial", "follow_up"]),
  ],
);

/** One diagnosis on a sick note, in ICD-10-GM. */
export const sickNoteDiagnosis = snakeCase.table(
  "sick_note_diagnosis",
  {
    ...tenantKeys("sick_note_diagnosis"),
    sickNoteId: ref("sick_note").notNull(),
    ...coding(),
  },
  (t) => [...tenantRules(t), tenantFk(t, t.sickNoteId, () => sickNote), codingFk(t)],
);

/** A referral to another practitioner or organization from the directory. */
export const referral = snakeCase.table(
  "referral",
  {
    ...clinicalColumns("referral"),
    /** The specialty referred to. */
    ...coding(),
    toPractitionerId: ref("directory_practitioner"),
    toOrganizationId: ref("directory_organization"),
    reason: encryptedText(),
    urgency: text().notNull().default("routine"),
    documentId: ref("document"),
    signatureTaskId: ref("signature_task"),
  },
  (t) => [
    ...clinicalRules(t, ["draft", "active", "completed", "revoked", "entered_in_error"]),
    codingFk(t),
    tenantFk(t, t.toPractitionerId, () => directoryPractitioner),
    tenantFk(t, t.toOrganizationId, () => directoryOrganization),
    tenantFk(t, t.documentId, () => document),
    tenantFk(t, t.signatureTaskId, () => signatureTask),
    oneOf(t.urgency, ["routine", "urgent", "asap", "stat"]),
  ],
);

/** A lab, imaging or therapy order (FHIR `ServiceRequest`). */
export const serviceRequest = snakeCase.table(
  "service_request",
  {
    ...clinicalColumns("service_request"),
    category: text().notNull(),
    ...coding(),
    priority: text().notNull().default("routine"),
    performerOrganizationId: ref("directory_organization"),
    specimenNote: encryptedText(),
  },
  (t) => [
    ...clinicalRules(t, ["draft", "active", "on_hold", "completed", "revoked", "entered_in_error"]),
    codingFk(t),
    tenantFk(t, t.performerOrganizationId, () => directoryOrganization),
    oneOf(t.category, ["laboratory", "imaging", "therapy"]),
    oneOf(t.priority, ["routine", "urgent", "asap", "stat"]),
  ],
);

/**
 * A report of results (FHIR `DiagnosticReport`). Its values are `observation` rows pointing back at it, one model
 * for every lab where Open Dental has three (`labresult`, `ehrlab*`, `medlab*`).
 */
export const diagnosticReport = snakeCase.table(
  "diagnostic_report",
  {
    ...clinicalColumns("diagnostic_report"),
    serviceRequestId: ref("service_request"),
    category: text().notNull(),
    ...coding(),
    issuedAt: instant(),
    conclusion: encryptedText(),
    documentId: ref("document"),
  },
  (t) => [
    ...clinicalRules(t, ["registered", "partial", "preliminary", "final", "amended", "cancelled", "entered_in_error"]),
    codingFk(t),
    tenantFk(t, t.serviceRequestId, () => serviceRequest),
    tenantFk(t, t.documentId, () => document),
  ],
);

/** A document a PVS, the TI or an eRx vendor must sign. We record the outcome; we never sign. */
export const signatureTask = snakeCase.table(
  "signature_task",
  {
    ...tenantKeys("signature_task"),
    signerStaffId: ref("staff").notNull(),
    system: text().notNull(),
    state: text().notNull().default("queued"),
    externalId: text(),
    decidedAt: instant(),
  },
  (t) => [
    ...tenantRules(t),
    byStaff(t, t.signerStaffId),
    oneOf(t.system, ["pvs", "ti", "erx_vendor"]),
    oneOf(t.state, ["queued", "signed", "rejected", "failed"]),
  ],
);
