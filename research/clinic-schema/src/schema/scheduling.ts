import { sql } from "drizzle-orm";
import { boolean, integer, jsonb, smallint, snakeCase, text, uniqueIndex } from "drizzle-orm/pg-core";
import { encryptedText } from "drizzle-tenancy/schema";
import { duration, instant, plainDate, plainTime } from "drizzle-tenancy/temporal";

import { questionnaire } from "./chart";
import {
  coding,
  dateRange,
  instantRange,
  oneOf,
  oneOwner,
  patientRef,
  ref,
  stamps,
  tenantFk,
  tenantKeys,
  tenantRules,
} from "./columns";
import { encounterTemplate } from "./encounters";
import { patient, relatedPerson } from "./patients";
import { byStaff, resource, site } from "./practice";
import { codingFk } from "./terminology";

export const locationKind = ["in_person", "video", "phone"] as const;

/** Appointment statuses: FHIR `Appointment.status`, with underscores. */
export const appointmentStatus = [
  "proposed",
  "pending",
  "booked",
  "arrived",
  "checked_in",
  "fulfilled",
  "cancelled",
  "noshow",
  "entered_in_error",
  "waitlist",
] as const;

/**
 * Something a patient can book: an appointment type with its length, buffers, notice and horizon (cal.com's
 * event type). Open Dental: `appointmenttype`, which stores its procedure codes as a comma-separated string.
 */
export const service = snakeCase.table(
  "service",
  {
    ...tenantKeys("service"),
    name: text().notNull(),
    ...coding(),
    length: duration().notNull(),
    slotInterval: duration().notNull(),
    bufferBefore: duration().notNull().default(sql`'0'::interval`),
    bufferAfter: duration().notNull().default(sql`'0'::interval`),
    minimumNotice: duration().notNull(),
    bookingHorizon: duration().notNull(),
    locationKind: text().notNull(),
    requiresConfirmation: boolean().notNull().default(false),
    patientBookable: boolean().notNull().default(false),
    preVisitQuestionnaireId: ref("questionnaire").references(() => questionnaire.id),
    encounterTemplateId: ref("encounter_template"),
    /** Booking limits per day, week or month. Code validates the shape. */
    limits: jsonb().notNull().default({}),
    active: boolean().notNull().default(true),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    codingFk(t),
    oneOf(t.locationKind, [...locationKind, "hybrid"]),
    tenantFk(t, t.encounterTemplateId, () => encounterTemplate),
  ],
);

/** Who can host a service: fixed hosts for a collective booking, weighted ones for round robin. */
export const serviceHost = snakeCase.table(
  "service_host",
  {
    ...tenantKeys("service_host"),
    serviceId: ref("service").notNull(),
    staffId: ref("staff").notNull(),
    isFixed: boolean().notNull().default(false),
    priority: integer().notNull().default(0),
    weight: integer().notNull().default(100),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.serviceId, () => service),
    byStaff(t, t.staffId),
    uniqueIndex().on(t.orgId, t.serviceId, t.staffId),
  ],
);

/** A resource a service needs, e.g. one exam room. */
export const serviceResource = snakeCase.table(
  "service_resource",
  {
    ...tenantKeys("service_resource"),
    serviceId: ref("service").notNull(),
    resourceKind: text().notNull(),
    count: smallint().notNull().default(1),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.serviceId, () => service),
    oneOf(t.resourceKind, ["room", "chair", "device"]),
  ],
);

/** The working hours of a staff member, a resource or a site. */
export const schedule = snakeCase.table(
  "schedule",
  {
    ...tenantKeys("schedule"),
    staffId: ref("staff"),
    resourceId: ref("resource"),
    siteId: ref("site"),
    timeZone: text().notNull(),
    isDefault: boolean().notNull().default(true),
  },
  (t) => [
    ...tenantRules(t),
    byStaff(t, t.staffId),
    tenantFk(t, t.resourceId, () => resource),
    tenantFk(t, t.siteId, () => site),
    oneOwner(t.staffId, t.resourceId, t.siteId),
  ],
);

