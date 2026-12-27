import { boolean, snakeCase, text } from "drizzle-orm/pg-core";

import {
  coding,
  contactPoint,
  contactSystem,
  contactUse,
  identifier,
  instantRange,
  oneOf,
  oneOwner,
  personName,
  ref,
  stamps,
  tenantFk,
  tenantKeys,
  tenantRules,
} from "./columns";
import { codingFk } from "./terminology";

/**
 * The practice's address book: other practices, hospitals, labs, pharmacies (FHIR `Organization`). Referrals,
 * letters and KIM messages point here. Open Dental: `referral` (as an address book), `pharmacy`, `laboratory`.
 */
export const directoryOrganization = snakeCase.table(
  "directory_organization",
  {
    ...tenantKeys("directory_organization"),
    kind: text().notNull(),
    name: text().notNull(),
    active: boolean().notNull().default(true),
    ...stamps(),
  },
  (t) => [
    ...tenantRules(t),
    oneOf(t.kind, ["practice", "hospital", "laboratory", "pharmacy", "insurer", "authority", "other"]),
  ],
);

/** A practitioner outside the practice (FHIR `Practitioner`). */
export const directoryPractitioner = snakeCase.table(
  "directory_practitioner",
  {
    ...tenantKeys("directory_practitioner"),
    ...personName(text),
    /** The specialty, e.g. a Facharzt designation. */
    ...coding(),
    active: boolean().notNull().default(true),
    ...stamps(),
  },
  (t) => [...tenantRules(t), codingFk(t)],
);

/** Where a practitioner works, and in what role (FHIR `PractitionerRole`). */
export const directoryAffiliation = snakeCase.table(
  "directory_affiliation",
  {
    ...tenantKeys("directory_affiliation"),
    practitionerId: ref("directory_practitioner").notNull(),
    organizationId: ref("directory_organization").notNull(),
    role: text(),
    period: instantRange(),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.practitionerId, () => directoryPractitioner),
    tenantFk(t, t.organizationId, () => directoryOrganization),
  ],
);

/** A directory entry's numbers: LANR and BSNR (DE), NPI (US), IK for an insurer. One owner per row. */
export const directoryIdentifier = snakeCase.table(
  "directory_identifier",
  {
    ...tenantKeys("directory_identifier"),
    practitionerId: ref("directory_practitioner"),
    organizationId: ref("directory_organization"),
    ...identifier(text),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.practitionerId, () => directoryPractitioner),
    tenantFk(t, t.organizationId, () => directoryOrganization),
    oneOwner(t.practitionerId, t.organizationId),
  ],
);

/** A directory entry's phone, fax, e-mail or KIM address. One owner per row. */
export const directoryTelecom = snakeCase.table(
  "directory_telecom",
  {
    ...tenantKeys("directory_telecom"),
    practitionerId: ref("directory_practitioner"),
    organizationId: ref("directory_organization"),
    affiliationId: ref("directory_affiliation"),
    ...contactPoint(text),
  },
  (t) => [
    ...tenantRules(t),
    tenantFk(t, t.practitionerId, () => directoryPractitioner),
    tenantFk(t, t.organizationId, () => directoryOrganization),
    tenantFk(t, t.affiliationId, () => directoryAffiliation),
    oneOwner(t.practitionerId, t.organizationId, t.affiliationId),
    oneOf(t.system, contactSystem),
    oneOf(t.use, contactUse),
  ],
);
