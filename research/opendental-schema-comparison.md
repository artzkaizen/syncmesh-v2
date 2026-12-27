# Open Dental's database schema compared with our medical platform

Written 2026-10-30. This compares Open Dental's published schema with the data model in
[medical-platform.md §7](medical-platform.md#7-data-model) and the prototype in
[rivet-clinic/db](rivet-clinic/db).

## Source

Open Dental publishes its full schema as one XML file per version. The file lists every table and
column, with types, documented foreign keys, enum values and a comment on each column:

- `https://www.opendental.com/OpenDentalDocumentation26-3.xml` (latest; `26-4` returns 404)
- `https://www.opendental.com/OpenDentalDocumentation24-3.xml` (the version of the linked manual)

The manual's [modules page](https://www.opendental.com/manual243/modules.html) describes the
screens. The XML describes the tables. Every count below was parsed from the 26.3 file.

## The numbers

| | Open Dental 24.3 | Open Dental 26.3 | Our design (§7) | Our prototype |
|---|---|---|---|---|
| Tables | 408 | **433** | **~94** (10 from Better Auth) | 17 (9 auth + 8 app) |
| Columns | 4,270 | 4,536 | — | — |
| Enums | 272 | 283 | CHECK lists | CHECK lists |
| Columns documented as foreign keys | 784 | 881 | composite `(org_id, id)` FKs, enforced | enforced |

Open Dental added 25 tables in two years. Its widest tables are `claim` (85 columns),
`patient` (84), `procedurelog` (68), `ehrlabresult` (64) and `ehrlab` (62).

## Where the 433 tables go

| Domain | Tables | Do we need it? |
|---|---|---|
| EHR, US Meaningful Use, labs, code systems, HL7 | 82 | Partly. We need the clinical core and the terminology tables. We don't need the US certification tables (`ehrmeasure`, `ehrquarterlykey`, …) or three separate lab models |
| Dental charting, ortho, perio, imaging mounts | 50 | No |
| Billing, ledger, fee schedules, payments, accounting | 46 | Partly: self-pay and PKV (GOÄ) invoices, payments and dunning. GKV is billed through the PVS (D1) |
| Insurance and claims (US and Canada) | 37 | No for Germany. The PVS handles it |
| Infra and desktop plumbing (`computer`, `printer`, `signalod`, `replicationserver`, …) | 35 | No. Our design does this with Postgres, actors and the change feed |
| Messaging (email, SMS, chat, letters) | 29 | Covered by `thread`/`message`/`job_outbox` |
| Scheduling, recall, reminders, web booking | 28 | Covered (§7.5) |
| Tasks, wiki, alerts, automation | 28 | Tasks are covered. No wiki |
| Patients, family, referrals | 23 | Mostly covered. Gaps listed below |
| Forms, sheets, eForms, documents | 22 | Covered by `questionnaire` and `document` |
| Staff, HR, timeclock, inventory | 19 | Staff only |
| Dental school (students, courses, grading) | 17 | No |
| Security, users, audit | 17 | Covered by Better Auth and §6 |

About 190 of the tables are dental-specific, US/Canada insurance, dental school or desktop
plumbing. Most of the remaining ~240 are the same concepts we already have, split more finely.
Our ~94 is not a sign that something is missing. The real gaps are the short list below.

---

## Part A: where our design is weaker and we should change it

### A1. ID arrays where there should be link tables

Our design stores relationships as arrays in seven places: `billing_handover.item_ids uuid[]`,
`diagnostic_report.result_observation_ids uuid[]`, `message.attachments uuid[]`,
`queue.members uuid[]`, `recording.consent_ids uuid[]`, `request_note.mentions uuid[]` and
`staff.specialties text[]`. `invoice.items jsonb` does the same thing.

That breaks our own §7.1 rule that children reference `(org_id, parent_id)`. Postgres can't put a
foreign key on an array element, so these IDs can point at another practice's rows or at deleted
rows. RLS can't join through them, and "which reports used this observation" becomes a scan.
Open Dental, for all its faults, uses link tables here: `paysplit`, `claimproc`, `stmtlink`,
`refattach`, `taskattachment`.

**Change:** replace them with `billing_handover_item`, `diagnostic_report_result`,
`message_attachment`, `queue_member`, `recording_consent`, `request_note_mention` and
`invoice_line`, each keyed by `(org_id, parent_id, child_id)` with composite FKs. `staff.specialties`
can stay an array once it is a coded value set. `status_rule.roles` is global configuration and can
stay as it is.

### A2. No money model

§7.11 has `invoice.total` and `items jsonb`. There is no payment, refund, credit or dunning
(*Mahnung*). Self-pay, IGeL and PKV/GOÄ invoices need all of those. Open Dental's ledger covers it:
`procedurelog` → `adjustment` → `payment` → `paysplit` → `statement`, `payplan`, `dunning`. But
it stores money as `double` (112 money columns), which we should not copy.

**Change:** add `invoice_line`, `payment`, `payment_allocation` (payment → invoice line) and
`dunning_notice`. Store amounts as `bigint` minor units plus `currency`. Never edit a posted amount:
add a reversal row. Store the invoice's recipient explicitly (see A5).

### A3. Codes nothing checks

Every clinical row stores `code_system` plus `code`, and nothing validates either one. Open Dental
ships its terminologies as tables: `icd10`, `icd9`, `snomed`, `loinc`, `rxnorm`, `cvx`, `ucum`,
`cpt`, `hcpcs`, `codesystem`.

**Change:** add shared, read-only terminology tables (`sharedRows()`) for ICD-10-GM, OPS, EBM, GOÄ,
LOINC, UCUM and ATC. Add SNOMED CT too: Germany has held a national licence since 2021. PZN needs
an ABDATA licence. Store a `code_version` next to each code, because ICD-10-GM changes every year.
Validate codes on write with a trigger or a composite FK.

### A4. No address book

`referral.to_practitioner` is "free or directory", but no directory table exists. Open Dental keeps
`referral` (an address book of referring and referred-to doctors, linked per clinic) and `pharmacy`.

**Change:** add `directory_practitioner` and `directory_organization` (FHIR Practitioner and
Organization), with LANR, BSNR, KIM address and fax. Referrals, KIM threads and letters point to
these.

### A5. No billing party

Open Dental puts `Guarantor`, `ResponsParty` and `SuperFamily` on the patient row. That part is
shaky (A "family" ends up as a pointer to another patient.), but the need behind it is real. A
GOÄ invoice for a child goes to a parent, not to the patient.

**Change:** add `invoice.recipient_kind` and `invoice.recipient_id`, which point to the patient or a
`related_person`, plus a default recipient on `coverage`. Don't add a family pointer to `patient`.

### A6. No patient alert flags

Open Dental has `popup`, `patient.MedUrgNote`, `patient.Premed` and `patientnote`: flags that must
be visible every time the chart opens. Our design has nothing comparable.

**Change:** add `patient_flag` (FHIR Flag) with `category` (`clinical`/`safety`/`administrative`),
`code` or `text` (encrypted), `period` and `status`. Show active flags in the chart header and to
whoever admits the patient in the video lobby.

### A7. Erasure is our only data-subject request

`erasure_request` covers GDPR Art. 17 only. Open Dental has `ehramendment` (a patient's request to
correct the record, as HIPAA requires). We need the GDPR equivalents too: access (15),
rectification (16), restriction (18) and portability (20).

**Change:** generalize `erasure_request` to `data_subject_request` with a `kind` column, and keep
the 10-year retention trigger for `kind = 'erasure'`. A rectification creates a corrected record
with `amends_id`. It never edits a signed record.

### A8. Smaller gaps (add when a feature needs them)

- **Access limited to a site.** Open Dental restricts a user to some clinics (`userclinic`,
  `userod.ClinicIsRestricted`). A group practice using `parent_org_id` may need staff limited to
  one site.
- **Per-site settings.** Open Dental has `clinicpref`. Our `practice_setting` is per organization
  only.
- **Phone contact log.** Open Dental's `commlog` records calls and letters. Our `thread` covers
  portal, SMS, email, KIM and fax, but not a logged phone call.
- **Practice-defined patient fields** (`patfield`/`patfielddef`). Practices will ask for these. Leave
  them out until someone does.
- **Family history** (`familyhealth`, FHIR FamilyMemberHistory). Relevant to sleep medicine and GP
  care later.

### A9. Our own milder versions of Open Dental's shortcuts

- `practice_setting (key, value jsonb)` is a key-value bag, like Open Dental's `preference`. It's
  acceptable only because code types every key. Any setting that other rows depend on, such as
  timezone or recording permission, should be a real column on `practice_profile`. Most already
  are.
- `audit_event` is insert-only, but nothing would reveal an edit made by a superuser. Open Dental
  tries with `securityloghash`, but it hashes the row's own public fields without a key, so anyone
  who edits a row can recompute its hash. **Better than both:** chain each audit row to the
  previous row's hash and anchor the chain head daily in object-locked (WORM) storage.

---

## Part B: where Open Dental is shaky and our design is right (keep ours)

| Open Dental does | Evidence in the 26.3 schema | We do |
|---|---|---|
| Foreign keys are documentation only, and 0 means "none" | 126 FK columns documented as "0 if none"; 100 tables have no FK at all | Enforced composite FKs, `NULL` for none |
| Dates use a "MinValue" placeholder | 24 columns use `0001-01-01` to mean empty | `NULL` |
| Times have no zone | 230 `datetime` and 71 `timestamp` columns | `timestamptz` and Temporal |
| Money is floating point | 112 money columns are `double`/`float` | Minor units (once A2 is added) |
| Enums are `tinyint` and their meaning lives only in C# | 365 enum columns | Text values in `CHECK` constraints |
| One table holds every pick-list | `definition`: 67 FK columns point to it. Its `Supp` column says it is a workaround so they didn't have to rework the schema | Fixed `CHECK` lists, or one table per list |
| A dumping ground for settings | `preference` ("any data that's too small to warrant its own table") | Typed columns, with a typed KV table for the rest |
| Cached balances on the patient row | `Bal_0_30`, `Bal_31_60`, `Bal_61_90`, `BalOver90`, `BalTotal`, `InsEst`, `EstBalance`, `PayPlanDue`, `HasIns`, recomputed by an "aging" job | Compute balances from the ledger. Never store them |
| One very wide patient row | 84 columns, including hospital, school, Canadian, Trophy-bridge and deprecated fields | `patient` plus `patient_identifier`, `coverage`, `related_person`, `patient_preference` |
| History is a hand-maintained copy table | `histappointment` copies all 41 `appointment` columns and must be kept in step by hand | Generic `record_version`/`record_change` written by a trigger |
| Appointment length is a string | `Pattern` such as `"X//X"` in 5-minute steps. Double booking is only stopped by the app | `tstzrange` plus a gist `EXCLUDE` constraint |
| Three lab models | `labpanel`/`labresult`, `ehrlab*` (HL7 2.5.1), `medlab*` (LabCorp) | One model: `service_request` → `diagnostic_report` → `observation` |
| Two form systems, with page layout stored per filled-in form | `sheet*` stores pixel X/Y, font and size on every filled field. `eform*` is the newer system | FHIR `Questionnaire` plus `QuestionnaireResponse` |
| Lists packed into strings | 48 columns hold XML or delimited lists (`appointment.ProcsColored`, `appointmenttype.CodeStr`, …) | Rows (once A1 is done) |
| Dead columns are never dropped | 42 columns documented as "deprecated" or "not used" (`patient.EmploymentNote`: "Not used since version 2.8") | Remove them in migrations |
| Several ways to delete | `IsHidden`, `PatStatus = Deleted`, and `deletedobject` "sometimes" | `entered_in_error`/`cancelled`, never deleted |
| Multi-clinic support is a column with no enforcement | `ClinicNum` on 78 tables, "can be 0", no row security | `org_id` plus forced RLS plus composite FKs |
| Secrets and identifiers stored unencrypted | `patient.SSN`, `referral.SSN`, `provider.SSN` with no encryption noted. `supplier.Password` is "not encrypted or hidden in any way". `emailaddress.AccessToken`/`RefreshToken` | Encrypted PHI, secrets stored by reference only |
| Users can run raw SQL | `userquery.QueryText` runs against the live PHI database | Procedures only, with every read audited |
| Tamper detection with a built-in salt | `patient.SecurityHash`, "salted hash of the PatNum". The salt ships inside the binary | Database roles and grants. See A9 for chaining audit rows |
| Cache invalidation by polling a table | `signalod`: every workstation polls this table | Change feed and actors |

Two Open Dental choices worth noting as correct: `sequencecounter` exists because timestamps can't
reliably give "the last row", which is the same reason our `change_event.seq` uses a counter row.
And `patientlink` records merges as rows, as our `merged_into_id` does.

---

## Suggested edits to medical-platform.md §7

1. §7.1: add "relationships are rows, never ID arrays" to the conventions table (A1).
2. §7.11: add `invoice_line`, `payment`, `payment_allocation`, `dunning_notice`, money as minor
   units, and the invoice recipient (A2, A5).
3. New §7.x Terminology: shared code-system tables and `code_version` (A3).
4. §7.3 or §7.9: add `directory_practitioner` and `directory_organization` (A4).
5. §7.4: add `patient_flag` (A6).
6. §7.12: rename `erasure_request` to `data_subject_request` (A7). Chain audit hashes (A9).

That brings the design from ~94 to about 110 tables.

**Done in [clinic-schema](clinic-schema/README.md)** (2026-10-30). All of the above is written as Drizzle tables,
with the patient as one row (name parts, birth name, phone, mobile, e-mail, KVNR), one `address` table for every postal address, and insurance, related persons, flags and foreign identifiers as tables of their own. That came to 126 tables. The
full list is in [clinic-schema/SCHEMA.md](clinic-schema/SCHEMA.md).
