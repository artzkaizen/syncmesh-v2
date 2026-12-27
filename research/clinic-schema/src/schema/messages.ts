import { sql } from "drizzle-orm";
import { check, integer, snakeCase, text, uniqueIndex } from "drizzle-orm/pg-core";
import { encryptedText } from "drizzle-tenancy/schema";
import { duration, instant } from "drizzle-tenancy/temporal";

import { file } from "./chart";
import { oneOf, patientRef, ref, stamps, tenantFk, tenantKeys, tenantRules } from "./columns";
import { directoryOrganization } from "./directory";
import { encounter } from "./encounters";
import { patient, relatedPerson } from "./patients";
import { byStaff } from "./practice";

/** A conversation with a patient or a partner, on one channel. */
export const thread = snakeCase.table(
  "thread",
  {
    ...tenantKeys("thread"),
    patientId: patientRef(),
    channel: text().notNull(),
    subject: encryptedText(),
    /** The other side, for KIM and fax. */
    partnerOrganizationId: ref("directory_organization"),
    status: text().notNull().default("open"),
    assignedStaffId: ref("staff"),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.partnerOrganizationId, () => directoryOrganization),
    byStaff(t, t.assignedStaffId),
    oneOf(t.channel, ["portal", "sms", "email", "kim", "fax"]),
    oneOf(t.status, ["open", "closed"]),
  ],
);

/** One message. It can't be marked sent before someone approved it. */
export const message = snakeCase.table(
  "message",
  {
    ...tenantKeys("message"),
    threadId: ref("thread").notNull(),
    senderKind: text().notNull(),
    senderStaffId: ref("staff"),
    body: encryptedText().notNull(),
    approvalState: text().notNull().default("draft"),
    approvedBy: ref("staff"),
    deliveryState: text().notNull().default("pending"),
    externalId: text(),
    sentAt: instant(),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.threadId, () => thread),
    byStaff(t, t.senderStaffId),
    byStaff(t, t.approvedBy),
    oneOf(t.senderKind, ["staff", "patient", "proxy", "system", "partner"]),
    oneOf(t.approvalState, ["draft", "approved"]),
    oneOf(t.deliveryState, ["pending", "sent", "uncertain", "failed"]),
    check(
      "message_sent_check",
      sql`${t.deliveryState} <> 'sent' OR ${t.senderKind} <> 'staff' OR (${t.approvalState} = 'approved' AND ${t.approvedBy} IS NOT NULL)`,
    ),
  ],
);

/** A file attached to a message. */
export const messageAttachment = snakeCase.table(
  "message_attachment",
  {
    ...tenantKeys("message_attachment"),
    messageId: ref("message").notNull(),
    fileId: ref("file").notNull(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.messageId, t.fileId),
    tenantFk(t, t.messageId, () => message),
    tenantFk(t, t.fileId, () => file),
  ],
);

/** A phone call or letter logged by staff. Open Dental: `commlog`. */
export const contactLog = snakeCase.table(
  "contact_log",
  {
    ...tenantKeys("contact_log"),
    patientId: patientRef().notNull(),
    relatedPersonId: ref("related_person"),
    channel: text().notNull(),
    direction: text().notNull(),
    at: instant().notNull(),
    length: duration(),
    summary: encryptedText().notNull(),
    staffId: ref("staff").notNull(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.relatedPersonId, () => relatedPerson),
    byStaff(t, t.staffId),
    oneOf(t.channel, ["phone", "letter", "in_person", "other"]),
    oneOf(t.direction, ["inbound", "outbound"]),
  ],
);

/** A work queue requests are routed to. */
export const queue = snakeCase.table(
  "queue",
  {
    ...tenantKeys("queue"),
    name: text().notNull(),
    respondWithin: duration().notNull(),
    escalateWithin: duration(),
  },
  (t) => [...tenantRules(t)],
);

/** A staff member who works a queue. */
export const queueMember = snakeCase.table(
  "queue_member",
  {
    ...tenantKeys("queue_member"),
    queueId: ref("queue").notNull(),
    staffId: ref("staff").notNull(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.queueId, t.staffId),
    tenantFk(t, t.queueId, () => queue),
    byStaff(t, t.staffId),
  ],
);

/** A patient's request: a repeat prescription, a sick note, a callback. The inbox's unit of work. */
export const request = snakeCase.table(
  "request",
  {
    ...tenantKeys("request"),
    patientId: patientRef().notNull(),
    type: text().notNull(),
    channel: text().notNull(),
    status: text().notNull().default("new"),
    /** JSON typed per `type` by code, encrypted. */
    payload: encryptedText().notNull(),
    assigneeStaffId: ref("staff"),
    queueId: ref("queue"),
    respondBy: instant(),
    escalateAt: instant(),
    /** The patient's `revision` when the request came in. */
    patientRevision: integer().notNull(),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    byStaff(t, t.assigneeStaffId),
    tenantFk(t, t.queueId, () => queue),
    oneOf(t.type, [
      "repeat_prescription",
      "sick_note",
      "appointment",
      "callback",
      "referral",
      "question",
      "results",
    ]),
    oneOf(t.channel, ["portal", "phone", "email", "sms", "in_person"]),
    oneOf(t.status, ["new", "in_progress", "waiting_doctor", "done", "rejected"]),
  ],
);

/** An internal note on a request. */
export const requestNote = snakeCase.table(
  "request_note",
  {
    ...tenantKeys("request_note"),
    requestId: ref("request").notNull(),
    authorStaffId: ref("staff").notNull(),
    body: encryptedText().notNull(),
    ...stamps(),
  },
  (t) => [...tenantRules(t), tenantFk(t, t.requestId, () => request), byStaff(t, t.authorStaffId)],
);

/** A staff member mentioned in a request note. */
export const requestNoteMention = snakeCase.table(
  "request_note_mention",
  {
    ...tenantKeys("request_note_mention"),
    requestNoteId: ref("request_note").notNull(),
    staffId: ref("staff").notNull(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.requestNoteId, t.staffId),
    tenantFk(t, t.requestNoteId, () => requestNote),
    byStaff(t, t.staffId),
  ],
);

/**
 * A staff work item (FHIR `Task`). `focus` names the row it is about. Open Dental keeps eight task tables
 * (`task`, `tasklist`, `taskhist`, `taskunread`, …).
 */
export const task = snakeCase.table(
  "task",
  {
    ...tenantKeys("task"),
    patientId: patientRef(),
    encounterId: ref("encounter"),
    kind: text().notNull(),
    title: text().notNull(),
    ownerStaffId: ref("staff"),
    dueAt: instant(),
    status: text().notNull().default("requested"),
    focusEntity: text(),
    focusId: ref("any"),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.encounterId, () => encounter),
    byStaff(t, t.ownerStaffId),
    oneOf(t.status, ["requested", "ready", "in_progress", "completed", "cancelled"]),
  ],
);

/** When a staff member last read a thread, request or task. */
export const itemRead = snakeCase.table(
  "item_read",
  {
    ...tenantKeys("item_read"),
    staffId: ref("staff").notNull(),
    entity: text().notNull(),
    entityId: ref("any").notNull(),
    readAt: instant().notNull(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.staffId, t.entity, t.entityId),
    byStaff(t, t.staffId),
    oneOf(t.entity, ["thread", "request", "task", "document"]),
  ],
);