/** A weekly opening, in the schedule's time zone. */
export const availabilityRule = snakeCase.table(
  "availability_rule",
  {
    ...tenantKeys("availability_rule"),
    scheduleId: ref("schedule").notNull(),
    /** ISO weekday: 1 is Monday, 7 is Sunday. */
    weekday: smallint().notNull(),
    startTime: plainTime().notNull(),
    endTime: plainTime().notNull(),
    siteId: ref("site"),
    valid: dateRange(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.scheduleId, () => schedule),
    tenantFk(t, t.siteId, () => site),
  ],
);

/** A change to one date: closed, or open at other hours. */
export const dateOverride = snakeCase.table(
  "date_override",
  {
    ...tenantKeys("date_override"),
    scheduleId: ref("schedule").notNull(),
    date: plainDate().notNull(),
    available: boolean().notNull(),
    startTime: plainTime(),
    endTime: plainTime(),
  },
  (t) => [...tenantRules(t), tenantFk(t, t.scheduleId, () => schedule)],
);

/** Time away, with an optional substitute who takes the bookings. */
export const timeOff = snakeCase.table(
  "time_off",
  {
    ...tenantKeys("time_off"),
    staffId: ref("staff").notNull(),
    period: instantRange().notNull(),
    reason: text(),
    substituteStaffId: ref("staff"),
  },
  (t) => [...tenantRules(t), byStaff(t, t.staffId), byStaff(t, t.substituteStaffId)],
);

/**
 * A booked time for one patient. The time is a `tstzrange`; Open Dental stores a start and a string such as
 * `"X//X"` in 5-minute steps, and only the app stops double booking. Here `appointment_participant` refuses it.
 */
export const appointment = snakeCase.table(
  "appointment",
  {
    ...tenantKeys("appointment"),
    serviceId: ref("service").notNull(),
    patientId: patientRef().notNull(),
    siteId: ref("site"),
    period: instantRange().notNull(),
    status: text().notNull(),
    locationKind: text().notNull(),
    reason: encryptedText(),
    bookedByKind: text().notNull(),
    bookedBy: ref("staff"),
    idempotencyKey: text().notNull(),
    rescheduledFromId: ref("appointment"),
    /** Asked to arrive this much earlier than the start. */
    arriveEarly: duration(),
    cancelledAt: instant(),
    cancelReason: encryptedText(),
    cancelledBy: ref("staff"),
    /** The `.ics` `SEQUENCE`: bumps on every change a patient is told about. */
    notificationEpoch: integer().notNull().default(0),
    pvsExternalId: text(),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.idempotencyKey),
    tenantFk(t, t.serviceId, () => service),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.siteId, () => site),
    tenantFk(t, t.rescheduledFromId, () => t),
    byStaff(t, t.bookedBy),
    byStaff(t, t.cancelledBy),
    oneOf(t.status, appointmentStatus),
    oneOf(t.locationKind, locationKind),
    oneOf(t.bookedByKind, ["staff", "patient", "system"]),
  ],
);

/**
 * Everyone and everything an appointment occupies. The custom migration adds
 * `EXCLUDE USING gist (participant WITH =, period WITH &&) WHERE (blocks)`, so no person or room is double-booked
 * at any site, and a trigger keeps `period` and `blocks` in step with the appointment.
 */
export const appointmentParticipant = snakeCase.table(
  "appointment_participant",
  {
    ...tenantKeys("appointment_participant"),
    appointmentId: ref("appointment").notNull(),
    staffId: ref("staff"),
    resourceId: ref("resource"),
    patientId: patientRef(),
    relatedPersonId: ref("related_person"),
    required: boolean().notNull().default(true),
    status: text().notNull().default("accepted"),
    period: instantRange().notNull(),
    blocks: boolean().notNull().default(true),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.appointmentId, () => appointment),
    byStaff(t, t.staffId),
    tenantFk(t, t.resourceId, () => resource),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.relatedPersonId, () => relatedPerson),
    oneOwner(t.staffId, t.resourceId, t.patientId, t.relatedPersonId),
    oneOf(t.status, ["accepted", "declined", "tentative", "needs_action"]),
  ],
);

