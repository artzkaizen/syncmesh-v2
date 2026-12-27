import { sql } from "drizzle-orm";
import { boolean, char, check, integer, pgPolicy, snakeCase, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { createSetting, encryptedText } from "drizzle-tenancy/schema";
import { instant, plainDate, plainTime } from "drizzle-tenancy/temporal";

import { user } from "./auth.generated";
import { document } from "./chart";
import {
  type Id,
  coding,
  id,
  identifier,
  instantRange,
  oneOf,
  oneOwner,
  patientRef,
  personName,
  recorded,
  ref,
  stamps,
  tenantFk,
  tenantKeys,
  tenantRules,
} from "./columns";
import { directoryOrganization, directoryPractitioner } from "./directory";
import { byStaff, site } from "./practice";
import { codingFk } from "./terminology";

/** The portal identity a patient transaction acts as; `patient_identity` shows only that row. */
export const patientIdentitySetting = createSetting<Id<"patient_identity">>("app.patient_identity_id");

/**
 * Administrative gender as the German health card records it (M, W, D, X), mapped to FHIR's
 * `AdministrativeGender` plus the `divers` extension.
 */
export const gender = ["female", "male", "diverse", "indeterminate", "unknown"] as const;

/**
 * The languages a patient can be recorded as speaking, as BCP 47 tags: the languages most spoken in Germany and the
 * US. A closed list, so screens can offer a picker and interpreter booking can match on it.
 */
export const language = [
  "de", "en", "tr", "ar", "ru", "uk", "pl", "ro", "it", "es", "fr", "pt", "el", "hr", "sr", "bs", "fa", "ku", "vi", "zh",
] as const;

/** How the patient wants to hear from the practice. `none` means no automatic notices at all. */
export const noticeChannel = ["sms", "email", "portal", "phone", "none"] as const;

/**
 * One patient of one practice: who they are and how to reach them. One row holds the person, because a patient
 * has one legal name, one mobile number and one KVNR at a time; addresses are rows of {@link address}. When any of
 * them changes, `record_version` keeps the old value, so a former surname can still be found.
 *
 * Only what a patient has several of is a table of its own: {@link address}, {@link coverage},
 * {@link relatedPerson}, {@link patientFlag} and {@link patientIdentifier}. Open Dental's `patient` has 84 columns, including cached
 * balances, Canadian claim codes and hospital fields; this row has the person and nothing else.
 *
 * Every column that identifies the person is encrypted under the practice keyring. Next to each one that staff
 * search by sits a keyed hash (`name_search`, `kvnr_hash`, `mobile_hash`, …), so the database can find a patient
 * without ever seeing the value.
 */
export const patient = snakeCase.table(
  "patient",
  {
    ...tenantKeys("patient"),
    /** The practice's own patient number. */
    mrn: text().notNull(),

    // The legal name, as it stands on the health card or identity document.
    ...personName(encryptedText),
    /** Surname at birth (Geburtsname), when it differs from `lastName`. */
    birthName: encryptedText(),
    /** What the patient wants to be called, e.g. `Hans` for Johann. Shown beside the legal name, never instead of it. */
    preferredName: encryptedText(),
    /** Keyed hashes of the normalized tokens of the current and former names, for search. */
    nameSearch: text().array().notNull(),

    /** Date of birth, as a `Temporal.PlainDate`: a calendar date with no time or zone. */
    dob: plainDate().notNull(),
    /** As the health card and insurer record it; billing and lab reference ranges depend on it. */
    gender: text().notNull(),
    language: text().notNull().default("de"),
    interpreterNeeded: boolean().notNull().default(false),
    deceasedAt: instant(),

    // How to reach the patient. The hash beside each value finds the patient from an incoming call or e-mail.
    phone: encryptedText(),
    phoneHash: text(),
    mobile: encryptedText(),
    mobileHash: text(),
    mobileVerifiedAt: instant(),
    /** A STOP reply or a withdrawn consent to SMS. */
    smsOptedOutAt: instant(),
    email: encryptedText(),
    emailHash: text(),
    emailVerifiedAt: instant(),
    emailOptedOutAt: instant(),
    noticeChannel: text().notNull().default("sms"),
    /** No automatic notices between these local times. */
    quietFrom: plainTime(),
    quietUntil: plainTime(),

    /** Krankenversichertennummer: the lifelong insurance number of a GKV-insured person. Private patients have none. */
    kvnr: encryptedText(),
    kvnrHash: text(),
    /** The patient's family doctor (Hausarzt), for referrals and letters. */
    primaryCarePractitionerId: ref("directory_practitioner"),

    /** When staff last checked the person against the health card or an identity document. */
    identityVerifiedAt: instant(),
    /** Set when this record turned out to be a duplicate; everything was moved to the patient it points at. */
    mergedIntoId: ref("patient"),
    /** Bumps on every identity change, so a booking made against an older identity can be detected. */
    revision: integer().notNull().default(1),
    createdBy: ref("staff").notNull(),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.mrn),
    uniqueIndex().on(t.orgId, t.kvnrHash),
    oneOf(t.gender, gender),
    oneOf(t.language, language),
    oneOf(t.noticeChannel, noticeChannel),
    tenantFk(t, t.mergedIntoId, () => t),
    check("patient_merged_into_other_check", sql`${t.mergedIntoId} IS DISTINCT FROM ${t.id}`),
    tenantFk(t, t.primaryCarePractitionerId, () => directoryPractitioner),
    byStaff(t, t.createdBy),
  ],
);

