import { sql } from "drizzle-orm";
import { bigint, char, check, numeric, smallint, snakeCase, text, uniqueIndex } from "drizzle-orm/pg-core";
import { instant, plainDate } from "drizzle-tenancy/temporal";

import { document, file } from "./chart";
import {
  type MinorUnits,
  coding,
  dateRange,
  money,
  oneOf,
  patientRef,
  ref,
  stamps,
  tenantFk,
  tenantKeys,
  tenantRules,
} from "./columns";
import { encounter } from "./encounters";
import { integrationArtefact } from "./governance";
import { coverage, patient, relatedPerson } from "./patients";
import { byStaff } from "./practice";
import { codingFk } from "./terminology";

/**
 * A billable service done for a patient (FHIR `ChargeItem`), coded in EBM, GOÄ, CPT or HCPCS. No price for GKV:
 * the PVS prices it.
 */
export const chargeItem = snakeCase.table(
  "charge_item",
  {
    ...tenantKeys("charge_item"),
    patientId: patientRef().notNull(),
    encounterId: ref("encounter"),
    ...coding(),
    quantity: numeric().notNull().default("1"),
    /** GOÄ multiplier (Steigerungsfaktor), e.g. `2.3`. */
    factor: numeric(),
    performedAt: instant().notNull(),
    status: text().notNull().default("proposed"),
    reviewedBy: ref("staff"),
    suggestionId: ref("suggestion"),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.encounterId, () => encounter),
    byStaff(t, t.reviewedBy),
    codingFk(t),
    oneOf(t.status, ["proposed", "reviewed", "handed_over", "billed", "void"]),
  ],
);

/** A batch of charges handed to the PVS (DE) or a clearinghouse (US). */
export const billingHandover = snakeCase.table(
  "billing_handover",
  {
    ...tenantKeys("billing_handover"),
    period: dateRange().notNull(),
    target: text().notNull(),
    state: text().notNull().default("prepared"),
    artefactId: ref("integration_artefact"),
    receipt: text(),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.artefactId, () => integrationArtefact),
    oneOf(t.target, ["pvs", "clearinghouse"]),
    oneOf(t.state, ["prepared", "sent", "accepted", "rejected"]),
  ],
);

/** One charge in a handover. */
export const billingHandoverItem = snakeCase.table(
  "billing_handover_item",
  {
    ...tenantKeys("billing_handover_item"),
    handoverId: ref("billing_handover").notNull(),
    chargeItemId: ref("charge_item").notNull(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.handoverId, t.chargeItemId),
    tenantFk(t, t.handoverId, () => billingHandover),
    tenantFk(t, t.chargeItemId, () => chargeItem),
  ],
);

/** Prices for self-pay and private services (IGeL, GOÄ). Open Dental: `feesched`. */
export const priceList = snakeCase.table(
  "price_list",
  {
    ...tenantKeys("price_list"),
    name: text().notNull(),
    valid: dateRange().notNull(),
    ...stamps(),
  },
  (t) => [...tenantRules(t)],
);

/** One price in a price list. Open Dental: `fee`. */
export const priceListEntry = snakeCase.table(
  "price_list_entry",
  {
    ...tenantKeys("price_list_entry"),
    priceListId: ref("price_list").notNull(),
    ...coding(),
    ...money(),
    defaultFactor: numeric(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.priceListId, () => priceList),
    codingFk(t),
    uniqueIndex().on(t.orgId, t.priceListId, t.codeSystem, t.code),
  ],
);

/**
 * A private or self-pay invoice. It has no total column: the total is the sum of its lines, and what is owed is
 * that minus its allocations. Open Dental caches balances on the patient row and recomputes them in a batch job.
 */
export const invoice = snakeCase.table(
  "invoice",
  {
    ...tenantKeys("invoice"),
    patientId: patientRef().notNull(),
    coverageId: ref("coverage"),
    /** The practice's invoice number. */
    number: text().notNull(),
    kind: text().notNull(),
    recipientKind: text().notNull().default("patient"),
    recipientRelatedPersonId: ref("related_person"),
    issuedOn: plainDate(),
    dueOn: plainDate(),
    currency: char({ length: 3 }).notNull().default("EUR"),
    status: text().notNull().default("draft"),
    fileId: ref("file"),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.number),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.coverageId, () => coverage),
    tenantFk(t, t.recipientRelatedPersonId, () => relatedPerson),
    tenantFk(t, t.fileId, () => file),
    oneOf(t.kind, ["private", "self_pay"]),
    oneOf(t.recipientKind, ["patient", "related_person"]),
    oneOf(t.status, ["draft", "issued", "cancelled"]),
  ],
);

/** One line of an invoice, frozen when the invoice is issued. */
export const invoiceLine = snakeCase.table(
  "invoice_line",
  {
    ...tenantKeys("invoice_line"),
    invoiceId: ref("invoice").notNull(),
    chargeItemId: ref("charge_item"),
    ...coding(),
    description: text().notNull(),
    performedOn: plainDate().notNull(),
    quantity: numeric().notNull().default("1"),
    factor: numeric(),
    unitAmount: bigint({ mode: "number" }).$type<MinorUnits>().notNull(),
    /** The line total. */
    ...money(),
    /** VAT rate in percent; `NULL` when the service is exempt (§4 Nr. 14 UStG). */
    vatRate: numeric(),
    position: smallint().notNull(),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.invoiceId, t.position),
    tenantFk(t, t.invoiceId, () => invoice),
    tenantFk(t, t.chargeItemId, () => chargeItem),
    codingFk(t),
  ],
);

/**
 * Money received or refunded. Never edited: a refund or correction is a new row with `reversesId` set and a
 * negative amount.
 */
export const payment = snakeCase.table(
  "payment",
  {
    ...tenantKeys("payment"),
    patientId: patientRef(),
    payerKind: text().notNull(),
    method: text().notNull(),
    receivedAt: instant().notNull(),
    ...money(),
    externalReference: text(),
    reversesId: ref("payment"),
    recordedBy: ref("staff").notNull(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.patientId, () => patient),
    tenantFk(t, t.reversesId, () => t),
    byStaff(t, t.recordedBy),
    oneOf(t.payerKind, ["patient", "related_person", "insurer", "other"]),
    oneOf(t.method, ["cash", "card", "transfer", "direct_debit", "psp"]),
  ],
);

/** How much of a payment settles which invoice. Open Dental: `paysplit`. */
export const paymentAllocation = snakeCase.table(
  "payment_allocation",
  {
    ...tenantKeys("payment_allocation"),
    paymentId: ref("payment").notNull(),
    invoiceId: ref("invoice").notNull(),
    ...money(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.paymentId, () => payment),
    tenantFk(t, t.invoiceId, () => invoice),
  ],
);

/** A reminder for an unpaid invoice (Mahnung), level 1 to 3. */
export const dunningNotice = snakeCase.table(
  "dunning_notice",
  {
    ...tenantKeys("dunning_notice"),
    invoiceId: ref("invoice").notNull(),
    level: smallint().notNull(),
    issuedOn: plainDate().notNull(),
    dueOn: plainDate().notNull(),
    /** A reminder fee, when charged. */
    fee: bigint({ mode: "number" }).$type<MinorUnits>(),
    documentId: ref("document"),
  },
  (t) => [
    ...tenantRules(t),
    uniqueIndex().on(t.orgId, t.invoiceId, t.level),
    tenantFk(t, t.invoiceId, () => invoice),
    tenantFk(t, t.documentId, () => document),
    check("dunning_notice_level_check", sql`${t.level} BETWEEN 1 AND 3`),
  ],
);