/** A slot held while someone books it; blocks through a participant row until it expires. */
export const slotHold = snakeCase.table(
  "slot_hold",
  {
    ...tenantKeys("slot_hold"),
    serviceId: ref("service").notNull(),
    staffId: ref("staff").notNull(),
    period: instantRange().notNull(),
    /** The booking session or patient the hold is for. */
    heldFor: text().notNull(),
    expiresAt: instant().notNull(),
  },
  (t) => [...tenantRules(t), tenantFk(t, t.serviceId, () => service), byStaff(t, t.staffId)],
);

/** A booking's durable intent, so a lost reply from the PVS can be recovered. */
export const bookingOperation = snakeCase.table(
  "booking_operation",
  {
    ...tenantKeys("booking_operation"),
    idempotencyKey: text().notNull(),
    intent: jsonb().notNull(),
    state: text().notNull(),
    appointmentId: ref("appointment"),
    externalReference: text(),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.idempotencyKey),
    tenantFk(t, t.appointmentId, () => appointment),
    oneOf(t.state, ["prepared", "external_pending", "confirmed", "rejected", "cancelled"]),
  ],
);

/** A patient's request to move an appointment. */
export const rescheduleRequest = snakeCase.table(
  "reschedule_request",
  {
    ...tenantKeys("reschedule_request"),
    appointmentId: ref("appointment").notNull(),
    requestedByKind: text().notNull(),
    preferred: jsonb().notNull(),
    state: text().notNull().default("open"),
    decidedBy: ref("staff"),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.appointmentId, () => appointment),
    byStaff(t, t.decidedBy),
    oneOf(t.requestedByKind, ["patient", "proxy", "staff"]),
    oneOf(t.state, ["open", "accepted", "declined", "withdrawn"]),
  ],
);

/** A patient waiting for an earlier or any slot. Open Dental: the ASAP list. */
export const waitlistEntry = snakeCase.table(
  "waitlist_entry",
  {
    ...tenantKeys("waitlist_entry"),
    patientId: patientRef().notNull(),
    serviceId: ref("service").notNull(),
    preferred: jsonb().notNull(),
    priority: integer().notNull().default(0),
    state: text().notNull().default("waiting"),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.serviceId, () => service),
    oneOf(t.state, ["waiting", "offered", "booked", "withdrawn"]),
  ],
);

/** A staff member's external calendar: read for busy time, written with busy blocks only. */
export const calendarConnection = snakeCase.table(
  "calendar_connection",
  {
    ...tenantKeys("calendar_connection"),
    staffId: ref("staff").notNull(),
    provider: text().notNull(),
    accessToken: encryptedText().notNull(),
    refreshToken: encryptedText(),
    readBusy: boolean().notNull().default(true),
    writeEvents: boolean().notNull().default(false),
    writeDetail: text().notNull().default("busy_only"),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    byStaff(t, t.staffId),
    oneOf(t.provider, ["google", "microsoft"]),
    oneOf(t.writeDetail, ["none", "busy_only"]),
  ],
);

/** Busy time mirrored from an external calendar, for slot computation. */
export const externalBusy = snakeCase.table(
  "external_busy",
  {
    ...tenantKeys("external_busy"),
    connectionId: ref("calendar_connection").notNull(),
    staffId: ref("staff").notNull(),
    period: instantRange().notNull(),
    sourceEventId: text().notNull(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.connectionId, () => calendarConnection),
    byStaff(t, t.staffId),
    uniqueIndex().on(t.orgId, t.connectionId, t.sourceEventId),
  ],
);