/**
 * A number another system gave the patient: the id in the PVS, a lab's patient id, the MRN of a practice that was
 * taken over, a US SSN. One row per system, so a new partner never needs a new column.
 */
export const patientIdentifier = snakeCase.table(
  "patient_identifier",
  {
    ...tenantKeys("patient_identifier"),
    patientId: patientRef().notNull(),
    ...identifier(encryptedText),
    /** Keyed hash of the value, for lookup and uniqueness without decrypting. */
    valueHash: text().notNull(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    uniqueIndex().on(t.orgId, t.system, t.valueHash),
  ],
);

/**
 * A warning shown every time the chart opens and when the patient is admitted to a video visit: a safety risk,
 * a clinical alert, an administrative note (FHIR `Flag`). Open Dental: `popup`, `MedUrgNote`, `Premed`.
 */
export const patientFlag = snakeCase.table(
  "patient_flag",
  {
    ...tenantKeys("patient_flag"),
    patientId: patientRef().notNull(),
    category: text().notNull(),
    ...coding(),
    text: encryptedText(),
    period: instantRange(),
    status: text().notNull().default("active"),
    ...recorded(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    byStaff(t, t.recordedBy),
    codingFk(t),
    oneOf(t.category, ["clinical", "safety", "administrative"]),
    oneOf(t.status, ["active", "inactive", "entered_in_error"]),
  ],
);

/**
 * A guardian, an emergency contact, a carer (FHIR `RelatedPerson`). May receive the patient's invoices.
 * Open Dental keeps these as other patients: `Guarantor`, `ResponsParty`, `SuperFamily`.
 */
export const relatedPerson = snakeCase.table(
  "related_person",
  {
    ...tenantKeys("related_person"),
    patientId: patientRef().notNull(),
    relationship: text().notNull(),
    ...personName(encryptedText),
    phone: encryptedText(),
    mobile: encryptedText(),
    email: encryptedText(),
    emergencyContact: boolean().notNull().default(false),
    period: instantRange(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    oneOf(t.relationship, ["parent", "guardian", "spouse", "child", "sibling", "carer", "other"]),
  ],
);

/** What an address is for. `old` keeps a former address for post that still arrives there. */
export const addressUse = ["home", "work", "billing", "temp", "old"] as const;

/**
 * A postal address, with its owner: a patient, a related person, a site of the practice or an organization in
 * the address book. One table for every address, so a patient can have a home and a billing address, and a new
 * kind of owner needs a column here, not a copy of these columns. Street and house number are separate, as
 * German forms and the health card need; a PO box goes in `postOfficeBox` with `street` empty.
 */
export const address = snakeCase.table(
  "address",
  {
    ...tenantKeys("address"),
    patientId: patientRef(),
    relatedPersonId: ref("related_person"),
    siteId: ref("site"),
    directoryOrganizationId: ref("directory_organization"),
    use: text().notNull().default("home"),
    street: encryptedText(),
    houseNumber: encryptedText(),
    /** c/o, floor, building. */
    addressLine: encryptedText(),
    postOfficeBox: encryptedText(),
    postalCode: encryptedText(),
    city: encryptedText(),
    /** US state; empty in Germany. */
    state: text(),
    /** ISO 3166-1 alpha-2, e.g. `DE`. */
    country: char({ length: 2 }).notNull().default("DE"),
    period: instantRange(),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.relatedPersonId, () => relatedPerson),
    tenantFk(t, t.siteId, () => site),
    tenantFk(t, t.directoryOrganizationId, () => directoryOrganization),
    oneOwner(t.patientId, t.relatedPersonId, t.siteId, t.directoryOrganizationId),
    oneOf(t.use, addressUse),
  ],
);

/**
 * Who pays: statutory (GKV), private (PKV), self-pay, or a US payer (FHIR `Coverage`). `recipient` decides who
 * receives a private invoice, so a child's GOÄ invoice goes to a parent.
 */
export const coverage = snakeCase.table(
  "coverage",
  {
    ...tenantKeys("coverage"),
    patientId: patientRef().notNull(),
    kind: text().notNull(),
    /** The payer's identifier system, e.g. IK (`http://fhir.de/sid/arge-ik/iknr`). */
    payerSystem: text(),
    payerValue: text(),
    payerName: text(),
    /** The insurer's own number for this person; a PKV member number, or a US member id. */
    memberNumber: encryptedText(),
    valid: instantRange(),
    /** When the health card was last read; GKV requires one read per quarter. */
    cardReadAt: instant(),
    recipientKind: text().notNull().default("patient"),
    recipientRelatedPersonId: ref("related_person"),
    priority: integer().notNull().default(1),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.recipientRelatedPersonId, () => relatedPerson),
    oneOf(t.kind, ["gkv", "pkv", "self_pay", "bg", "us_payer"]),
    oneOf(t.recipientKind, ["patient", "related_person"]),
  ],
);

/**
 * A person who signs in to the patient portal. Global, not a tenant table: one identity can link to patients at
 * several practices. Row security shows a transaction only the identity in {@link patientIdentitySetting}.
 */
export const patientIdentity = snakeCase.table(
  "patient_identity",
  {
    id: id("patient_identity"),
    userId: uuid()
      .$type<Id<"user">>()
      .notNull()
      .unique()
      .references(() => user.id),
    verifiedAt: instant(),
    method: text(),
    ...stamps(),
  },
  (t) => [
    pgPolicy("own_identity", {
      for: "all",
      using: sql`${t.id} = ${patientIdentitySetting.current(t.id)}`,
      withCheck: sql`${t.id} = ${patientIdentitySetting.current(t.id)}`,
    }),
    oneOf(t.method, ["video_ident", "eid", "in_person", "insurer"]),
  ],
);

/** Joins a portal identity to one practice's patient. */
export const patientLink = snakeCase.table(
  "patient_link",
  {
    ...tenantKeys("patient_link"),
    patientId: patientRef().notNull(),
    patientIdentityId: ref("patient_identity")
      .notNull()
      .references(() => patientIdentity.id),
    linkedVia: text().notNull(),
    active: boolean().notNull().default(true),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    uniqueIndex().on(t.orgId, t.patientId, t.patientIdentityId),
    oneOf(t.linkedVia, ["invitation", "matching", "staff", "sso"]),
  ],
);

/** Permission scopes a proxy can hold. */
export const proxyScope = ["appointments", "messages", "documents", "results", "prescriptions", "billing"] as const;

/** Lets someone act in the portal for a patient, e.g. a parent for a child. */
export const proxyGrant = snakeCase.table(
  "proxy_grant",
  {
    ...tenantKeys("proxy_grant"),
    patientId: patientRef().notNull(),
    proxyIdentityId: ref("patient_identity")
      .notNull()
      .references(() => patientIdentity.id),
    scope: text().array().notNull(),
    valid: instantRange().notNull(),
    evidenceDocumentId: ref("document"),
    grantedBy: ref("staff").notNull(),
    revokedAt: instant(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.evidenceDocumentId, () => document),
    byStaff(t, t.grantedBy),
  ],
);
