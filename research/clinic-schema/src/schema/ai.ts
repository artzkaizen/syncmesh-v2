import { sql } from "drizzle-orm";
import { check, snakeCase, text } from "drizzle-orm/pg-core";
import { encryptedText, subjectEncrypted } from "drizzle-tenancy/schema";
import { duration, instant } from "drizzle-tenancy/temporal";

import { oneOf, patientRef, ref, stamps, tenantFk, tenantKeys, tenantRules } from "./columns";
import { encounter, videoVisit } from "./encounters";
import { patient } from "./patients";
import { byStaff } from "./practice";

/**
 * Something a model proposed. A clinical row exists only after a person accepts it; a rejection keeps its reason.
 */
export const suggestion = snakeCase.table(
  "suggestion",
  {
    ...tenantKeys("suggestion"),
    patientId: patientRef().notNull(),
    encounterId: ref("encounter"),
    kind: text().notNull(),
    proposal: encryptedText().notNull(),
    model: text().notNull(),
    modelVersion: text().notNull(),
    state: text().notNull().default("suggested"),
    decidedBy: ref("staff"),
    decidedAt: instant(),
    reason: text(),
    /** The row created on acceptance. */
    clinicalEntity: text(),
    clinicalId: ref("any"),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.encounterId, () => encounter),
    byStaff(t, t.decidedBy),
    oneOf(t.kind, ["fact", "note_section", "condition", "billing_code", "order", "reply_draft", "recall"]),
    oneOf(t.state, ["suggested", "accepted", "rejected", "edited"]),
    check(
      "suggestion_decided_check",
      sql`${t.state} = 'suggested' OR (${t.decidedBy} IS NOT NULL AND ${t.decidedAt} IS NOT NULL)`,
    ),
    check("suggestion_reason_check", sql`${t.state} <> 'rejected' OR length(trim(${t.reason})) > 0`),
  ],
);

/** What a suggestion rests on: a transcript span, a document, a guideline. Becomes FHIR `Provenance`. */
export const suggestionSource = snakeCase.table(
  "suggestion_source",
  {
    ...tenantKeys("suggestion_source"),
    suggestionId: ref("suggestion").notNull(),
    kind: text().notNull(),
    refId: ref("any"),
    span: text(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.suggestionId, () => suggestion),
    oneOf(t.kind, ["transcript", "document", "chart", "guideline"]),
  ],
);

/** One spoken segment of a visit, kept only with `ai_scribe` consent and sealed under the patient's keyring. */
export const transcriptSegment = snakeCase.table(
  "transcript_segment",
  {
    ...tenantKeys("transcript_segment"),
    patientId: patientRef().notNull(),
    encounterId: ref("encounter").notNull(),
    videoVisitId: ref("video_visit"),
    speaker: text().notNull(),
    /** From the start of the visit. */
    startOffset: duration().notNull(),
    endOffset: duration().notNull(),
    text: subjectEncrypted(text(), { subjectColumn: "patientId" }).notNull(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.encounterId, () => encounter),
    tenantFk(t, t.videoVisitId, () => videoVisit),
    oneOf(t.speaker, ["staff", "patient", "unknown"]),
  ],
);
