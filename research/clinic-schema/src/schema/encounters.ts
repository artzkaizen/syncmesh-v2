import { jsonb, snakeCase, text, uniqueIndex } from "drizzle-orm/pg-core";
import { retention } from "drizzle-tenancy/schema";
import { duration, instant } from "drizzle-tenancy/temporal";

import { consent } from "./access";
import { file } from "./chart";
import {
  coding,
  instantRange,
  oneOf,
  patientRef,
  ref,
  stamps,
  tenantFk,
  tenantKeys,
  tenantRules,
} from "./columns";
import { patient } from "./patients";
import { byStaff, site } from "./practice";
import { appointment } from "./scheduling";
import { codingFk } from "./terminology";

/** A visit: created at check-in or when a video visit starts (FHIR `Encounter`). */
export const encounter = snakeCase.table(
  "encounter",
  {
    ...tenantKeys("encounter"),
    patientId: patientRef().notNull(),
    appointmentId: ref("appointment"),
    /** FHIR `v3-ActCode`: `AMB` ambulatory, `VR` virtual, `HH` home, `EMER` emergency. */
    class: text().notNull(),
    status: text().notNull(),
    period: instantRange(),
    siteId: ref("site"),
    /** The reason for the visit. */
    ...coding(),
    templateId: ref("encounter_template"),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.appointmentId, () => appointment),
    tenantFk(t, t.siteId, () => site),
    tenantFk(t, t.templateId, () => encounterTemplate),
    codingFk(t),
    oneOf(t.class, ["AMB", "VR", "HH", "EMER"]),
    oneOf(t.status, [
      "planned",
      "arrived",
      "triaged",
      "in_progress",
      "onleave",
      "finished",
      "cancelled",
      "entered_in_error",
    ]),
  ],
);

/** Who took part in a visit, and as what. */
export const encounterParticipant = snakeCase.table(
  "encounter_participant",
  {
    ...tenantKeys("encounter_participant"),
    encounterId: ref("encounter").notNull(),
    staffId: ref("staff").notNull(),
    role: text().notNull(),
    period: instantRange(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.encounterId, () => encounter),
    byStaff(t, t.staffId),
    oneOf(t.role, ["attending", "assistant", "interpreter", "student"]),
  ],
);

/** The steps a kind of visit runs through: forms, orders, checks, and the default note template. */
export const encounterTemplate = snakeCase.table(
  "encounter_template",
  {
    ...tenantKeys("encounter_template"),
    name: text().notNull(),
    /** Code validates the shape. */
    steps: jsonb().notNull(),
    defaultNoteTemplate: text(),
    ...stamps(),
  },
  (t) => [...tenantRules(t)],
);

/** One video appointment's room. */
export const videoVisit = snakeCase.table(
  "video_visit",
  {
    ...tenantKeys("video_visit"),
    appointmentId: ref("appointment").notNull(),
    encounterId: ref("encounter"),
    /** Opaque: never a name or a date. */
    roomName: text().notNull(),
    mode: text().notNull().default("e2ee"),
    provider: text().notNull().default("livekit"),
    status: text().notNull().default("scheduled"),
    openedAt: instant(),
    endedAt: instant(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.appointmentId),
    tenantFk(t, t.appointmentId, () => appointment),
    tenantFk(t, t.encounterId, () => encounter),
    oneOf(t.mode, ["e2ee", "recorded"]),
    oneOf(t.provider, ["livekit", "certified_sdk"]),
    oneOf(t.status, ["scheduled", "lobby_open", "in_call", "ended", "no_show"]),
  ],
);

/**
 * The session log of a video visit (KBV *Verbindungsnachweis*). Deleted after three months.
 */
export const videoSessionEvent = snakeCase.table(
  "video_session_event",
  {
    ...tenantKeys("video_session_event"),
    videoVisitId: ref("video_visit").notNull(),
    livekitEventId: text().notNull(),
    event: text().notNull(),
    participantIdentity: text(),
    at: retention(instant(), { period: { months: 3 }, action: "delete" }).notNull(),
    raw: jsonb().notNull(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.livekitEventId),
    tenantFk(t, t.videoVisitId, () => videoVisit),
  ],
);

/** Who waited in the lobby and who let them in. */
export const videoAdmission = snakeCase.table(
  "video_admission",
  {
    ...tenantKeys("video_admission"),
    videoVisitId: ref("video_visit").notNull(),
    participantIdentity: text().notNull(),
    kind: text().notNull(),
    waitingSince: instant().notNull(),
    deviceCheckPassedAt: instant(),
    admittedAt: instant(),
    admittedBy: ref("staff"),
    deniedAt: instant(),
    deniedBy: ref("staff"),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.videoVisitId, () => videoVisit),
    byStaff(t, t.admittedBy),
    byStaff(t, t.deniedBy),
    oneOf(t.kind, ["patient", "proxy", "guest", "interpreter"]),
  ],
);

/** A recording, only when the visit's mode is `recorded` and every party consented. */
export const recording = snakeCase.table(
  "recording",
  {
    ...tenantKeys("recording"),
    videoVisitId: ref("video_visit").notNull(),
    egressId: text().notNull(),
    fileId: ref("file"),
    status: text().notNull(),
    length: duration(),
    retainUntil: instant().notNull(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.videoVisitId, () => videoVisit),
    tenantFk(t, t.fileId, () => file),
    oneOf(t.status, ["starting", "active", "complete", "failed", "deleted"]),
  ],
);

/** The consents a recording rests on, one row each. */
export const recordingConsent = snakeCase.table(
  "recording_consent",
  {
    ...tenantKeys("recording_consent"),
    recordingId: ref("recording").notNull(),
    consentId: ref("consent").notNull(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.recordingId, t.consentId),
    tenantFk(t, t.recordingId, () => recording),
    tenantFk(t, t.consentId, () => consent),
  ],
);
