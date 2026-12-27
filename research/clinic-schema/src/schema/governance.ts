import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  bytea,
  integer,
  jsonb,
  primaryKey,
  snakeCase,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { orgColumn, orgIsolation, retention } from "drizzle-tenancy/schema";
import { instant, plainDate } from "drizzle-tenancy/temporal";

import { breakGlassAccess } from "./access";
import { document } from "./chart";
import { type Id, id, oneOf, patientRef, ref, stamps, tenantFk, tenantKeys, tenantRules } from "./columns";
import { patient } from "./patients";
import { byStaff } from "./practice";

/** A unit of work for the worker: send an SMS, push to the PVS. Claimed and settled only by the jobs role. */
export const jobOutbox = snakeCase.table(
  "job_outbox",
  {
    ...tenantKeys("job"),
    kind: text().notNull(),
    /** Idempotency key. */
    key: text().notNull(),
    payload: jsonb().notNull(),
    state: text().notNull().default("pending"),
    attempts: integer().notNull().default(0),
    leaseToken: uuid(),
    leaseUntil: instant(),
    nextAt: instant().notNull().default(sql`now()`),
    actorStaffId: ref("staff"),
    /** Redacted. */
    lastError: text(),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.key),
    byStaff(t, t.actorStaffId),
    oneOf(t.state, ["pending", "running", "retry", "uncertain", "completed", "failed"]),
  ],
);

/** The exact bytes exchanged with a partner, as evidence. */
export const integrationArtefact = snakeCase.table(
  "integration_artefact",
  {
    ...tenantKeys("integration_artefact"),
    jobId: ref("job"),
    direction: text().notNull(),
    bytes: bytea().notNull(),
    sha256: text().notNull(),
    contentType: text().notNull(),
    at: instant().notNull().default(sql`now()`),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.jobId, () => jobOutbox),
    oneOf(t.direction, ["inbound", "outbound"]),
  ],
);

/** A webhook or inbound message, recorded once so a retry is applied once. */
export const inboundEvent = snakeCase.table(
  "inbound_event",
  {
    ...tenantKeys("inbound_event"),
    system: text().notNull(),
    externalId: text().notNull(),
    receivedAt: instant().notNull().default(sql`now()`),
    payloadSha256: text().notNull(),
    processedAt: instant(),
  },
  (t) => [...tenantRules(t), uniqueIndex().on(t.system, t.externalId)],
);

/** A connected system. Secrets are held elsewhere and referenced by name, never stored here. */
export const integration = snakeCase.table(
  "integration",
  {
    ...tenantKeys("integration"),
    system: text().notNull(),
    state: text().notNull().default("connected"),
    config: jsonb().notNull().default({}),
    health: jsonb().notNull().default({}),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    oneOf(t.system, ["pvs", "kim", "sms", "email", "calendar", "livekit", "lab", "psp"]),
    oneOf(t.state, ["connected", "attention", "paused"]),
  ],
);

/** The per-org counter behind `change_event.seq`, so the sequence has no gaps. */
export const changeCounter = snakeCase.table(
  "change_counter",
  {
    orgId: orgColumn().$type<Id<"org">>().primaryKey(),
    seq: bigint({ mode: "bigint" }).notNull().default(0n),
  },
  (t) => [orgIsolation(t.orgId)],
);

/** The change feed live clients follow. Kept for a day. */
export const changeEvent = snakeCase.table(
  "change_event",
  {
    orgId: orgColumn().$type<Id<"org">>(),
    seq: bigint({ mode: "bigint" }).notNull(),
    entity: text().notNull(),
    entityId: ref("any").notNull(),
    patientId: patientRef(),
    version: integer().notNull(),
    op: text().notNull(),
    at: retention(instant(), { period: { days: 1 }, action: "delete" })
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    orgIsolation(t.orgId),
    primaryKey({ columns: [t.orgId, t.seq] }),
    oneOf(t.op, ["insert", "update", "delete"]),
  ],
);

/**
 * Who did what to which record, including every read of patient data and every refusal. Insert-only by grant and
 * by trigger. Each row hashes the previous one, so an edit made even by a superuser breaks the chain.
 */
export const auditEvent = snakeCase.table(
  "audit_event",
  {
    ...tenantKeys("audit_event"),
    /** Position in this org's chain. */
    seq: bigint({ mode: "bigint" }).notNull(),
    at: instant().notNull().default(sql`now()`),
    actorUserId: uuid().$type<Id<"user">>(),
    actorStaffId: ref("staff"),
    actorPatientIdentityId: ref("patient_identity"),
    onBehalfOf: ref("patient_identity"),
    action: text().notNull(),
    patientId: ref("patient"),
    entity: text(),
    entityId: ref("any"),
    outcome: text().notNull(),
    requestId: text(),
    ip: text(),
    userAgent: text(),
    breakGlassId: ref("break_glass_access"),
    /** Masked. */
    detail: jsonb().notNull().default({}),
    previousHash: bytea(),
    hash: bytea().notNull(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.seq),
    tenantFk(t, t.breakGlassId, () => breakGlassAccess),
    oneOf(t.outcome, ["ok", "refused", "failed"]),
  ],
);

/** The head of an org's audit chain, copied daily to object-locked (WORM) storage. */
export const auditChainAnchor = snakeCase.table(
  "audit_chain_anchor",
  {
    ...tenantKeys("audit_chain_anchor"),
    upToSeq: bigint({ mode: "bigint" }).notNull(),
    hash: bytea().notNull(),
    anchoredAt: instant().notNull().default(sql`now()`),
    /** Where the copy lives, e.g. an S3 object with a retention lock. */
    location: text().notNull(),
  },
  (t) => [...tenantRules(t), uniqueIndex().on(t.orgId, t.upToSeq)],
);

/**
 * Every version of every record, written by a trigger. Encrypted columns stay ciphertext. Replaces Open Dental's
 * hand-maintained copy tables such as `histappointment`.
 */
export const recordVersion = snakeCase.table(
  "record_version",
  {
    ...tenantKeys("record_version"),
    entity: text().notNull(),
    entityId: ref("any").notNull(),
    version: integer().notNull(),
    row: jsonb().notNull(),
    op: text().notNull(),
    at: retention(instant(), { period: { years: 10 }, action: "delete" })
      .notNull()
      .default(sql`now()`),
    actorUserId: uuid().$type<Id<"user">>(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.entity, t.entityId, t.version),
    oneOf(t.op, ["insert", "update", "delete"]),
  ],
);

/** The masked difference between two versions, for an audit screen. */
export const recordChange = snakeCase.table(
  "record_change",
  {
    ...tenantKeys("record_change"),
    recordVersionId: ref("record_version").notNull(),
    fields: jsonb().notNull(),
    auditEventId: ref("audit_event"),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.recordVersionId, () => recordVersion),
    tenantFk(t, t.auditEventId, () => auditEvent),
  ],
);

/**
 * An allowed status change and the roles that may make it. Generated from the TypeScript transition tables; a
 * trigger refuses any other change. Global: the same rules for every practice.
 */
export const statusRule = snakeCase.table(
  "status_rule",
  {
    id: id("status_rule"),
    entity: text().notNull(),
    fromStatus: text().notNull(),
    toStatus: text().notNull(),
    roles: text().array().notNull(),
  },
  (t) => [uniqueIndex().on(t.entity, t.fromStatus, t.toStatus)],
);

/** A status change that happened, with who and why. */
export const statusTransition = snakeCase.table(
  "status_transition",
  {
    ...tenantKeys("status_transition"),
    entity: text().notNull(),
    entityId: ref("any").notNull(),
    fromStatus: text().notNull(),
    toStatus: text().notNull(),
    actorStaffId: ref("staff"),
    reason: text(),
    at: instant().notNull().default(sql`now()`),
  },
  (t) => [...tenantRules(t), byStaff(t, t.actorStaffId)],
);

/**
 * A patient's request under GDPR Art. 15–21: access, rectification, erasure, restriction, portability, objection.
 * A trigger refuses an erasure `retainUntil` earlier than ten years after the latest clinical record (§630f BGB).
 * Rectification adds a corrected record with `amendsId`; it never edits a signed one.
 */
export const dataSubjectRequest = snakeCase.table(
  "data_subject_request",
  {
    ...tenantKeys("data_subject_request"),
    patientId: patientRef().notNull(),
    kind: text().notNull(),
    receivedAt: instant().notNull().default(sql`now()`),
    /** One month from receipt (Art. 12(3)), extendable by two. */
    respondBy: plainDate().notNull(),
    state: text().notNull().default("received"),
    detail: text(),
    retainUntil: plainDate(),
    legalHold: boolean().notNull().default(false),
    handledBy: ref("staff"),
    responseDocumentId: ref("document"),
    completedAt: instant(),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    byStaff(t, t.handledBy),
    tenantFk(t, t.responseDocumentId, () => document),
    oneOf(t.kind, ["access", "rectification", "erasure", "restriction", "portability", "objection"]),
    oneOf(t.state, [
      "received",
      "identity_check",
      "in_progress",
      "retention_deferred",
      "partially_completed",
      "completed",
      "refused",
    ]),
  ],
);
