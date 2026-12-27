# The medical platform: one design, back to front

> Written 2026-10-30 for Jace. One file on purpose: read it top to bottom, or jump by section.
> It is a design on paper: it names every module, table, permission, actor, screen and flow,
> and shows the code shape of each seam. Nothing here has been built or run as a whole. The
> pieces that *were* checked against real software are marked **(verified)** with how.
>
> Every claim about another codebase cites a file. The research behind it is in
> `/tmp/medical-research/*.md` (five reports, ~3,900 lines) and the prototype in
> `research/rivet-clinic/` of this repository.

## Contents

- [0. How to read this, and what it rests on](#0-how-to-read-this-and-what-it-rests-on)
- [1. The recommendation in one page](#1-the-recommendation-in-one-page)
- [2. Decisions to make before building](#2-decisions-to-make-before-building)
- [3. What we evaluated, and the verdict on each](#3-what-we-evaluated-and-the-verdict-on-each)
- [4. Architecture](#4-architecture)
- [5. Repository and module map](#5-repository-and-module-map)
- [6. Identity, tenancy and permissions](#6-identity-tenancy-and-permissions)
- [7. Data model](#7-data-model)
- [8. Backend](#8-backend)
- [9. Frontend](#9-frontend)
- [10. How it ties together: the flows, step by step](#10-how-it-ties-together-the-flows-step-by-step)
- [11. Testing and regression](#11-testing-and-regression)
- [12. Security, compliance and operations](#12-security-compliance-and-operations)
- [13. Build plan](#13-build-plan)
- [14. Open questions and risks](#14-open-questions-and-risks)
- [15. Appendix: sources and glossary](#15-appendix-sources-and-glossary)

---

## 0. How to read this, and what it rests on

**Who it is for.** Jace, and anyone he hands it to, including a clinician who wants to check
that the workflows are right. Sections 1, 2, 10 and 12 need no programming. Sections 6–9 are
the engineering contract.

**What "verified" means here.**

| Mark | Meaning |
|---|---|
| **(verified)** | Checked against real software: typechecked against the published package, run against Postgres, or read in source at a cited line |
| **(design)** | Written for this document; consistent with the verified APIs but not compiled or run |
| **(unknown)** | Not checked; listed again in [§14](#14-open-questions-and-risks) |

**Sources studied** (all read from source, not marketing):

| Source | Version / commit | License | Report |
|---|---|---|---|
| Medplum | `33721124`, 2026-10-30, v5.2.12 | Apache-2.0 | `/tmp/medical-research/medplum.md` |
| medic-ai ("Empfang"/"Ontara") | `c58d9547` + 69 uncommitted files | private | `/tmp/medical-research/medic-ai.md` |
| Somnara | `94ab856`, 268 commits | private | `/tmp/medical-research/somnara.md` |
| drizzle-tenancy (your library, vendored in medic-ai) | `0.0.0` tarball | MIT | read directly, `vendor/drizzle-tenancy-0.0.0.tgz` |
| cal.com: `FORK-cal.com` 5.7.0, `next-oral-cal` 5.3.0, upstream `calcom/cal.diy` | `fd8795404`; `e92f54f`; `ab21c7f80` | AGPLv3 + commercial `/ee`; MIT for Cal.diy | `/tmp/medical-research/calcom-livekit.md` |
| LiveKit | server `ebc71a6`; `livekit-server-sdk` 2.19.2, `livekit-client` 2.23.0 | Apache-2.0 | same report, Part B |
| Rocicorp Zero | `f779973`, 2026-10-29, `@rocicorp/zero` 1.12.0 | Apache-2.0 | `/tmp/medical-research/sync-layer.md` |
| syncmesh | this repo, `638eed6` + dirty tree | MIT | same report |
| Rivet / RivetKit | `4a58441`, 2026-10-29, `rivetkit` 2.3.31 | Apache-2.0 | `research/rivet-actors-eval.md` |
| The clinic prototype | `research/rivet-clinic/` | — | its README; 33/33 checks pass on Postgres 17 (verified) |

**Two facts that shape everything, found during the research:**

1. **Both apps you have already built target Germany**, not the US. medic-ai is a reception and
   front-door layer for German GP practices (KVNR, EBM, E-Rezept, KIM, §630f BGB), sold to
   Centric Health Deutschland (23 clinics, pilot go-live planned 25 Jan 2027). Somnara is German
   sleep medicine (KBV video rules, ICD-10-GM, Krankenkassen). Medplum, LiveKit's BAA and
   cal.com's BAA are US HIPAA concepts. This document is written **Germany-first**, with the US
   differences called out where they change the design ([§2, D0](#d0-market)).
2. **Upstream cal.com is no longer open source.** In April 2026 `calcom/cal.com` became
   `calcom/cal.diy` under MIT, with teams, workflows, routing forms and SSO removed (verified:
   `gh api repos/calcom/cal.com` resolves to `calcom/cal.diy`, license MIT, pushed 2026-10-29).
   Your two forks predate this, so they remain AGPLv3 with commercial `/ee` code, and both
   predate the January 2026 account-takeover fix (v6.0.8).

---

## 1. The recommendation in one page

**Build one platform on four foundations you already own or have proven:**

1. **Postgres is the only system of record.** Every patient fact, appointment, note and audit
   row lives in one Postgres, isolated per practice by **drizzle-tenancy** (forced RLS,
   transaction-local settings, composite foreign keys, per-practice and per-patient encryption).
   This is the medic-ai tenancy model plus the Somnara encryption model, which your own library
   already unifies.
2. **Better Auth is the only identity system.** Staff sign in with password + enforced TOTP (or
   passkey); patients with an e-mail code or passkey. Practices are Better Auth organizations.
   No second user database anywhere (that rules out running cal.com as a service).
3. **oRPC procedures are the only way to change data.** One procedure, one permission, one
   tenant transaction, one audit row, the medic-ai middleware chain carried over nearly as is.
4. **Rivet actors are the live layer, never the record.** One actor per thing people watch
   together: a practice's board, a patient's chart, a clinic's day, a video visit, a note being
   drafted. They authenticate each socket, re-authorize each call through the same procedure
   code, and broadcast only what Postgres has committed. This is the `research/rivet-clinic`
   design (33/33 checks verified on Postgres), extended with a change feed so nothing is missed
   on reconnect.

**And three integrations, each chosen for where patient data ends up:**

| Need | Choice | Why |
|---|---|---|
| Scheduling | **Our own scheduling module in Postgres**, ported from Somnara's cal.com-shaped engine and Cal.diy (MIT), shaped like FHIR Schedule/Slot/Appointment | cal.com as a service means a second database of patient data, a second user system, AGPL or commercial licensing, and a known security backlog. Somnara has already ported 80% of the engine. cal.com stays the design reference. |
| Video | **LiveKit**, self-hosted in the EU (or LiveKit Cloud under a BAA for a US launch), driven by a `visitRoom` actor | Proven in Somnara. The actor adds what Somnara lacks: an admission waiting room, per-visit encryption keys, session logs from webhooks. GKV video visits in Germany additionally need KBV certification ([D4](#d4-video-certification-path)). |
| FHIR | **Store relational, speak FHIR at the edge**, using `@medplum/fhirtypes`, `@medplum/core` validation and `@medplum/fhir-router` over our own repository | Medplum is Apache-2.0 and its libraries work without its server. medic-ai and Somnara both concluded independently that FHIR-native storage does not fit RLS and per-practice encryption. |

**On the sync question:** build **without syncmesh** and **without Zero** for now. Rivet
actors + a Postgres change feed + TanStack DB collections on the client give live screens
with Postgres as the only copy of patient data. Zero is a measured option later for heavy list
screens; syncmesh becomes relevant only if offline *writes* become a hard requirement and
syncmesh has shipped ([§3.7](#37-the-sync-layer-zero-vs-syncmesh-vs-rivet)).

**What to do first:** decide D0–D4 below, then run the prototype on a real Rivet engine, then
build Phase 1 ([§13](#13-build-plan)).

---

## 2. Decisions to make before building

These five change the scope by months. Each has a recommendation; none is made for you.

### D0. Market

| | Germany first (recommended) | US first |
|---|---|---|
| Why | Both existing products, the customer (Centric) and the emulators are German | Medplum, LiveKit Cloud BAA and cal.com BAA are US-shaped |
| Law | DSGVO/BDSG, §203 StGB, §630f/g BGB (10-year records), §393 SGB V → BSI C5 Type 2 from 1 Jun 2027 | HIPAA Privacy/Security Rule, BAAs with every processor, state consent laws |
| Identifiers | KVNR (KVID-10), IK, LANR, BSNR | MRN, NPI, payer member id |
| Prescribing | E-Rezept via TI, signed with the doctor's HBA (QES) | eRx via a certified vendor (DoseSpot, Photon) |
| Billing | EBM/KVDT quarterly via a KBV-certified PVS; GOÄ invoices | CPT/ICD-10-CM claims via a clearinghouse (Candid, Stedi) |
| Hosting | EU only, processor contracts (AVV) | US, BAA with cloud and every vendor |

**Recommendation:** Germany first. The core platform (tenancy, permissions, actors, scheduling,
video, records) is the same; the *jurisdiction pack* (identifiers, prescribing, billing, forms,
retention) is a module per market ([§5](#5-repository-and-module-map), `packages/jurisdiction-de`).

### D1. Scope: a full EHR, or a layer beside the practice's PVS

Your own landscape map (`medic-ai/docs/landscape/medical-software-map.html`) positions Ontara
*beside* the PVS (Praxisverwaltungssystem, the certified German practice system): it reads master
data, queues prescriptions for the PVS to sign, and does no KV billing. Replacing the PVS means
KBV certification of KVDT billing, the TI connector and the eGK card reader, a multi-year
programme.

**Recommendation:** architect for a full record (our Postgres holds encounters, notes,
diagnoses, medications, documents) but **ship beside the PVS**: the PVS remains the billing and
TI signing system; we sync master data from it and hand it prescriptions, sick notes and billing
codes to sign and submit. This is how medic-ai already works with x.vianova (signature queue).
Revisit PVS certification after the pilot.

### D2. Hosting and residency

Rivet's engine, LiveKit and the app all need a home. In Germany, everything that touches patient
data stays in the EU under an AVV.

**Recommendation:** one EU cloud account (a German region of AWS/Azure/GCP, or a German provider
such as IONOS/Hetzner/OTC if C5 coverage suits), running: Postgres (managed, with PITR), the app
servers, the **self-hosted Rivet engine** (it runs on Postgres or RocksDB:
`rivet:engine/packages/config/src/config/db/mod.rs:12-20`), **self-hosted LiveKit** with TURN on
443, and object storage. Rivet Cloud and LiveKit Cloud contracts for the EU are **(unknown)**.

### D3. Who signs prescriptions and sick notes

medic-ai signs with QES and talks to the TI itself; the Centric tender says the PVS signs, and
the delivery plan drops medic-ai's own TI path.

**Recommendation:** the PVS signs (via its signature queue: medic-ai's `pvs_signature_task`
pattern). Our platform drafts, checks, and records the outcome. This keeps us out of gematik
approval for Phase 1.

### D4. Video certification path

GKV-billed video visits require a video service certified under Anlage 31b BMV-Ä plus an Art. 42
DSGVO certificate (Somnara `docs/requirements-kbv-doc.md`): end-to-end encryption, a waiting
room where the practitioner admits the patient, a pre-call device test, session logs kept three
months, EU hosting, no recording.

**Options:** (a) certify our LiveKit stack (the `visitRoom` actor is designed to meet each
requirement, [§8.4](#84-actor-catalog)); 6–12 months including the certification body; (b) put
GKV video visits behind a certified SDK (Somnara's doc recommends the Patientus SDK) and use our
LiveKit stack for private/self-pay and non-German visits behind the same adapter seam.

**Recommendation:** (b) for the pilot, while building (a) so the certified path is ours later.

---

## 3. What we evaluated, and the verdict on each

### 3.1 Medplum

**What it is.** A complete FHIR R4 platform: an Express server storing every resource type in
Postgres (one table per type, JSON as `TEXT`, generated search columns, a `_History` and a
`_References` table each; `packages/server/src/migrations/migrate.ts:247-340`), its own OAuth2
server, Projects as tenants, AccessPolicies, Bots, Subscriptions, and two example apps: an
outpatient EHR (`examples/medplum-provider`) and a patient portal (`examples/foomedical`).

**What it gets right, and we copy as ideas:**

| Idea | Where in Medplum | How we carry it |
|---|---|---|
| Every clinical row knows its patient | `compartments UUID[]` on every row (`repo.ts:2106-2111`) | A `patient_id` column on every clinical table; RLS and audit use it |
| Access is checked twice: compiled into SQL, and in memory on cached reads and both versions of a write | `addAccessPolicyFilters` (`repo.ts:1949-2018`), `isResourceWriteable` (`:2417`) | RLS in Postgres + `authorized()` in the procedure, same transaction ([§6.7](#67-enforcement-layers)) |
| Every read, search and write is audited, success or failure | `Repository.logEvent` (`repo.ts:2571-2660`) | `audit_event` row per call, refusals included (medic-ai already does this) |
| Every version kept | `<Type>_History` | `record_version` (medic-ai, insert-only, 10 years) |
| Signing writes a Provenance with a signature | `EncounterChart.tsx` sign/lock, `SignAddendum.tsx` | Signed `clinical_note` rows are immutable by trigger; addenda are new notes (stronger than Medplum, whose lock is app-only) |
| Patient sees only their compartment | default patient policy (`projectinit.ts:212-246`) | Patient-self RLS policies (medic-ai `medic_patient_self`) |
| A visit is Slot → Appointment → Encounter → tasks from a template | `medplum-provider/src/utils/encounter.ts:40-115` | Same lifecycle in our tables ([§10](#10-how-it-ties-together-the-flows-step-by-step)) |
| Tests run on real Postgres (14 and 18), one tenant per test, SQL-shape assertions, schema-vs-database diff to catch missing migrations | `.github/workflows/build.yml:390-488`, `test.setup.ts:114` | Adopted in [§11](#11-testing-and-regression) |

**What we reuse as code** (all Apache-2.0, none needs a Medplum server, verified in source):

| Package | Use |
|---|---|
| `@medplum/fhirtypes` | Types for every FHIR resource we export (medic-ai already uses it) |
| `@medplum/definitions` | StructureDefinitions and ValueSets, server-side only (≈93 MB) |
| `@medplum/core` | `validateResource`, FHIRPath, search parsing, formatting helpers, HL7v2 parser |
| `@medplum/fhir-router` | A spec-compliant FHIR REST/GraphQL router over a `FhirRepository` interface we implement on our tables ([§8.9](#89-fhir-facade)) |
| `@medplum/hl7`, `@medplum/ccda` | Later: HL7v2 lab feeds, C-CDA import |

**What we skip:** its server, its OAuth server (Better Auth replaces it), Bots (an outbox and
workers replace them; Medplum's own `vmcontext` bots "are not a security boundary",
`bots/vmcontext.ts:23-46`), its realtime (per-resource WebSocket notifications with no presence
and no replay, `ws/subscriptions.ts`; actors do better), and `@medplum/react` (it requires
Mantine 8; our UI is Base UI + Tailwind, so we render FHIR Questionnaires ourselves).

### 3.2 medic-ai

**What it is.** A German GP front-door and reception product, built 18–21 Oct 2026 for a Centric
demo: an AI phone assistant (ElevenLabs on sipgate) filing requests into an inbox, red-flag
triage with a database-enforced 112 rule, booking into samedi, approve-then-send messaging over
SMS/e-mail/KIM, a doctor visit workspace, and a patient portal. ≈198 oRPC procedures, 74 tables,
71 Playwright journeys. Every external system runs as an emulator.

**Carry over nearly verbatim** (this is the strongest code across all sources):

1. **Tenancy**: restricted login roles (`medic_app`, `medic_directory`, `medic_jobs`, all
   `NOBYPASSRLS`), `FORCE ROW LEVEL SECURITY` with an *active membership* check on every
   statement, transaction-local settings, composite `(organisation_id, id)` foreign keys,
   restrictive patient-visibility policies with grants, and patient-self policies for the portal
   (`migrations/20261018210004_forced-tenant-roles`, `…_portal_patient_scope`).
2. **The procedure middleware chain** (`apps/server/src/rpc.ts`, `authz/guard.ts`): the practice
   comes from the session and is checked against active memberships; one tenant transaction per
   procedure; exactly one permission declaration per procedure or it is refused; refusals audited
   in a separate transaction so they survive the rollback.
3. **The permission registry** shared by server and browser (`packages/auth/src/index.ts`).
4. **Compliance in the database**: human-decision CHECKs on AI suggestions, approval before send,
   the 112 trigger, the audio guard, insert-only audit and history, status transitions validated
   by trigger, erasure that respects the 10-year retention hold.
5. **The outbox**: leased jobs with `SKIP LOCKED`, `uncertain` as a real state, "sent" only via a
   SQL function holding the provider's receipt, the exact bytes kept with a SHA-256
   (`apps/server/src/jobs/*`, `medic_recover_job`).
6. **The test style**: disposable databases per run, real Better Auth users, SQLSTATE probes,
   fault injection on the audit write, and *negative controls* that drop each guard and prove the
   test then fails (`apps/server/scripts/assurance.ts`, `controls.ts`).
7. **FHIR export mappers** with German identifier systems, validated by `@medplum/core`.
8. **The booking-intent model**: idempotency keys, lost-reply recovery, notification epochs.

**Leave behind or fix:** PGlite in one container and no CI; 2FA not enforced by the API; Better
Auth on an owner connection; in-memory rate limits; realtime by polling a head table every
200 ms; "AI" that is seeded, not generated; policy SQL copy-pasted per table (drizzle-tenancy's
`orgIsolation()` should declare it); status enums only in TypeScript; scope sprawl.

### 3.3 Somnara

**What it is.** German sleep medicine: clinic, patient and admin apps on Hono/oRPC/Drizzle,
Trigger.dev jobs, Novu notifications, self-hosted LiveKit video, a cal.com-shaped scheduling
engine, and per-practice AES-256-GCM field encryption.

**Carry over:**

1. **Per-practice field encryption** (`packages/shared/src/crypto/*`): the key rides the request
   context, codecs throw rather than write plaintext. drizzle-tenancy's `encryptedText()` and
   keyrings supersede it with key versions and rotation ([§3.4](#34-drizzle-tenancy)).
2. **The slot engine** `computeSlots` (`packages/scheduling/src/availability.ts`): pure, luxon,
   DST-tested, buffers, notice, limits, out-of-office; plus round-robin and collective hosts
   (`hosts.ts`).
3. **The clinical artifact model**: a typed record with draft → final → signed states,
   versioned templates, a pre-visit questionnaire gate on the appointment type.
4. **LiveKit UI pieces**: pinned token to avoid reconnect storms, lazy background blur, doctor-only
   screen share via `canPublishSources`.
5. **German reference data**: ICD-10-GM with trigram search, Krankenkassen by IK, KVNR checks,
   Arztbrief and Befund PDFs.

**Leave behind or fix:**

- **Rotate the committed Infisical secret now** (`.env.schema:32`, a 64-character value, tracked
  in git, pushed to `github.com:Somnara-Sleep/Somnara`). It guards every practice's key.
- Two scheduling implementations: the tested plugin is never mounted; the live path guards
  double booking with check-then-insert and reschedules without re-checking availability.
- A "waiting room" that is the patient's browser polling every 5 s until a doctor is present;
  any doctor can end any room (`/sprechstunde/end/:uid`).
- Tenancy by `WHERE` clauses only (no RLS); patients added as org members through a type cast;
  the doctor role derived from the request's Origin header at sign-up.
- No API, integration or end-to-end tests.

### 3.4 drizzle-tenancy

**What it is** (verified, from the vendored package's README and `.d.ts`): your own MIT library.
Shared tables with RLS, schema-per-org or database-per-org behind one API, switchable per org
while running; the login role can read nothing; every transaction switches role, schema and
org transaction-locally; `migrate` refuses any migration that opens a bypass (tables without
FORCE RLS, permissive policies ignoring the org, owner-run views, SECURITY DEFINER functions);
an admission fence stops stale handles after a move; per-org encryption with versioned keys and
rotation; per-person keyrings you can shred so erasure reaches backups; retention and
anonymization declared on columns; clone, export, import and offboard; Bun SQL, node-postgres and
Effect drivers; a `TenancyPlugin` hook (`onRunStart`, `beforeQuery`, `onTxStart`, `onTxEnd`,
`onRunEnd`).

**It explicitly supports the Better Auth case** this platform needs: auth tables as
`globalTables`, Better Auth's `member`/`organization` readable by the login role with
`loginAccess()`, and `selfServeTenants` + `tenancy.register(orgId, name)` when the auth library
creates the org.

**Verdict: the tenancy substrate.** It replaces medic-ai's hand-repeated policy SQL with
`orgIsolation()` in the schema, and Somnara's bespoke crypto with `encryptedText()` and
`subjectEncrypted()`. Its `onRunEnd` hook ("fires exactly once for every run that started … so
an audit trail has no holes") is where the platform's audit and refusal recording plugs in.
**Open:** its source repo was not found on this machine, only the 0.0.0 tarball; publish or
vendor it properly, and give it CI against the Postgres version we run.

### 3.5 cal.com

**Findings** (verified in the forks' source and on GitHub):

- Upstream became **Cal.diy (MIT)** in April 2026, "strictly recommended for personal,
  non-production use", without teams, organizations, workflows, routing forms or SSO.
- In your forks, the API v2 **bookings, event types and schedules controllers are commercial
  `/ee` code**, and API-key auth refuses to run without `CALCOM_LICENSE_KEY`, checked against
  cal.com's server (`apps/api/v2/src/modules/auth/strategies/api-auth/api-auth.strategy.ts:231-237`).
- Running a modified cal.com for patients triggers AGPL §13; copying its code into the product
  makes the product AGPL; embedding `@calcom/atoms` likely does the same to the frontend.
- cal.com stores attendee names, e-mails, phones and every booking-form answer in plaintext in
  its own database and sends them in webhooks, e-mails and to Google/Outlook calendars.
- There is no LiveKit app; its `VideoApiAdapter` interface is small and could link back to us.
- `next-oral-cal` is cal.com 5.3.0 plus a Docker image, compose files and a GHCR workflow. It
  runs only the web app (no API v2, no Redis), as Postgres superuser, without backups, and
  predates the security fix. Fine as a staff-only demo, not for patient data.

**Verdict:** do not run cal.com as the booking database. **Port the model**: Somnara's engine is
the starting point, Cal.diy (MIT) is the reference to port from for anything missing (and the
clean source if any Somnara code was translated from the AGPL code). Keep `next-oral-cal`'s
Docker packaging if you ever self-host Cal.diy for non-clinical bookings (sales demos).

### 3.6 LiveKit

**Findings** (verified against `.d.ts` files and the server source):

- `AccessToken` default lifetime is 6 h and only gates joining; grants include `hidden`,
  `canPublishSources`, `roomAdmin`, `recorder`.
- `RoomServiceClient.updateParticipant` **replaces all permissions at once**; any field left out
  becomes false, so always send the full set.
- `moveParticipant` (lobby room → main room) **does not work self-hosted** (`pkg/service/roommanager.go:919`
  returns "not implemented"). The waiting room therefore admits by changing permissions in place.
- `WebhookReceiver.receive(body, authHeader)` verifies a JWT and a SHA-256 of the raw body.
- E2EE uses a key we distribute; the SFU, recording, AI agents and phone dial-in then see only
  ciphertext unless given the key.
- LiveKit Cloud signs a US BAA on Scale/Enterprise only; the open-source server is not covered.

**Verdict:** LiveKit, driven by a `visitRoom` actor ([§8.4](#84-actor-catalog)), self-hosted in
the EU for Germany. Per-visit choice: **E2EE** (no recording, no scribe) or **recorded/scribed**
(no E2EE, explicit consent from every party).

### 3.7 The sync layer: Zero vs syncmesh vs Rivet

| | Rocicorp Zero | syncmesh | Rivet actors + change feed + TanStack DB |
|---|---|---|---|
| Clinical correctness | Server mutators are authoritative; version checks possible | Default merge is field-level last-writer-wins; clinical tables must be authority-only, written online | Version-checked SQL, append-only notes, exclusion constraints, broadcast after commit (verified in the prototype) |
| Fits our RLS and care-team rules | **No for reads**: they come from Zero's SQLite copy, so every rule is rewritten per query | Needs its own rule language; writes open at the RLS layer | Yes: the same procedure, same transaction |
| Offline | Cached reads; ~1 min of queued writes | Offline reads; offline writes only for non-clinical tables | None (online only) |
| Where copies of patient data end up | SQLite replica of every practice, its S3 backup, a change log, every browser's IndexedDB | Every device's full partition, the relay log | Postgres only (plus browser memory) |
| Maturity | 1.12; core tests no longer public since 2026-09-30 | 0.0.0; its own audit says not yet | RivetKit 2.3.x stable; prototype not yet run on a real engine |

**Verdict: build without syncmesh and without Zero.** syncmesh's strength is offline writes,
but clinical writes must be online and authoritative anyway; it would also replace the RLS model
and put whole partitions on devices. Zero would multiply copies of patient data and bypass RLS on
reads. Revisit Zero only for list-heavy screens if measured latency demands it; revisit syncmesh
only for a hard offline-write requirement (home visits) once it has shipped.

### 3.8 Rivet actors: what they are for here

An actor is a small, long-lived server object with one key, one instance per key, durable
timers, and WebSocket connections that every viewer of that key shares. Here they do five jobs
and never a sixth:

| Job | Example |
|---|---|
| **Presence** | Who has this chart open; which MFA is on which request |
| **Fan-out of committed changes** | A note was signed; every open copy of the chart updates |
| **Coordination of a live session** | The waiting room and admission for one video visit |
| **Timers** | Open the visit lobby 10 min before; mark no-show 15 min after; escalate an unanswered request |
| **Drafts in progress** | The note being typed during a visit, autosaved to Postgres |
| ~~Holding the record~~ | Never. Postgres holds it. An actor can be destroyed at any time and nothing clinical is lost. |

**Not yet proven:** the prototype ran 33 checks against Postgres without the Rivet engine. Token
expiry, reconnect and `getParams` re-running on each new connection are documented by Rivet but
not yet exercised ([§13](#13-build-plan), step 0).

---

## 4. Architecture

### 4.1 The picture

```
 ┌──────────────── Browsers / devices ─────────────────┐
 │ Staff app (React)        Patient portal (PWA)       │
 │  TanStack DB collections  TanStack DB collections   │
 │  oRPC client ── HTTPS ──┐   LiveKit client (video)  │
 │  Rivet client ─ WSS ──┐ │                            │
 └───────────────────────┼─┼───────────────┬───────────┘
                         │ │               │ WebRTC (media)
          ┌──────────────┘ │               ▼
          ▼                ▼        ┌──────────────┐
 ┌─────────────────┐  ┌─────────────────────────┐  │ LiveKit SFU  │
 │ Rivet engine    │  │ API process (Bun, Hono) │  │ + TURN :443  │
 │ (gateway:       │  │ /api/auth/*  Better Auth│  │ + Egress     │
 │  checks the     │  │ /rpc/*       oRPC       │  └──────┬───────┘
 │  Rivet token,   │  │ /api/live/*  grant route│         │ webhooks
 │  routes to the  │  │ /webhooks/*  partners   │◀────────┘
 │  one actor)     │  │ /fhir/R4/*   FHIR facade│
 └───────┬─────────┘  │ registry.start(): actors│  ┌──────────────────┐
         └───────────▶│  run in this process    │  │ Worker process   │
                      └───────────┬─────────────┘  │ outbox delivery  │
                                  │                │ change-feed relay│
                                  │ clinic_app     │ sweeps, retention│
                                  │ (RLS)          └────────┬─────────┘
                                  ▼                         │ clinic_jobs
                ┌──────────────────────────────────────────────────────┐
                │ Postgres (EU, PITR)                                  │
                │  auth tables (Better Auth)   app tables (RLS, FORCE)  │
                │  drizzle_tenancy control     audit, history, outbox   │
                │  change_event (feed)         keyrings (via KeyStore)  │
                └──────────────────────────────────────────────────────┘
                         Object storage (EU): documents, recordings
                         KMS / Infisical: encryption keys
```

### 4.2 Five kinds of traffic, and the one rule for each

| Traffic | Path | Rule |
|---|---|---|
| **Read** | browser → oRPC procedure → one RLS transaction → rows | The procedure declares one permission; RLS limits rows; every read of patient data writes an `audit_event` |
| **Write** | browser → oRPC procedure (or actor action calling the same procedure) → one transaction: change + audit + `change_event` + outbox jobs | Nothing outside Postgres is touched inside the transaction |
| **Live** | Postgres commit → `pg_notify` → relay → actor → `broadcast` to connected clients → client re-reads under RLS (or applies the payload, when the actor already authorized the viewer) | Only committed facts are broadcast; clients catch up by sequence number after a reconnect |
| **Inbound webhook** | partner → `/webhooks/*` → verify signature → `inbound_event` (unique per external id) → procedure → transaction | Idempotent by `(system, external_id)` |
| **Outbound effect** (SMS, e-mail, PVS, LiveKit room, KIM) | `job_outbox` row in the write transaction → worker leases → transport → settle with receipt | "Sent" only with a receipt; an error is `uncertain`, never "not sent" |

### 4.3 Processes

| Process | Runs | Connects to Postgres as | Scales |
|---|---|---|---|
| `api` | Hono + Better Auth + oRPC + webhooks + FHIR facade + `registry.start()` (actors) | `clinic_app` (RLS), `clinic_auth` (Better Auth only), `clinic_directory` (pre-tenant lookups) | Horizontally; the Rivet engine places actors across instances |
| `worker` | Outbox delivery, change-feed relay, retention and sweeps | `clinic_jobs` (SECURITY DEFINER claim/settle functions only) | One leader per job type via `SKIP LOCKED` |
| `rivet-engine` | Actor placement, gateway, durable actor storage | its own database (RocksDB or a separate Postgres) | Per Rivet docs |
| `livekit` | SFU, TURN, Egress | — | Per LiveKit docs; Redis for multi-node |
| `migrate` | drizzle-tenancy admin: migrate, provision, retention, erasure | `clinic_owner` (CREATEROLE) | Runs in CI/CD, never serves requests |

Actors run inside `api` because they must use the same restricted pools and the same procedure
code; Rivet's native runtime on Bun/Node supports that (the prototype does exactly this,
`research/rivet-clinic/src/server.ts`).

---

## 5. Repository and module map

One monorepo, Bun workspaces, Vite+ (`vp`) toolchain, as in medic-ai and syncmesh.

```
apps/
  api/                 Hono server: auth, oRPC router, webhooks, FHIR facade, actor registry
  worker/              outbox, change-feed relay, sweeps
  staff/               React staff app (front desk, clinicians, admins)
  portal/              React patient portal (PWA)
  console/             operator console: practices, plans, support (optional, later)
packages/
  core/                ids (branded UUIDs), Temporal codecs + injected Clock, TaggedError catalogue,
                       keyset paging, lifecycle transitions (from @medic/core)
  db/                  Drizzle schema per module, drizzle-tenancy setup, migrations, seed
  auth/                Better Auth config, permission registry (server + browser), roles
  contracts/           oRPC contracts per module (zod), error catalogue
  procedures/          oRPC handlers per module (the only code that writes)
  actors/              Rivet actor definitions + registry
  live/                change-feed types, client sync adapter for TanStack DB
  scheduling/          pure engine: computeSlots, hosts, limits, recurrence (from Somnara)
  video/               LiveKit token/room/egress/webhook adapter (from Somnara packages/meeting)
  fhir/                row → FHIR mappers, validation, FhirRepository for @medplum/fhir-router
  jurisdiction-de/     KVNR, IK, LANR/BSNR, ICD-10-GM, EBM/GOÄ, Muster forms, PVS adapter, KIM
  jurisdiction-us/     (later) NPI, ICD-10-CM, CPT, eRx and clearinghouse adapters
  outbox/              job types, leasing, settle-with-receipt, evidence bytes
  files/               object storage, signed upload/download (from medic-ai packages/files)
  notify/              e-mail (react-email), SMS, push; templates per locale
  ai/                  suggestion pipeline, scribe adapter, model gateway (EU)
  ui/                  components, tokens, icons (one library per job)
  i18n/                locale catalogues, server-side error translation
  testing/             disposable worlds, factories, authenticated callers, probes
tools/
  emulators/           PVS, KIM, SMS, e-mail, calendar (from medic-ai tools/emulators)
```

**Module boundaries** (enforced by a dependency rule, e.g. Fallow as in medic-ai):

| Module | May import | Never imports |
|---|---|---|
| `procedures/*` | `db`, `auth`, `contracts`, `core`, `outbox`, domain packages | `actors` (actors call procedures, not the reverse) |
| `actors` | `procedures`, `auth`, `live`, `video`, `core` | `db` directly (all data goes through procedures) |
| `staff`, `portal` | `contracts` (types), `live`, `ui`, `i18n`, `auth` (browser `can()`) | `db`, `procedures`, `actors` (server code) |
| `scheduling`, `fhir`, `jurisdiction-*` | `core` | `db` (pure; callers pass rows) |

**The modules a practice sees** (product view, each maps to a `contracts` and `procedures`
namespace):

| Module | What it covers |
|---|---|
| `practice` | Practice profile, sites, rooms and devices, opening hours, settings |
| `team` | Invitations, roles, deactivation, practitioner details (LANR) |
| `patients` | Registration, demographics, insurance, identity matching, merge, portal link, proxies |
| `access` | Care team, visibility grants, break-glass, consents |
| `scheduling` | Services (appointment types), schedules, availability, booking, holds, reschedule, cancel, waitlist |
| `frontdesk` | Check-in, waiting room board, arrivals |
| `encounters` | Visit lifecycle, participants, templates |
| `chart` | Problems (conditions), allergies, medications, vitals (observations), immunizations, history |
| `notes` | Drafting, AI suggestions, signing, addenda |
| `orders` | Prescriptions, sick notes, referrals, lab and imaging orders, results |
| `documents` | Uploads, letters, findings, release to patient |
| `messages` | Threads with patients and partners, approval before send |
| `requests` | Patient requests (repeat prescription, sick note, callback), inbox, assignment, escalation |
| `tasks` | Staff work items and recalls |
| `forms` | Questionnaires (FHIR Questionnaire JSON), intake, anamnesis |
| `telehealth` | Video visits, device test, session logs, recordings |
| `billing` | Charge capture, handover to PVS (DE) or claims (US), private invoices |
| `audit` | Audit log, access reports, patient access disclosure |
| `admin` | Integrations, retention, exports, erasure requests |

---

## 6. Identity, tenancy and permissions

### 6.1 Who can sign in

| Kind | Example | Signs in with | Belongs to |
|---|---|---|---|
| **Staff** | doctor, MFA/nurse, front desk, biller, practice admin | e-mail + password + **mandatory TOTP**, or a passkey | One or more practices, through Better Auth `member` rows |
| **Patient** | the person receiving care | e-mail code (6 digits, 10 min) or passkey; optional OIDC SSO from a partner | A global `patient_identity`, linked to each practice's `patient` row by `patient_link` |
| **Proxy** | parent, carer, legal guardian | same as patient | `proxy_grant` rows per patient, with scope and expiry |
| **Service** | worker, PVS adapter, AI scribe | API key or LiveKit agent token | Fixed database role; never a human session |

Staff and patients are both Better Auth users; `user.kind` (`staff` | `patient`) is fixed at
creation by the code path that created the user (invitation or patient registration), **never**
by a request header (the Somnara Origin-header bug).

### 6.2 Better Auth configuration (design)

Option names checked against `better-auth` 1.6.23's types (verified: `organizationHooks.afterCreateOrganization`,
`allowUserToCreateOrganization`, `emailOTP` `otpLength`/`expiresIn`/`allowedAttempts`/`sendVerificationOTP`,
`emailAndPassword.disableSignUp`).

```ts
// packages/auth/src/server.ts
export const auth = betterAuth({
  database: authPool,                         // role clinic_auth, owns only auth tables
  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL,
  emailAndPassword: { enabled: true, minPasswordLength: 12, disableSignUp: true },
  session: { expiresIn: 60 * 60 * 12, updateAge: 60 * 60, cookieCache: { enabled: false } },
  user: { additionalFields: { kind: { type: "string", input: false } } },
  plugins: [
    organization({ ac, roles, allowUserToCreateOrganization: false, organizationHooks: {
      afterCreateOrganization: ({ organization }) => tenancy.register(organization.id, organization.name),
    } }),
    twoFactor({ issuer: "Clinic" }),
    emailOTP({ otpLength: 6, expiresIn: 600, allowedAttempts: 5, sendVerificationOTP }),
    passkey(),                                 // from @better-auth/passkey (1.6.23), not better-auth core
    jwt({ jwt: { audience: "clinic-actors", expirationTime: "5m",
      definePayload: ({ session }) => ({ org: session.activeOrganizationId }) } }),
  ],
});
```

Rules carried from the research:

- **2FA is enforced by the server, not just offered** (medic-ai's open gap): the `session`
  middleware refuses a staff session whose user has `twoFactorEnabled = false`, except on the
  enrolment routes.
- **Better Auth connects as `clinic_auth`**, which owns only its tables (medic-ai ran it on an
  owner connection).
- **Rate limits use a shared store** (Postgres or Redis), not process memory.
- **No cookie cache**: sign-out and revocation take effect at once.
- `kind` is `input: false`: set only by server code.

### 6.3 Database roles

| Role | Login | Bypasses RLS | Purpose |
|---|---|---|---|
| `clinic_owner` | yes, CI only | owner | Migrations through the drizzle-tenancy admin |
| `clinic_auth` | yes | no | Better Auth's own tables |
| `clinic_login` | yes | no | The request path's login; owns nothing, reads nothing until it switches role inside a transaction (drizzle-tenancy's `loginRole`) |
| `clinic_app` | no (switched to) | no | Every tenant procedure |
| `clinic_directory` | no (switched to) | no | Pre-tenant reads: my memberships, practice names, portal identity matching |
| `clinic_jobs` | yes | no | Worker: claim and settle jobs through SECURITY DEFINER functions only |
| `clinic_readonly_audit` | yes | no | Audit export, read-only on `audit_event` |

### 6.4 Tenancy (practice isolation)

**A practice is a Better Auth organization and a drizzle-tenancy tenant**, registered by the
organization hook above. Every app table is declared with the org column and the policy:

```ts
// packages/db/src/schema/chart.ts  (design)
export const allergy = snakeCase.table("allergy", {
  id: uuid().primaryKey().defaultRandom(),
  orgId: orgColumn(),                                  // NOT NULL, defaults to the transaction's org
  patientId: subject(uuid(), { kind: "patient", erase: "anonymize" }).notNull(),
  substance: encryptedText().notNull(),
  reaction: encryptedText().notNull(),
  severity: text({ enum: ["mild", "moderate", "severe"] }).notNull(),
  status: text({ enum: ["active", "resolved", "entered_in_error"] }).notNull().default("active"),
  version: integer().notNull().default(1),
  updatedBy: text().notNull(),
  updatedAt: instant().notNull(),
}, (t) => [
  orgIsolation(t.orgId),                               // FORCE RLS + policy, applied by the admin
  foreignKey({ columns: [t.orgId, t.patientId], foreignColumns: [patient.orgId, patient.id] }),
  check("allergy_severity", sql`${t.severity} in ('mild','moderate','severe')`),
]);
```

What that guarantees (drizzle-tenancy's table, each tested against real Postgres in that
library): reads and writes cannot cross practices; a missing role switch leaks nothing; pooled
connections cannot carry a practice into the next request; a migration that opens a bypass
cannot ship; encrypted fields are never written in clear.

**What the transaction sees** (set transaction-locally by `tenant.tx`, extended through the
drizzle-tenancy settings API as medic-ai does in `packages/database/src/settings.ts`):

| Setting | Set from |
|---|---|
| `app.org_id` | the active practice, checked against the caller's active `member` row |
| `app.user_id` | the session user |
| `app.staff_id` | the caller's `staff.id` in this practice (staff) or empty (patient) |
| `app.patient_id`, `app.patient_identity_id` | patient sessions only |
| `app.break_glass_id` | set only inside a break-glass access, see 6.5 |
| `app.occurred_at` | the injected clock, so triggers and tests agree on "now" |

**Better Auth `member` vs our `staff` row.** Better Auth's `member` holds the role and powers
invitations; it has no notion of "deactivated" or "clinical". Each member therefore has one
`staff` row in the practice (a tenant table): `active`, `clinical` (true when a role is
`physician` or `clinical_assistant`), LANR/NPI, specialties, signature details. Deactivating
someone sets `staff.active = false`, which RLS checks on every statement, so access ends
mid-session without waiting for the session to expire (medic-ai's `medic_active_staff`).

**Groups** (an MVZ owner with many practices): a group is an organization whose child
organizations are practices (`practice_profile.parent_org_id`). Group admins see only aggregate
tables (`group_daily_stat`) through `clinic_directory`, never live patient rows across practices
(medic-ai fixed exactly this P0).

### 6.5 Clinical access: who may see which patient

Practice isolation is not enough: inside a practice, a doctor should see their patients, and
every access to a chart should be justified. The model has three layers.

**1. Practice visibility mode** (a setting per practice, `practice_profile.visibility_mode`):

| Mode | Who sees a patient | For |
|---|---|---|
| `practice` | every active clinical member of the practice | small single-site practices (the German *Behandlungsvertrag* is with the practice) |
| `care_team` | members on the patient's active care team, plus anyone with an active visibility grant | groups, MVZs, specialists, sensitive specialties |

**2. Care team and grants.** `care_team_member` rows (attending, nursing, consulting, front
desk) are created by the actions that create care: registering the patient, booking an
appointment with a practitioner, assigning a request. `visibility_grant` rows give time-boxed
access (a covering colleague). Both end with `ended_at`, never by deletion.

**3. Break-glass.** A clinician without access may open a chart in an emergency by giving a
reason. That creates a `break_glass_access` row (reason, expiry 60 min), sets
`app.break_glass_id`, writes a high-priority audit event, and notifies the practice's privacy
officer. Every break-glass access is reviewed.

The RLS policy that combines them (restrictive, so it narrows the practice policy):

```sql
-- design; one SECURITY DEFINER function used by every patient-scoped table
CREATE FUNCTION clinic_can_see_patient(org uuid, subject uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT
    -- a patient session sees only itself
    (nullif(current_setting('app.staff_id', true), '') IS NULL
       AND subject = nullif(current_setting('app.patient_id', true), '')::uuid)
    OR EXISTS (
      SELECT 1 FROM public.staff s
      JOIN public.practice_profile p ON p.org_id = s.org_id
      WHERE s.id = nullif(current_setting('app.staff_id', true), '')::uuid
        AND s.org_id = org
        AND s.active
        AND (
          p.visibility_mode = 'practice' AND s.clinical
          OR EXISTS (SELECT 1 FROM public.care_team_member c
                     WHERE c.org_id = org AND c.patient_id = subject
                       AND c.staff_id = s.id AND c.ended_at IS NULL)
          OR EXISTS (SELECT 1 FROM public.visibility_grant g
                     WHERE g.org_id = org AND g.patient_id = subject
                       AND g.staff_id = s.id AND g.revoked_at IS NULL AND g.expires_at > now())
          OR EXISTS (SELECT 1 FROM public.break_glass_access b
                     WHERE b.id = nullif(current_setting('app.break_glass_id', true), '')::uuid
                       AND b.org_id = org AND b.patient_id = subject
                       AND b.staff_id = s.id AND b.expires_at > now())
        ))
$$;

CREATE POLICY patient_visibility ON public.allergy AS RESTRICTIVE FOR ALL TO clinic_app
  USING (clinic_can_see_patient(org_id, patient_id))
  WITH CHECK (clinic_can_see_patient(org_id, patient_id));
```

Because every clinical table has a direct `patient_id` column (Medplum's compartment idea), the
policy is a direct call, not medic-ai's per-row `to_jsonb(row)` lookup that its own assessment
flags as a likely performance cliff. **Measure it** with realistic volumes before Phase 1 ships
([§11](#11-testing-and-regression)).

### 6.6 Roles and permissions

**Staff roles** (a member may hold several, stored comma-separated by Better Auth):

| Role | German | Clinical | Purpose |
|---|---|---|---|
| `physician` | Ärztin/Arzt | yes | Diagnoses, decides, signs |
| `clinical_assistant` | MFA / Pflege | yes | Prepares visits, vitals, triage questionnaire, sends approved messages |
| `front_desk` | Empfang | no | Booking, check-in, registration |
| `biller` | Abrechnung | no | Charge review and handover |
| `practice_admin` | Praxismanagement | no | Team, settings, integrations, audit; **not** clinical |
| `owner` | Inhaber | no | Like admin, plus practice deletion and contracts |
| `privacy_officer` | Datenschutz | no | Audit reports, break-glass review, erasure requests |

`practice_admin` and `owner` see no charts unless they also hold a clinical role (medic-ai's
rule, and the minimum-necessary principle).

**The permission registry** (one file, `packages/auth/src/permissions.ts`, read by the server's
`permission()` middleware and the browser's `can()`; unknown keys fail closed):

| Permission | physician | clinical_assistant | front_desk | biller | practice_admin | owner | privacy_officer |
|---|---|---|---|---|---|---|---|
| `practice.read` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `practice.manage` | | | | | ✓ | ✓ | |
| `team.manage` | | | | | ✓ | ✓ | |
| `patients.read` (demographics) | ✓ | ✓ | ✓ | ✓ | | | |
| `patients.register` | ✓ | ✓ | ✓ | | | | |
| `patients.merge` | ✓ | | | | ✓ | | |
| `access.grant` (care team, grants) | ✓ | ✓ | | | ✓ | | |
| `access.break_glass` | ✓ | ✓ | | | | | |
| `scheduling.read` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | |
| `scheduling.book` | ✓ | ✓ | ✓ | | | | |
| `scheduling.configure` | ✓ | | | | ✓ | ✓ | |
| `frontdesk.check_in` | | ✓ | ✓ | | | | |
| `chart.read` | ✓ | ✓ | | | | | |
| `chart.write` (allergies, problems, vitals, meds list) | ✓ | ✓ | | | | | |
| `notes.draft` | ✓ | ✓ | | | | | |
| `notes.sign` | ✓ | | | | | | |
| `suggestions.decide` (accept/reject AI output) | ✓ | | | | | | |
| `orders.draft` (Rx, sick note, referral, lab) | ✓ | ✓ | | | | | |
| `orders.sign` (send to PVS signature queue) | ✓ | | | | | | |
| `documents.read` | ✓ | ✓ | | | | | |
| `documents.release` (to patient) | ✓ | | | | | | |
| `messages.draft` | ✓ | ✓ | ✓ | | | | |
| `messages.approve` | ✓ | ✓ | | | | | |
| `requests.act` (inbox) | ✓ | ✓ | ✓ | | | | |
| `requests.decide` (doctor decision) | ✓ | | | | | | |
| `telehealth.host` | ✓ | ✓ | | | | | |
| `telehealth.record` | ✓ | | | | | | |
| `billing.review` | ✓ | | | ✓ | | | |
| `billing.handover` | | | | ✓ | | ✓ | |
| `forms.manage` | ✓ | | | | ✓ | | |
| `integrations.manage` | | | | | ✓ | ✓ | |
| `audit.read` | | | | | ✓ | ✓ | ✓ |
| `privacy.review` (break-glass, erasure) | | | | | | ✓ | ✓ |
| `data.export` | | | | | | ✓ | ✓ |

**Patient-side permissions** (fixed, not configurable): read own appointments, documents
released to them, messages, own requests; book, cancel and reschedule within the practice's
rules; send messages and requests; fill assigned questionnaires; join own video visits; manage
own proxies and notification preferences. A proxy gets the subset its `proxy_grant.scope` lists.

```ts
// packages/auth/src/permissions.ts  (design; shape from medic-ai packages/auth/src/index.ts)
export const roles = ["physician", "clinical_assistant", "front_desk", "biller",
  "practice_admin", "owner", "privacy_officer"] as const;
type Role = (typeof roles)[number];

const clinical = ["physician", "clinical_assistant"] as const satisfies readonly Role[];
export const permissions = {
  "chart.read": clinical,
  "notes.sign": ["physician"],
  "telehealth.host": clinical,
  // … every row of the table above, nothing else
} as const satisfies Record<string, readonly Role[]>;

export function can(memberRoles: string, key: string) {
  const allowed: readonly string[] | undefined = permissions[key as keyof typeof permissions];
  return allowed !== undefined && memberRoles.split(",").some((r) => allowed.includes(r.trim()));
}
```

### 6.7 Enforcement layers

A request passes six gates; each would stop the request on its own.

| # | Gate | Enforced by | Stops |
|---|---|---|---|
| 1 | **Session** | Better Auth `getSession`; 2FA required for staff | Signed-out users, staff without a second factor |
| 2 | **Membership** | `membership` middleware: the practice id from the header is checked against the caller's Better Auth `member` row **and** an active `staff` row (read as `clinic_directory`) | Another practice's id, a deactivated staff member |
| 3 | **Permission** | `permission(key)` middleware; exactly one per procedure or the procedure is refused at startup | A front desk member calling `notes.sign` |
| 4 | **Rows** | RLS on every table (practice policy + restrictive patient visibility) inside `tenant.tx` | A patient outside the caller's care, in any query, including ones a developer forgets to filter |
| 5 | **Rules** | CHECK constraints and triggers: signed notes immutable, AI suggestion needs a human decision, message "sent" needs approval and a receipt, no overlapping booking | Invalid states, whatever the code does |
| 6 | **Live** | Actor `createConnState` runs gates 1–4 again on every new socket; every action re-runs them through the procedure | A revoked user's next action; their socket stops on the next reconnect (≤ token lifetime) |

Refusals at gates 2–4 write an `auth.refused` audit row from a separate transaction, so the
record survives the rollback (medic-ai `authz/guard.ts`).

### 6.8 Patient portal access and proxies

- A patient user has one `patient_identity`; each practice they attend has its own `patient`
  row; `patient_link` joins them, created by invitation, staff action, or verified matching
  (name + date of birth + KVNR; Cologne phonetics ≥ 0.8, from medic-ai).
- Registration never reveals which field failed to match (medic-ai `portal-session` journey).
- A patient session sets `app.patient_id` and `app.patient_identity_id` and **no** `app.staff_id`;
  the patient-self policies apply only then.
- Only documents with `released_at` set and messages in the patient's own threads are visible.
- **Proxy access** (`proxy_grant`: grantor patient, proxy identity, scope list, start, expiry,
  evidence document): parents of minors, carers. A proxy session acts *as* the patient within
  the scope; every audit row records both identities.

### 6.9 Audit

**What is audited** (from Medplum's coverage and medic-ai's implementation):

| Event | When |
|---|---|
| Every read of patient data | `chart.read`, `documents.read`, search results that include patients (one row per search, listing ids) |
| Every write | in the same transaction as the write; if the audit insert fails, the write rolls back (fault-injected in tests) |
| Every refusal | from a separate transaction after the rollback |
| Sign-in, sign-out, 2FA events, failed sign-ins | from Better Auth hooks |
| Break-glass | opened, each access during it, review outcome |
| Exports and erasure | who, what, legal basis |
| Live connections | actor connect and disconnect for chart, visit and board actors |

**The table** (`audit_event`): `id`, `org_id`, `at`, `actor_user_id`, `actor_staff_id` or
`actor_patient_id`, `on_behalf_of` (proxy), `action`, `patient_id`, `entity`, `entity_id`,
`outcome` (`ok`/`refused`/`failed`), `request_id`, `ip`, `user_agent`, `break_glass_id`,
`detail jsonb` (masked). Insert-only by grant and by trigger, even for the owner (verified in the
prototype: "even the table owner DELETEs audit rows (trigger) → append-only").

**Patient-facing disclosure:** a patient may request who accessed their record
(`audit.disclosure` procedure, served from `audit_event` by `patient_id`), which DSGVO Art. 15
and HIPAA's accounting of disclosures both expect.

**Export to FHIR:** `audit_event` maps to FHIR `AuditEvent` for exchange.

---

## 7. Data model

### 7.1 Conventions (every table)

| Convention | Rule | Why |
|---|---|---|
| Ids | `uuid` v7, branded in TypeScript (`PatientId`, `StaffId`, …) | Sortable, no cross-type mix-ups |
| Tenant column | `org_id uuid NOT NULL` via `orgColumn()`; `orgIsolation()` policy; `FORCE ROW LEVEL SECURITY` | §6.4 |
| Parent keys | every tenant parent has `UNIQUE (org_id, id)`; children reference `(org_id, parent_id)` | Postgres checks foreign keys past RLS; this stops cross-practice references |
| Patient column | every clinical row has `patient_id`, declared with `subject(…)` for erasure | §6.5 visibility, audit, export, erasure |
| Time | `timestamptz` everywhere, read and written as `Temporal.Instant`; local dates (`date`) only for things that are dates (birth date, a clinic day) | No naive timestamps (Somnara stored UTC in `timestamp` without zone) |
| Status | a Postgres `CHECK` listing the values, plus a `status_rule` row per allowed transition, enforced by trigger | Enums only in TypeScript were a medic-ai gap |
| Free text about a patient | `encryptedText()` under the practice keyring, or `subjectEncrypted()` under the patient's keyring when it must be shreddable | §12.3 |
| History | an `AFTER` trigger writes the full row to `record_version` and a masked diff to `record_change` | §7.12 |
| Deletion | clinical rows are never deleted; they move to `entered_in_error` or `cancelled` | §630f BGB; HIPAA amendment rules |
| Codes | `code_system text` + `code text` (+ `display`) columns, never codes buried in JSON | FHIR mapping and search (Somnara buried ICD codes in encrypted JSON) |

### 7.2 Identity (Better Auth, generated)

Generated by Better Auth's migrator from `packages/auth` (the exact DDL for the core,
organization, two-factor and JWT plugins was printed and applied in the prototype: verified,
`research/rivet-clinic/db/better-auth.generated.sql`). Add `passkey` and `emailOTP` (no table;
uses `verification`).

| Table | Key columns | Notes |
|---|---|---|
| `user` | `id`, `name`, `email` unique, `emailVerified`, `twoFactorEnabled`, `kind` | `kind` added via `additionalFields` |
| `session` | `token` unique, `userId`, `expiresAt`, `activeOrganizationId`, `ipAddress`, `userAgent` | |
| `account` | `userId`, `providerId`, `password` (hash) | |
| `verification` | `identifier`, `value`, `expiresAt` | e-mail codes, resets |
| `twoFactor` | `userId`, `secret`, `backupCodes` | |
| `passkey` | `userId`, `publicKey`, `credentialID`, `counter`, `deviceType` | |
| `jwks` | `id`, `publicKey`, `privateKey` | signs the 5-minute identity token for actors |
| `organization` | `id`, `name`, `slug` unique | one practice |
| `member` | `organizationId`, `userId`, `role` | roles from §6.6; read by `clinic_login` with `loginAccess()` |
| `invitation` | `organizationId`, `email`, `role`, `status`, `expiresAt`, `inviterId` | |

### 7.3 Practice and team

| Table | Columns that matter | Constraints / notes |
|---|---|---|
| `practice_profile` | `org_id` (= organization.id), `legal_name`, `parent_org_id` (group), `visibility_mode` (`practice`/`care_team`), `timezone` (IANA), `locale`, `audio_storage_enabled`, `recording_enabled`, jurisdiction fields (`bsnr`, `ik` / `npi`, `tax_id`) | one row per org |
| `site` | `org_id`, `id`, `name`, `address` (encrypted), `timezone`, `bsnr` (DE), `kv_region` (DE) | a practice may have many sites |
| `resource` | `org_id`, `id`, `site_id`, `kind` (`room`/`device`/`chair`), `name`, `active` | schedulable rooms and devices |
| `staff` | `org_id`, `id`, `member_id` unique, `user_id`, `active`, `clinical`, `display_name`, `title`, `specialties text[]`, `lanr` (DE) / `npi` (US), `signature_image_file_id` | §6.4; composite unique `(org_id, id)` |
| `on_duty_shift` | `org_id`, `staff_id`, `period tstzrange`, `role` | routing and escalation |
| `practice_setting` | `org_id`, `key`, `value jsonb`, `updated_by` | typed in code; one row per key |

### 7.4 Patients and access

| Table | Columns that matter | Constraints / notes |
|---|---|---|
| `patient` | `org_id`, `id`, `mrn` (practice number), `given_name`, `family_name`, `birth_date`, `sex_at_birth`, `gender_identity`, `phone`, `email`, `address` (encrypted fields), `language`, `deceased_at`, `identity_state` (`unverified`/`verified`/`merged`), `merged_into_id`, `revision`, `created_by` | `UNIQUE (org_id, mrn)`; names and contacts encrypted under the practice keyring; `revision` bumps on identity changes (medic-ai binds bookings to a revision) |
| `patient_identifier` | `org_id`, `patient_id`, `system` (e.g. `http://fhir.de/sid/gkv/kvid-10`), `value` (encrypted + a keyed hash for lookup), `period` | KVNR, insurance number, MRN from the PVS |
| `coverage` | `org_id`, `patient_id`, `kind` (`gkv`/`pkv`/`self_pay` or US payer), `payer_ik`/`payer_id`, `member_number` (encrypted), `valid tstzrange`, `card_read_at` | FHIR Coverage |
| `related_person` | `org_id`, `patient_id`, `relationship`, `name`, `contact` (encrypted) | emergency contacts, guardians |
| `patient_identity` | `id`, `user_id` (Better Auth), `verified_at`, `method` | **global** (not a tenant table); FORCE RLS: `clinic_app` sees only `id = app.patient_identity_id` |
| `patient_link` | `org_id`, `patient_id`, `patient_identity_id`, `linked_via` (`invitation`/`matching`/`staff`/`sso`), `active` | joins a portal identity to a practice's patient |
| `proxy_grant` | `org_id`, `patient_id`, `proxy_identity_id`, `scope text[]`, `valid tstzrange`, `evidence_document_id`, `granted_by` | §6.8 |
| `care_team_member` | `org_id`, `patient_id`, `staff_id`, `relationship` (`attending`/`primary`/`nursing`/`consulting`/`front_desk`), `started_at`, `ended_at`, `added_by` | `UNIQUE (org_id, patient_id, staff_id) WHERE ended_at IS NULL` |
| `visibility_grant` | `org_id`, `patient_id`, `staff_id`, `reason`, `expires_at`, `granted_by`, `revoked_at` | time-boxed |
| `break_glass_access` | `org_id`, `id`, `patient_id`, `staff_id`, `reason`, `opened_at`, `expires_at`, `reviewed_by`, `review_outcome` | §6.5 |
| `consent` | `org_id`, `patient_id`, `kind` (`treatment`/`telehealth`/`recording`/`data_sharing`/`portal`/`ai_scribe`), `version`, `granted_at`, `withdrawn_at`, `method` (`signed`/`verbal_attested`/`portal`), `document_id`, `recorded_by` | append-only; withdrawal is a column, never a delete |
| `patient_preference` | `org_id`, `patient_id`, `notice_channel`, `quiet_hours`, `locale` | erasable separately (medic-ai) |

### 7.5 Scheduling

Ported from Somnara's `packages/scheduling` schema (itself shaped on cal.com), hardened as its
own assessment recommends.

| Table | Columns that matter | Constraints / notes |
|---|---|---|
| `service` | `org_id`, `id`, `name`, `code_system`/`code` (FHIR serviceType), `duration`, `slot_interval`, `buffer_before`, `buffer_after`, `minimum_notice`, `booking_horizon`, `location_kind` (`in_person`/`video`/`hybrid`/`phone`), `requires_confirmation`, `patient_bookable`, `pre_visit_form_id`, `limits jsonb` (per day/week/month), `encounter_template_id` | cal.com's EventType + Somnara's `appointmentType`, `locationType`, `preConsultGate` |
| `service_host` | `org_id`, `service_id`, `staff_id`, `is_fixed`, `priority`, `weight` | collective and round-robin (Somnara `hosts.ts`) |
| `service_resource` | `org_id`, `service_id`, `resource_kind`, `count` | e.g. needs one exam room |
| `schedule` | `org_id`, `id`, `owner_kind` (`staff`/`resource`/`site`), `owner_id`, `timezone`, `is_default` | |
| `availability_rule` | `org_id`, `schedule_id`, `weekday` 0–6, `start_time`, `end_time`, `valid daterange` | |
| `date_override` | `org_id`, `schedule_id`, `date`, `available`, `start_time`, `end_time` | |
| `time_off` | `org_id`, `staff_id`, `period tstzrange`, `reason`, `substitute_staff_id` | Somnara's out-of-office with redirect |
| `appointment` | `org_id`, `id`, `service_id`, `patient_id`, `site_id`, `period tstzrange`, `status`, `location_kind`, `reason` (encrypted), `booked_by_kind` (`staff`/`patient`/`system`), `booked_by`, `idempotency_key` unique, `rescheduled_from_id`, `cancelled_at`, `cancel_reason` (encrypted), `cancelled_by`, `notification_epoch`, `pvs_external_id` | statuses = FHIR `Appointment.status`: `proposed`/`pending`/`booked`/`arrived`/`fulfilled`/`cancelled`/`noshow`/`entered-in-error`/`checked-in`/`waitlist` |
| `appointment_participant` | `org_id`, `appointment_id`, `kind` (`staff`/`resource`/`patient`/`related_person`), `ref_id`, `required`, `status` (`accepted`/`declined`/`tentative`/`needs-action`), `period tstzrange` (copied from the appointment), `blocks` (false when cancelled) | **`EXCLUDE USING gist (ref_id WITH =, period WITH &&) WHERE (blocks)`**: no person or room double-booked across all sites (verified in the prototype: "book alice 09:15 at SOUTH … → slot_taken") |
| `slot_hold` | `org_id`, `id`, `service_id`, `staff_id`, `period`, `held_for` (session or patient), `expires_at` | participates in the exclusion via a participant row with `blocks` until expiry; a sweep or actor timer releases it |
| `booking_operation` | `org_id`, `id`, `idempotency_key`, `intent jsonb`, `state` (`prepared`/`external_pending`/`confirmed`/`rejected`/`cancelled`), `appointment_id`, `external_reference` | medic-ai's durable booking intent; makes a lost reply recoverable |
| `reschedule_request` | `org_id`, `appointment_id`, `requested_by`, `preferred jsonb`, `state`, `decided_by` | a real table (Somnara stored this inside encrypted JSON) |
| `waitlist_entry` | `org_id`, `patient_id`, `service_id`, `preferred jsonb`, `priority`, `state` | |
| `calendar_connection` | `org_id`, `staff_id`, `provider` (`google`/`microsoft`), tokens (encrypted), `read_busy`, `write_events`, `write_detail` (`none`/`busy_only`) | external calendars get **busy blocks only**, never patient names, unless the provider is covered by a processor contract |
| `external_busy` | `org_id`, `staff_id`, `period`, `source_event_id` | mirrors external busy time for slot computation |

### 7.6 Encounters and telehealth

| Table | Columns that matter | Constraints / notes |
|---|---|---|
| `encounter` | `org_id`, `id`, `patient_id`, `appointment_id`, `class` (`AMB`/`VR` virtual/`HH` home), `status` (`planned`/`arrived`/`triaged`/`in-progress`/`onleave`/`finished`/`cancelled`/`entered-in-error`), `period tstzrange`, `site_id`, `reason_code_system`/`reason_code`, `template_id` | FHIR Encounter; created at check-in or when the video visit starts (Somnara had no encounter; the booking doubled as one) |
| `encounter_participant` | `org_id`, `encounter_id`, `staff_id`, `role` (`attending`/`assistant`/`interpreter`), `period` | |
| `encounter_template` | `org_id`, `id`, `name`, `steps jsonb` (forms, orders, checks), `default_note_template_id` | Medplum's PlanDefinition idea, kept simple |
| `video_visit` | `org_id`, `id`, `appointment_id`, `encounter_id`, `room_name` (opaque), `mode` (`e2ee`/`recorded`), `provider` (`livekit`/`certified_sdk`), `status` (`scheduled`/`lobby_open`/`in_call`/`ended`/`no_show`), `opened_at`, `ended_at` | one per video appointment |
| `video_session_event` | `org_id`, `video_visit_id`, `livekit_event_id` unique, `event`, `participant_identity`, `at`, `raw jsonb` | the session log (KBV *Verbindungsnachweis*, kept 3 months then deleted by retention) |
| `video_admission` | `org_id`, `video_visit_id`, `participant_identity`, `kind` (`patient`/`proxy`/`guest`/`interpreter`), `waiting_since`, `device_check_passed_at`, `admitted_at`, `admitted_by`, `denied_at`, `denied_by` | who waited, who let them in |
| `recording` | `org_id`, `id`, `video_visit_id`, `egress_id`, `file_id`, `status`, `duration`, `consent_ids uuid[]`, `retain_until` | only when `mode = recorded` and every party consented |

### 7.7 Clinical record

Every table: `org_id`, `id`, `patient_id`, `encounter_id` (nullable), `recorded_by`,
`recorded_at`, `status`, `version`, plus `source` (`staff`/`patient`/`device`/`import`/`ai_accepted`)
and `suggestion_id` when it came from an accepted AI suggestion.

| Table | Specific columns | FHIR |
|---|---|---|
| `condition` | `code_system` (ICD-10-GM/ICD-10-CM/SNOMED), `code`, `display`, `certainty` (DE: `G`/`V`/`A`/`Z`), `clinical_status`, `onset`, `abatement`, `note` (encrypted) | Condition |
| `allergy` | `substance` (+ code), `reaction`, `severity`, `criticality`, `status` | AllergyIntolerance |
| `medication_statement` | `medication_code_system` (PZN/RxNorm/ATC), `code`, `display`, `dose_text`, `period`, `status` | MedicationStatement |
| `observation` | `category` (`vital-signs`/`laboratory`/`survey`), `code_system` (LOINC), `code`, `value_quantity`, `unit` (UCUM), `value_text`, `interpretation`, `effective_at` | Observation |
| `immunization` | `vaccine_code`, `lot`, `occurrence_at`, `site`, `status` | Immunization |
| `procedure` | `code_system`, `code`, `performed_at`, `performer_staff_id`, `status` | Procedure |
| `clinical_note` | `kind` (`progress`/`soap`/`letter`/`findings`/`telehealth`), `title`, `body` (encrypted, structured sections jsonb), `status` (`draft`/`final`/`signed`/`entered_in_error`), `signed_by`, `signed_at`, `amends_id`, `template_id` | Composition / DocumentReference; **trigger: a `signed` row can never change**; a correction is a new note with `amends_id` (verified in the prototype) |
| `note_draft` | `org_id`, `encounter_id`, `staff_id`, `body` (encrypted), `updated_at`, `base_version` | the autosaved draft behind the `noteDraft` actor; deleted when the note is signed |
| `document` | `category` (`letter`/`lab_report`/`imaging`/`certificate`/`consent`/`upload`/`other`), `title`, `file_id`, `status` (`draft`/`approved`/`sent`), `approved_by`, `patient_visible`, `released_at`, `released_by` | DocumentReference |
| `file` | `org_id`, `id`, `storage_key` (= `org/<org>/<id>`), `content_type`, `bytes` ≤ 25 MiB, `sha256`, `uploaded_by_kind`, `uploaded_by`, `scanned_at`, `scan_result` | medic-ai `attachment` CHECKs |
| `questionnaire` | `org_id` (nullable: shipped forms via `sharedRows()`), `id`, `name`, `version`, `definition jsonb` (FHIR Questionnaire, validated by `@medplum/core`), `status` | Questionnaire |
| `questionnaire_response` | `questionnaire_id`, `questionnaire_version`, `answers jsonb` (encrypted), `status` (`in-progress`/`completed`/`amended`), `submitted_by_kind`, `appointment_id` | QuestionnaireResponse; gates video join when the service requires it (Somnara) |
| `care_plan` | `title`, `period`, `status`, `goals jsonb` | CarePlan |
| `recall` | `due_on`, `precision` (`day`/`month`), `reason`, `source` (`manual`/`cohort`), `status` | from medic-ai |

### 7.8 Orders and results

| Table | Columns that matter | FHIR / notes |
|---|---|---|
| `medication_request` | `medication_code_system`/`code`/`display`, `dose_text`, `quantity`, `refills`, `status` (`draft`/`checked`/`queued_for_signature`/`signed`/`sent`/`cancelled`/`entered_in_error`), `checked_by`, `approved_by`, `signature_task_id`, `external_id` (e.g. E-Rezept id) | MedicationRequest; `CHECK (status <> 'sent' OR approved_by IS NOT NULL)` |
| `sick_note` (DE: eAU) | `period daterange`, `diagnosis_codes`, `status`, `signature_task_id` | jurisdiction-de |
| `referral` | `to_specialty`, `to_practitioner` (free or directory), `reason`, `urgency`, `status`, `document_id` | ServiceRequest (category referral) |
| `service_request` | `category` (`laboratory`/`imaging`/`therapy`), `code_system`/`code`, `priority`, `status`, `performer`, `specimen jsonb` | ServiceRequest |
| `diagnostic_report` | `service_request_id`, `category`, `code`, `status`, `issued_at`, `conclusion` (encrypted), `document_id`, `result_observation_ids uuid[]` | DiagnosticReport |
| `signature_task` | `org_id`, `id`, `subject_kind` (`medication_request`/`sick_note`/`referral`/`letter`), `subject_id`, `signer_staff_id`, `system` (`pvs`/`ti`/`erx_vendor`), `state` (`queued`/`signed`/`rejected`/`failed`), `external_id`, `decided_at` | medic-ai `pvs_signature_task`: the PVS (or eRx vendor) signs, we record the outcome |

### 7.9 Communication and requests

| Table | Columns that matter | Notes |
|---|---|---|
| `thread` | `org_id`, `id`, `patient_id`, `channel` (`portal`/`sms`/`email`/`kim`/`fax`), `subject`, `partner` (for KIM/fax), `status` (`open`/`closed`), `assigned_staff_id` | FHIR Communication thread (topic header) |
| `message` | `org_id`, `thread_id`, `sender_kind` (`staff`/`patient`/`proxy`/`system`/`partner`), `sender_id`, `body` (encrypted), `attachments uuid[]`, `approval_state` (`draft`/`approved`), `approved_by`, `delivery_state` (`pending`/`sent`/`uncertain`/`failed`), `external_id`, `sent_at` | `CHECK (delivery_state <> 'sent' OR (approval_state = 'approved' AND approved_by IS NOT NULL))` (medic-ai) |
| `request` | `org_id`, `id`, `patient_id`, `type` (`repeat_prescription`/`sick_note`/`appointment`/`callback`/`referral`/`question`/`results`), `channel`, `status` (`new`/`in_progress`/`waiting_doctor`/`done`/`rejected`), `payload jsonb` (typed per type, encrypted), `assignee_staff_id`, `queue_id`, `respond_by`, `escalate_at`, `patient_revision` | the inbox; medic-ai's core object |
| `request_note` | `org_id`, `request_id`, `author_staff_id`, `body` (encrypted), `mentions uuid[]` | |
| `queue` | `org_id`, `id`, `name`, `respond_within`, `escalate_within`, `members uuid[]` | routing (medic-ai L1–L4, without the phone parts) |
| `task` | `org_id`, `id`, `patient_id` (nullable), `encounter_id`, `kind`, `title`, `owner_staff_id`, `due_at`, `status` (`requested`/`ready`/`in-progress`/`completed`/`cancelled`), `focus_kind`/`focus_id` | FHIR Task |
| `item_read` | `org_id`, `staff_id`, `entity`, `entity_id`, `read_at` | per-person read state |

### 7.10 AI suggestions

From medic-ai, unchanged in substance.

| Table | Columns that matter | Constraints |
|---|---|---|
| `suggestion` | `org_id`, `id`, `patient_id`, `encounter_id`, `kind` (`fact`/`note_section`/`condition`/`billing_code`/`order`/`reply_draft`/`recall`), `proposal jsonb` (encrypted), `model`, `model_version`, `state` (`suggested`/`accepted`/`rejected`/`edited`), `decided_by`, `decided_at`, `reason`, `clinical_kind`/`clinical_id` (the row created on acceptance) | `CHECK (state = 'suggested' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL))`, `CHECK (state <> 'rejected' OR length(trim(reason)) > 0)` |
| `suggestion_source` | `org_id`, `suggestion_id`, `kind` (`transcript`/`document`/`chart`/`guideline`), `ref_id`, `span` | becomes FHIR Provenance |
| `transcript_segment` | `org_id`, `encounter_id`, `video_visit_id`, `speaker` (`staff`/`patient`/`unknown`), `start_ms`, `end_ms`, `text` (encrypted) | only with `consent.kind = 'ai_scribe'`; `audio_storage_enabled` guard trigger (medic-ai) for any stored audio |

A clinical row (`condition`, `medication_request`, `charge_item`, …) created from AI output exists
**only after** a person accepts the suggestion; a rejected suggestion stays rejected with its
reason (medic-ai's rule; also the EU AI Act Art. 14 human-oversight evidence).

### 7.11 Billing

| Table | Columns that matter | Notes |
|---|---|---|
| `charge_item` | `org_id`, `patient_id`, `encounter_id`, `code_system` (`EBM`/`GOAE`/`CPT`/`HCPCS`), `code`, `quantity`, `factor` (GOÄ), `status` (`proposed`/`reviewed`/`handed_over`/`billed`/`void`), `reviewed_by`, `suggestion_id` | FHIR ChargeItem; no price columns for GKV (the PVS prices); medic-ai rule "no € or point values" in the clinical UI |
| `billing_handover` | `org_id`, `id`, `period`, `target` (`pvs`/`clearinghouse`), `state`, `item_ids uuid[]`, `artefact_id`, `receipt` | DE: hand to the PVS; US: claim via Candid/Stedi |
| `invoice` | `org_id`, `id`, `patient_id`, `kind` (`private`/`self_pay`), `number`, `items jsonb`, `total`, `currency`, `status`, `file_id` | PKV/GOÄ and self-pay; payments via a PSP later |

### 7.12 Integrations, jobs, live, governance

| Table | Columns that matter | Notes |
|---|---|---|
| `job_outbox` | `org_id`, `id`, `kind`, `key` (idempotency, `UNIQUE (org_id, key)`), `payload jsonb`, `state` (`pending`/`running`/`retry`/`uncertain`/`completed`/`failed`), `attempts`, `lease_token`, `lease_until`, `next_at`, `actor_staff_id`, `last_error` (redacted) | medic-ai; claim/settle only through `clinic_claim_job`/`clinic_settle_job` (SECURITY DEFINER, granted to `clinic_jobs`) |
| `integration_artefact` | `org_id`, `job_id`, `direction`, `bytes bytea`, `sha256`, `content_type`, `at` | exact bytes exchanged with partners |
| `inbound_event` | `org_id`, `system`, `external_id`, `received_at`, `payload_sha256`, `processed_at` | `UNIQUE (system, external_id)`: webhooks applied once |
| `integration` | `org_id`, `system` (`pvs`/`kim`/`sms`/`email`/`calendar`/`livekit`/`lab`), `state`, `config jsonb` (secrets by reference only), `health` | |
| `change_event` | `org_id`, `seq bigint` (per org, gap-free via a counter row), `entity`, `entity_id`, `patient_id`, `version`, `op` (`insert`/`update`/`delete`), `at` | the change feed ([§8.5](#85-the-change-feed)); kept 24 h |
| `audit_event` | §6.9 | insert-only |
| `record_version` | `org_id`, `entity`, `entity_id`, `version`, `row jsonb` (encrypted columns stay ciphertext), `op`, `at`, `actor` | insert-only; retention 10 years |
| `record_change` | `org_id`, `entity`, `entity_id`, `version`, `fields jsonb` (masked diff), `audit_event_id` | |
| `status_rule` | `entity`, `from_status`, `to_status`, `roles text[]` | generated from the TypeScript transition table; triggers reject anything else |
| `status_transition` | `org_id`, `entity`, `entity_id`, `from_status`, `to_status`, `actor`, `reason`, `at` | |
| `erasure_request` | `org_id`, `patient_id`, `requested_at`, `state` (`retention_deferred`/`optional_data_erased`/`completed`), `retain_until`, `legal_hold` | trigger refuses `retain_until` before the latest clinical record + 10 years (medic-ai, §630f) |

### 7.13 Core DDL, written out

The tables everything else depends on, as SQL (design; the Drizzle declarations generate this
plus the drizzle-tenancy policies).

```sql
CREATE TABLE patient (
  org_id         uuid NOT NULL REFERENCES practice_profile (org_id),
  id             uuid NOT NULL DEFAULT uuidv7(),
  mrn            text NOT NULL,
  given_name     text NOT NULL,         -- ciphertext (encryptedText)
  family_name    text NOT NULL,         -- ciphertext
  name_search    text NOT NULL,         -- keyed hash tokens for lookup, never the name
  birth_date     date NOT NULL,
  sex_at_birth   text CHECK (sex_at_birth IN ('female','male','other','unknown')),
  identity_state text NOT NULL DEFAULT 'unverified'
                 CHECK (identity_state IN ('unverified','verified','merged')),
  merged_into_id uuid,
  revision       integer NOT NULL DEFAULT 1,
  created_by     uuid NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (org_id, id),
  UNIQUE (org_id, mrn),
  FOREIGN KEY (org_id, merged_into_id) REFERENCES patient (org_id, id),
  FOREIGN KEY (org_id, created_by) REFERENCES staff (org_id, id)
);

CREATE TABLE encounter (
  org_id          uuid NOT NULL,
  id              uuid NOT NULL DEFAULT uuidv7(),
  patient_id      uuid NOT NULL,
  appointment_id  uuid,
  class           text NOT NULL CHECK (class IN ('AMB','VR','HH','EMER')),
  status          text NOT NULL CHECK (status IN ('planned','arrived','triaged','in-progress',
                                                  'onleave','finished','cancelled','entered-in-error')),
  period          tstzrange,
  site_id         uuid,
  PRIMARY KEY (id),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, patient_id)     REFERENCES patient (org_id, id),
  FOREIGN KEY (org_id, appointment_id) REFERENCES appointment (org_id, id),
  FOREIGN KEY (org_id, site_id)        REFERENCES site (org_id, id)
);

CREATE TABLE clinical_note (
  org_id       uuid NOT NULL,
  id           uuid NOT NULL DEFAULT uuidv7(),
  patient_id   uuid NOT NULL,
  encounter_id uuid,
  kind         text NOT NULL CHECK (kind IN ('progress','soap','letter','findings','telehealth')),
  body         text NOT NULL,           -- ciphertext of the structured note
  status       text NOT NULL CHECK (status IN ('final','signed','entered_in_error')),
  signed_by    uuid,
  signed_at    timestamptz,
  amends_id    uuid,
  recorded_by  uuid NOT NULL,
  recorded_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, patient_id)   REFERENCES patient (org_id, id),
  FOREIGN KEY (org_id, encounter_id) REFERENCES encounter (org_id, id),
  FOREIGN KEY (org_id, amends_id)    REFERENCES clinical_note (org_id, id),
  FOREIGN KEY (org_id, signed_by)    REFERENCES staff (org_id, id),
  CHECK (status <> 'signed' OR (signed_by IS NOT NULL AND signed_at IS NOT NULL))
);
-- a signed note never changes; the only allowed update is marking a non-signed note in error
CREATE TRIGGER clinical_note_immutable BEFORE UPDATE OR DELETE ON clinical_note
  FOR EACH ROW EXECUTE FUNCTION clinic_reject_signed_change();

CREATE TABLE appointment (
  org_id           uuid NOT NULL,
  id               uuid NOT NULL DEFAULT uuidv7(),
  service_id       uuid NOT NULL,
  patient_id       uuid NOT NULL,
  site_id          uuid,
  period           tstzrange NOT NULL CHECK (NOT isempty(period) AND lower_inc(period) AND NOT upper_inc(period)),
  status           text NOT NULL CHECK (status IN ('proposed','pending','booked','arrived','checked-in',
                                                   'fulfilled','cancelled','noshow','entered-in-error','waitlist')),
  location_kind    text NOT NULL CHECK (location_kind IN ('in_person','video','phone')),
  idempotency_key  text NOT NULL,
  rescheduled_from_id uuid,
  notification_epoch integer NOT NULL DEFAULT 0,
  booked_by_kind   text NOT NULL CHECK (booked_by_kind IN ('staff','patient','system')),
  booked_by        uuid NOT NULL,
  PRIMARY KEY (id),
  UNIQUE (org_id, id),
  UNIQUE (org_id, idempotency_key),
  FOREIGN KEY (org_id, patient_id) REFERENCES patient (org_id, id),
  FOREIGN KEY (org_id, service_id) REFERENCES service (org_id, id),
  FOREIGN KEY (org_id, rescheduled_from_id) REFERENCES appointment (org_id, id)
);

CREATE TABLE appointment_participant (
  org_id         uuid NOT NULL,
  appointment_id uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('staff','resource','patient','related_person')),
  ref_id         uuid NOT NULL,
  required       boolean NOT NULL DEFAULT true,
  status         text NOT NULL DEFAULT 'accepted',
  period         tstzrange NOT NULL,
  blocks         boolean NOT NULL DEFAULT true,
  PRIMARY KEY (org_id, appointment_id, kind, ref_id),
  FOREIGN KEY (org_id, appointment_id) REFERENCES appointment (org_id, id),
  -- the database itself refuses a double booking of any person or room, at any site
  EXCLUDE USING gist (ref_id WITH =, period WITH &&) WHERE (blocks)
);
```

The trigger `appointment_sync_participants` copies `period` to participants and sets
`blocks = false` when the appointment becomes `cancelled`, `noshow` or `entered-in-error`.

---

## 8. Backend

### 8.1 The request pipeline

Every procedure runs through the same chain (carried from medic-ai `apps/server/src/rpc.ts`):

```ts
// packages/procedures/src/base.ts  (design)
const base = os.$context<{ headers: Headers; requestId: string; clock: Clock }>();

export const staffProcedure = base
  .use(boundary)        // TaggedError → typed ORPCError, localised per caller; refusals buffered
  .use(session)         // Better Auth session; staff must have twoFactorEnabled
  .use(membership)      // x-practice-id header → active member + staff row (clinic_directory)
  .use(tenantScope)     // tenancy.tenant(orgId).tx(db => next({ db })) with app.staff_id etc.
  .use(declaredPermission); // exactly one permission(key) per procedure, or refuse

export const patientProcedure = base.use(boundary).use(patientSession).use(patientScope);
export const publicProcedure  = base.use(boundary).use(publicRateLimit);

// a procedure: one permission, one transaction, one audit row, data out
export const updateAllergy = staffProcedure
  .use(permission("chart.write"))
  .input(UpdateAllergy)
  .handler(async ({ input, context: { db, staff, clock } }) => {
    const row = await allergies.update(db, input, staff.id, clock.now());   // WHERE version = $expected
    await audit(db, { action: "allergy.update", patientId: row.patientId, entity: "allergy", entityId: row.id });
    await changeFeed(db, { entity: "allergy", id: row.id, patientId: row.patientId, version: row.version });
    return row;                                                               // plain data
  });
```

Procedures return plain data (list/get/create/update/delete), not handles. Errors are values in
the domain layer (`better-result`) and typed `ORPCError`s at the wire; the wire code is the
`TaggedError` tag (`chart.conflict`, `auth.forbidden`, `scheduling.slot_taken`).

### 8.2 Procedure catalogue

Grouped by module; each line is `name — permission — what it returns`. Writes also emit an audit
row and a change event; reads of patient data emit an audit row.

**practice**
- `practice.get — practice.read — profile, sites, resources, settings`
- `practice.update`, `sites.create/update`, `resources.create/update`, `settings.update — practice.manage`

**team**
- `team.list — practice.read`; `team.invite`, `team.updateRoles`, `team.deactivate`, `team.reactivate — team.manage` (last-admin guard)
- `staff.updateProfile — team.manage` (LANR, specialties); `staff.me — any member`

**patients**
- `patients.search — patients.read — page of matches (name hash, DOB, identifier)`
- `patients.get — patients.read — demographics, identifiers, coverage`
- `patients.create`, `patients.update — patients.register` (bumps `revision` on identity fields)
- `patients.merge — patients.merge`; `patients.invitePortal — patients.register`
- `coverage.upsert — patients.register`; `relatedPersons.upsert — patients.register`

**access**
- `careTeam.list — chart.read`; `careTeam.add`, `careTeam.end — access.grant`
- `grants.create`, `grants.revoke — access.grant`
- `breakGlass.open — access.break_glass — a break-glass id (60 min)`; `breakGlass.review — privacy.review`
- `consents.record`, `consents.withdraw — chart.write` (patient-side: `portal.consents.*`)

**scheduling**
- `services.list — scheduling.read`; `services.create/update`, `schedules.*`, `availability.*`, `timeOff.* — scheduling.configure`
- `slots.find — scheduling.read — free slots (computeSlots over availability, busy, holds, limits)`
- `holds.create`, `holds.release — scheduling.book`
- `appointments.book — scheduling.book — appointment` (idempotency key required; exclusion constraint decides races)
- `appointments.reschedule — scheduling.book — new appointment linked by rescheduled_from_id` (re-runs the slot check)
- `appointments.cancel`, `appointments.markNoShow — scheduling.book`
- `appointments.listDay — scheduling.read — a site's day`; `appointments.listForPatient — scheduling.read`
- `waitlist.*`, `rescheduleRequests.decide — scheduling.book`

**frontdesk**
- `frontdesk.checkIn — frontdesk.check_in — encounter (arrived)`; `frontdesk.board — scheduling.read — today's arrivals and waiting`

**encounters**
- `encounters.start`, `encounters.finish`, `encounters.get — chart.read/chart.write`
- `encounters.addParticipant — chart.write`

**chart**
- `chart.summary — chart.read — problems, allergies, meds, recent vitals, alerts`
- `conditions.*`, `allergies.*`, `medicationStatements.*`, `observations.*`, `immunizations.*`, `procedures.* — chart.write` (each `update` is version-checked: `chart.conflict` with the current version)
- `history.list — chart.read — record_version entries for one row`

**notes**
- `notes.saveDraft — notes.draft` (called by the `noteDraft` actor)
- `notes.finalize — notes.draft`; `notes.sign — notes.sign — signed note (immutable)`
- `notes.amend — notes.sign — new note with amends_id`; `notes.list — chart.read`
- `suggestions.list — chart.read`; `suggestions.decide — suggestions.decide` (accept creates the clinical row in the same transaction)

**orders**
- `prescriptions.draft`, `prescriptions.check — orders.draft`; `prescriptions.sign — orders.sign — signature task queued to the PVS`
- `sickNotes.*`, `referrals.*`, `labOrders.* — orders.draft / orders.sign`
- `results.list`, `results.get — chart.read`; `results.acknowledge — chart.write`

**documents**
- `documents.list`, `documents.get — documents.read`
- `files.requestUpload — documents.read — signed POST (type and size bound)`; `files.confirmUpload`
- `documents.approve`, `documents.release — documents.release`
- `letters.render — notes.draft — PDF from a template`

**messages**
- `threads.list`, `threads.get — messages.draft`
- `messages.draft — messages.draft`; `messages.approve — messages.approve` (enqueues delivery)
- `messages.retry — messages.approve` (only from `failed`; `uncertain` needs reconciliation first)

**requests**
- `requests.list`, `requests.get — requests.act`; `requests.assign`, `requests.setStatus — requests.act`
- `requests.handToDoctor — requests.act`; `requests.decide — requests.decide` (doctor-only outcomes)
- `requestNotes.add — requests.act`; `queues.* — practice.manage`

**tasks**: `tasks.list/create/update/complete — requests.act`; `recalls.* — chart.write`

**forms**: `questionnaires.list/get — practice.read`; `questionnaires.create/publish — forms.manage`; `questionnaires.assign — chart.write`; `responses.get — chart.read`

**telehealth**
- `videoVisits.get — telehealth.host`; `videoVisits.grant — telehealth.host` (staff) — Rivet token + identity token for the `visitRoom` actor
- `videoVisits.consentRecording — telehealth.record`; `recordings.list/get — chart.read`

**billing**: `charges.list — billing.review`; `charges.review — billing.review`; `handovers.create — billing.handover`; `invoices.* — billing.handover`

**audit**: `audit.list — audit.read`; `audit.forPatient — audit.read`; `audit.export — data.export`

**admin**: `integrations.list/configure/pause/resume — integrations.manage`; `exports.patient — data.export` (FHIR Bundle); `erasure.request`, `erasure.review — privacy.review`

**live** (grant routes, plain HTTP like the prototype): `POST /api/live/{board,chart,day,visit,note}` — checks the same permission as the actor's connect rule, then returns `{ actorId, rivetToken, identityToken }`.

**portal** (patient procedures, scope from the patient session)
- `portal.me`, `portal.practices — linked practices`
- `portal.appointments.list/get`, `portal.slots.find`, `portal.appointments.book/cancel/requestReschedule`
- `portal.documents.list/get` (released only), `portal.messages.list/send`, `portal.requests.create/list`
- `portal.forms.list/submit`, `portal.consents.list/grant/withdraw`
- `portal.videoVisits.grant` — tokens for the patient's own visit
- `portal.proxies.list/invite/revoke`, `portal.preferences.update`, `portal.accessLog — own audit disclosure`

**public**: `public.practice — published profile`, `public.slots.find`, `public.bookingStart` (anonymous hold with a CAPTCHA), `public.register`

### 8.3 How an actor talks to the database

Actors never hold a database connection of their own: every actor action calls a procedure
**as the connected user**, through oRPC's server-side client with the user's context. That keeps
one place for permission, RLS, audit and change events. The caller identity comes from
`createConnState` (a verified Better Auth JWT, §10.2); the server-side client passes it in a
context field that only in-process callers can set, never an HTTP header, and the `membership`
and `tenantScope` middlewares treat it exactly like a session.

```ts
// packages/actors/src/call.ts  (design)
export function asCaller(conn: { userId: string; orgId: string; staffId: string }) {
  return createRouterClient(router, { context: { asUser: conn, clock: systemClock } });
}
// in an action:  const row = await asCaller(c.conn.state).allergies.update(input);
```

### 8.4 Actor catalog

Seven actors. Each row: key, who may connect, what it keeps in memory, actions, events, timers.
None keeps clinical data in actor storage beyond the current session (drafts go to Postgres).

| Actor | Key | Connect rule (same as its grant route) | Keeps | Actions | Events | Timers |
|---|---|---|---|---|---|---|
| `practiceBoard` | `[orgId]` | active staff of the practice | presence (who views which list/item), last `seq` relayed | `catchUp(sinceSeq)`, `setFocus(item)` | `changed {entity, id, version, seq}` (ids only), `presence` | none |
| `patientChart` | `[orgId, patientId]` | `chart.read` + visibility (§6.5) | viewers, soft edit locks per section | `catchUp(sinceSeq)`, `lock(section)`, `unlock(section)`; writes call `chart.*` procedures | `changed` with the committed row (viewers are authorized), `viewers`, `locked` | lock expiry (2 min idle) |
| `clinicDay` | `[orgId, siteId, date]` | `scheduling.read` | presence, waiting-room order | `catchUp`, `callIn(appointmentId)` | `changed` (appointments, arrivals), `calledIn` | none |
| `visitRoom` | `[orgId, appointmentId]` | the appointment's patient/proxy/guests, or staff with `telehealth.host` and visibility | lobby list, admitted set, phase, per-visit E2EE key (memory only) | `join`, `deviceCheckPassed`, `admit`, `deny`, `startRecording`, `end`, `recordLiveKitEvent` | `waiting`, `admitted`, `denied`, `phase`, `ended` | open lobby T−10 min, no-show T+15 min, auto-close end+120 min |
| `noteDraft` | `[orgId, encounterId]` | `notes.draft` + visibility | the draft body (debounced to `note_draft` every 2 s and on disconnect), editors' cursors, scribe stream position | `edit(ops)`, `acceptSuggestion(id)`, `finalize()` | `draft`, `suggestion`, `editors` | flush timer |
| `requestQueue` | `[orgId, queueId]` | `requests.act` | claims ("Anna is on it") | `claim(requestId)`, `release` | `changed`, `claimed` | escalation deadlines per request (from `escalate_at`) |
| `portalSession` | `[patientIdentityId]` | the patient or an active proxy | — | `catchUp(sinceSeq)` | `changed` for own appointments, messages, documents released, requests | none |

The `visitRoom` actor (design; LiveKit calls checked against `livekit-server-sdk` 2.19.2 `.d.ts`,
RivetKit calls against 2.3.31 examples):

```ts
// packages/actors/src/visit-room.ts  (design)
import { actor, event, UserError } from "rivetkit";
import { AccessToken, RoomServiceClient } from "livekit-server-sdk";

// updateParticipant replaces every permission field, so always send all of them
const ADMITTED = { canPublish: true, canSubscribe: true, canPublishData: true, hidden: false,
  recorder: false, canUpdateMetadata: false, agent: false, canSubscribeMetrics: false,
  canManageAgentSession: false, canPublishSources: [] };

export const visitRoom = actor({
  options: { name: "Video visit" },
  events: {
    waiting: event<{ identity: string; since: string }>(),
    admitted: event<{ identity: string; e2eeKey?: Uint8Array }>(),   // key only in the direct send
    phase: event<{ phase: "scheduled" | "lobby_open" | "in_call" | "ended" }>(),
  },
  createVars: () => ({ e2eeKey: crypto.getRandomValues(new Uint8Array(32)) }),   // never persisted
  createConnState: async (c, params: { identityToken: string }) => {
    const [orgId, appointmentId] = c.key;
    const caller = await identify(params.identityToken, orgId);                    // Better Auth JWT
    const role = await asCaller(caller).videoVisits.role({ appointmentId });       // host | patient | proxy | guest
    return { ...caller, role, identity: `${role}:${crypto.randomUUID()}` };        // one identity per device
  },
  actions: {
    join: async (c) => {
      const v = await asCaller(c.conn.state).videoVisits.open({ appointmentId: c.key[1] });
      const host = c.conn.state.role === "host";
      const token = new AccessToken(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET,
        { identity: c.conn.state.identity, ttl: "10m", attributes: { role: c.conn.state.role } });
      token.addGrant(host
        ? { roomJoin: true, room: v.roomName, canPublish: true, canSubscribe: true, canPublishData: true }
        : { roomJoin: true, room: v.roomName, canPublish: false, canSubscribe: false,
            canPublishData: false, hidden: true });                                // waits, sees nothing
      if (!host) c.broadcast("waiting", { identity: c.conn.state.identity, since: Temporal.Now.instant().toString() });
      return { serverUrl: env.LIVEKIT_URL, token: await token.toJwt(),
               e2eeKey: v.mode === "e2ee" && host ? c.vars.e2eeKey : undefined };  // patient gets it on admit
    },
    admit: async (c, identity: string) => {
      if (c.conn.state.role !== "host") throw new UserError("Only the clinician admits", { code: "forbidden" });
      const v = await asCaller(c.conn.state).videoVisits.admit({ appointmentId: c.key[1], identity });  // audited
      await rooms.updateParticipant(v.roomName, identity, { permission: ADMITTED, attributes: { admitted: "true" } });
      for (const conn of c.conns.values()) {
        if (conn.state.identity === identity) conn.send("admitted", { identity, e2eeKey: v.mode === "e2ee" ? c.vars.e2eeKey : undefined });
      }
      c.broadcast("admitted", { identity });
    },
    // deny, startRecording (requires consent ids for every party), end, recordLiveKitEvent: see §10.4
  },
});
```

### 8.5 The change feed

The prototype's weakness was that events sent while a socket was down are lost. The change feed
fixes it, and also carries writes made outside the actors (portal, webhooks, the worker).

1. **In the write transaction**, `changeFeed(db, …)` inserts a `change_event` row with the next
   `seq` for the practice (a per-org counter row, `UPDATE … RETURNING seq + 1`, so `seq` is gap-free
   and ordered by commit within the practice) and calls `pg_notify('change', '<org>:<seq>')`.
   Postgres delivers notifications **only on commit**, so a rolled-back write is never announced.
2. **The relay** (in `worker`) `LISTEN`s, reads the committed rows by `(org_id, seq)` as
   `clinic_jobs`, and calls the right actors: `practiceBoard[org].publish(ids)`, and
   `patientChart[org, patient].publish(...)` when `patient_id` is set, `clinicDay[...]` for
   appointments, `portalSession[identity]` for rows a patient can see.
3. **Actors broadcast** ids (board, portal) or the committed row (chart, where every viewer
   already passed visibility on connect).
4. **Clients remember the last `seq`**. On reconnect they call `catchUp(sinceSeq)`; the actor
   reads `change_event` after that `seq` **through a procedure as that user**, so RLS decides
   what the user may learn. If the gap is older than the 24-hour retention, the client reloads.
5. If the relay was down, it resumes from the last `seq` it relayed per practice; nothing is lost
   because `change_event` is the source, `NOTIFY` only the doorbell.

This is the same contract TanStack DB expects from a sync source (`begin`/`write`/`commit`/
`truncate`), see §9.3.

### 8.6 Outbox and integrations

Carried from medic-ai (its most production-grade subsystem), unchanged in shape:

- Any external effect (SMS, e-mail, KIM, PVS signature request, PVS master-data push, calendar
  write, LiveKit room creation, lab order) is a `job_outbox` row written in the business
  transaction, with an idempotency key.
- `worker` claims with `FOR UPDATE SKIP LOCKED` (lease 2 min), writes the outbound bytes to a
  private journal **before** sending, sends, then settles through `clinic_settle_job(id, token,
  receipt)`: only that function may mark a message, prescription or handover as sent, and only
  with a receipt id. An HTTP error makes the job `uncertain`, which a reconciler resolves against
  the partner; it is never retried blindly.
- Retry: 5 attempts, backoff ×2 from 1 s to 30 s; after 24 h, reconcile only.
- Provider errors are redacted before logs, audit or UI.

**Integration adapters** (each behind an interface, each with an emulator in `tools/emulators`):

| System | Germany | US |
|---|---|---|
| Practice system | PVS adapter: x.vianova, enSuite (medic-ai), others by GDT/BDT where needed | EHR import (C-CDA via `@medplum/ccda`) |
| Signing prescriptions | PVS signature queue (D3) | eRx vendor (DoseSpot/Photon) |
| Secure mail | KIM through the PVS or a certified KIM client | Direct messaging (later) |
| Labs | LDT via the PVS | HL7v2 ORM/ORU via `@medplum/hl7` |
| SMS / e-mail | EU providers under AVV (e.g. sipgate SMS, an EU e-mail provider) | BAA providers |
| Calendars | Google / Microsoft, busy-only | same |
| Video | LiveKit self-hosted; certified SDK for GKV (D4) | LiveKit Cloud with BAA |
| AI models | EU-hosted (Bedrock Frankfurt or Mistral), behind `packages/ai` gateway | BAA-covered models |

### 8.7 Webhooks

| Route | Verifies | Then |
|---|---|---|
| `/webhooks/livekit` | `WebhookReceiver.receive(rawBody, authHeader)` (JWT + SHA-256 of the raw body) | `inbound_event` by `event.id`; `visitRoom[org, appt].recordLiveKitEvent(...)` → `video_session_event` |
| `/webhooks/pvs/:system` | partner HMAC or mTLS | `inbound_event`; signature outcomes → `signature_task`; master data → `patients.*` as the system user |
| `/webhooks/calendar/:provider` | provider signature / channel token | refresh `external_busy` |
| `/webhooks/sms`, `/webhooks/email` | provider signature | settle `uncertain` jobs; inbound replies → `message` |

Every webhook: raw body kept for verification, idempotent by `(system, external_id)`, processed
as a named system actor with its own audit identity.

### 8.8 Files

From medic-ai `packages/files`: signed POST uploads that bind content type and maximum size;
`confirmUpload` checks the object's metadata; storage key `org/<org>/<id>`; downloads only
through short-lived signed URLs with `attachment` disposition; malware scan before a file is
viewable; bucket encrypted with a KMS key per environment; no public access, ever.

### 8.9 FHIR facade

Read-only first (`/fhir/R4/*`), for patient access (DSGVO Art. 20 portability, US Cures Act),
partner exchange and exports.

- `packages/fhir` holds pure mappers `row → resource` per table (§7 lists the FHIR type per
  table), German identifier systems from medic-ai (`http://fhir.de/sid/gkv/kvid-10`, IK, LANR,
  BSNR), validated by `@medplum/core` `validateResource` against `@medplum/definitions`.
- `@medplum/fhir-router`'s `FhirRouter` serves REST and GraphQL over a `FhirRepository` we
  implement: `readResource`, `search` (compiled to our SQL, a subset of search parameters),
  `readHistory` from `record_version`. Every call runs as the caller in `tenant.tx`, so RLS and
  audit apply unchanged.
- Profiles: de.basisprofil now; KBV and ISiK profiles before any certified exchange.
- Writes through FHIR come later, and then only through the same procedures.

### 8.10 The AI scribe and suggestions

```
consent(ai_scribe) ──▶ visitRoom starts a LiveKit agent dispatch (agent: true grant)
   agent ── streaming STT (EU model) ──▶ transcript_segment rows (encrypted)
   noteDraft actor ◀── segments ── drafts SOAP sections as suggestions (model gateway)
   clinician ── accept / edit / reject ──▶ suggestions.decide ──▶ clinical rows, with Provenance
```

- Off unless the practice enables it and the patient consents for that visit.
- Not available for E2EE visits (the agent cannot hear encrypted media without the key; we do
  not give it the key).
- Every suggestion carries its sources (transcript spans, chart facts); nothing enters the
  record without a person's decision (§7.10).
- Model calls go through `packages/ai`: EU endpoints only, no training on our data, prompts and
  outputs logged as encrypted artefacts for audit, evaluations per release ([§11](#11-testing-and-regression)).

### 8.11 Notifications

`packages/notify` renders e-mail (react-email, HTML + text) and SMS from locale catalogues;
patient copy in German uses "Sie" (medic-ai rule). Appointment e-mails carry an `.ics` whose
`SEQUENCE` is the appointment's `notification_epoch`, so calendar apps update instead of
duplicating. Reminders (T−24 h, T−1 h, T−10 min for video) are outbox jobs scheduled at booking;
each re-checks the appointment's current start time before sending, so a rescheduled visit never
gets a stale reminder (Somnara's pattern). Content in SMS and e-mail is minimal: practice, time,
a link, never diagnoses.

---

## 9. Frontend

### 9.1 Apps

| App | Users | Form | Notes |
|---|---|---|---|
| `staff` | doctors, MFAs, front desk, billers, admins | web app, desktop-first, works on tablets | one app; screens appear by permission |
| `portal` | patients and proxies | installable PWA, mobile-first, large type | German "Sie"; emergency number always visible; works on old phones |
| `console` | platform operators | web | practices, plans, support access (break-glass for support, audited) |

Mobile native apps come later; the PWA covers booking, messages, documents and video.

### 9.2 Stack

React 19, TanStack Router (file routes), TanStack DB collections for all server data, Tailwind v4
with Base UI primitives in `packages/ui`, one icon set, i18next with catalogues per app and per
component, the oRPC client for procedures, the RivetKit client for actors, `livekit-client` and
`@livekit/components-react` for video. These are the medic-ai choices; keep the "one library per
job" list.

**Rules for screens** (from medic-ai and your memory notes):

- Screens read only from collections; no `fetch` or procedure call inside a `useEffect`. A
  collection's sync owns loading; actions own writing.
- Every write is an optimistic action whose refusal is shown on the record it concerns.
- Switching practice disposes every collection of the old practice before the new one loads
  (medic-ai `selectOrganisation`), so no data crosses practices in the browser.
- No PHI in `localStorage` or IndexedDB by default; collections live in memory. A per-device
  opt-in for encrypted persistence is a later decision.
- Text a person reads lives in locale files; dates and times are formatted in the practice's time
  zone from `Temporal.Instant`.

### 9.3 The data layer: collections fed by procedures and actors

One adapter in `packages/live` turns "load by procedure, stay current by actor" into a TanStack
DB collection (design; TanStack DB's sync contract `begin/write/commit/markReady/truncate` per
`@tanstack/db` 0.9 types, see `/tmp/medical-research/sync-layer.md` §3.3):

```ts
// packages/live/src/live-collection.ts  (design)
export function liveCollection<Row extends { id: string; version: number }>(spec: {
  id: string;                                   // e.g. "chart:allergies:<patientId>"
  load: () => Promise<{ rows: Row[]; seq: number }>;     // a procedure: list + the feed position
  actor: () => ActorConn<LiveActor>;            // practiceBoard / patientChart / clinicDay / portalSession
  fetchChanged: (ids: string[]) => Promise<Row[]>;       // re-read by id under RLS
  update: (row: Row) => Promise<Row>;           // the write procedure (version-checked)
}) {
  return createCollection<Row>({
    id: spec.id,
    getKey: (r) => r.id,
    sync: {
      sync: ({ begin, write, commit, markReady, truncate }) => {
        let seq = 0;
        const apply = (rows: Row[], type: "insert" | "update") => {
          begin(); for (const r of rows) write({ type, value: r }); commit();
        };
        const conn = spec.actor();
        const reload = async () => {
          const first = await spec.load(); seq = first.seq;
          begin(); truncate(); for (const r of first.rows) write({ type: "insert", value: r }); commit();
          markReady();
        };
        conn.onOpen(async () => {                // first open and every reconnect
          if (seq === 0) return reload();
          const missed = await conn.catchUp(seq);
          if (missed.gap) return reload();       // older than the 24 h feed
          seq = missed.seq; apply(await spec.fetchChanged(missed.ids), "update");
        });
        conn.on("changed", async (e: { ids: string[]; seq: number }) => {
          seq = e.seq; apply(await spec.fetchChanged(e.ids), "update");
        });
        return () => void conn.dispose();
      },
    },
    onUpdate: async ({ transaction }) => {       // optimistic; a chart.conflict rolls it back
      await Promise.all(transaction.mutations.map((m) => spec.update(m.modified)));
    },
  });
}
```

`patientChart` broadcasts the committed row itself, so chart collections skip `fetchChanged`.
`practiceBoard` and `portalSession` broadcast ids only, so a viewer who may not see a row simply
gets "not found" when re-reading it under RLS.

**Tokens for actors** (from the prototype, verified against RivetKit's types): the client gets
`{ actorId, rivetToken, identityToken }` from the grant route; `createClient({ getToken })`
supplies the Rivet token, `getForId(actorId, { getParams })` supplies the identity token on every
new connection, so each reconnect re-runs authorization.

### 9.4 Staff app screens

| Area | Screen | Reads (collections) | Live via | Main actions |
|---|---|---|---|---|
| Today | **Dashboard** | my appointments, my requests, my tasks, unsigned notes | `practiceBoard` | open item |
| Front desk | **Day board** per site: arrivals, waiting room, rooms | appointments of the day, encounters | `clinicDay` | check in, call in, mark no-show, book walk-in |
| | **Calendar** (week, per staff/resource), drag to move | appointments, holds, time off | `clinicDay` (per visible day) | book, move (re-checks slots), cancel |
| | **Booking** dialog | services, slots | — | hold, book |
| Patients | **Search** | patient search | — | open, register |
| | **Registration / demographics** | patient, identifiers, coverage, related persons | `patientChart` | create, update, invite to portal, merge |
| Chart | **Chart summary**: banner (name, age, allergies, alerts), problems, meds, vitals, last notes | chart summary | `patientChart` | add/update entries (version-checked) |
| | **Timeline**: encounters, notes, documents, results, messages | lists per type | `patientChart` | open |
| | **Care team & access** | care team, grants | `patientChart` | add, end, grant; break-glass prompt when no access |
| Visit | **Encounter workspace**: prep → note → orders → codes → follow-up | encounter, draft, suggestions, questionnaire responses | `noteDraft`, `patientChart` | edit draft, accept/reject suggestions, sign |
| | **Video visit**: lobby list, admit/deny, call, side panel with chart and note | video visit, admissions | `visitRoom`, `noteDraft` | admit, deny, record (with consent), end |
| Orders | **Prescription / sick note / referral / lab** forms | drafts, signature tasks | `patientChart` | draft, check, send to signature queue |
| | **Results inbox** | unacknowledged results | `practiceBoard` | acknowledge, message patient |
| Inbox | **Requests** list and detail (assign, notes, hand to doctor, decide) | requests, notes | `requestQueue`, `practiceBoard` | claim, status, decide |
| | **Messages**: threads, drafts awaiting approval | threads, messages | `practiceBoard` | draft, approve, retry |
| Work | **Tasks and recalls** | tasks, recalls | `practiceBoard` | create, complete |
| Billing | **Charges review**, handover status | charges, handovers | `practiceBoard` | review, hand over |
| Settings | practice, sites, rooms, services, schedules, team, forms, queues, integrations | settings collections | — | configure |
| Compliance | **Audit log**, access report per patient, break-glass review, erasure requests | audit, break-glass, erasure | — | review, export |

### 9.5 Patient portal screens

| Screen | What it shows | Actions |
|---|---|---|
| Sign in / register | e-mail code or passkey; registration matched to the practice's record without revealing which field failed | — |
| Home | next appointment, unread messages, open requests, forms to fill | — |
| Book | services the practice allows patients to book, free slots | hold, book, join waitlist |
| Appointments | upcoming and past; video join button from T−10 min | cancel (within the practice's window), request reschedule |
| **Waiting room** | device check (camera, mic, speaker), "the doctor will let you in", position | wait; joins the call when admitted |
| Messages | threads with the practice | send, attach |
| Requests | repeat prescription, sick note, callback, results question | create, track |
| Documents | released letters, results, certificates | download |
| Forms | assigned questionnaires (rendered from FHIR Questionnaire JSON) | fill, submit |
| Privacy | consents, who accessed my record, export my data, proxies | grant/withdraw, request export, invite or revoke a proxy |

### 9.6 The video visit in the browser

```tsx
// apps/portal/src/routes/visit/$appointmentId.tsx  (design)
const room = useVisitRoom(appointmentId);                // actor connection via grant route
const { serverUrl, token, e2eeKey } = room.joinResult;   // from visitRoom.join()

<LiveKitRoom serverUrl={serverUrl} token={token} connect
  options={e2eeKey ? { encryption: { keyProvider, worker } } : undefined}>
  {room.admitted ? <VisitCall /> : <WaitingRoom position={room.position} />}
</LiveKitRoom>
```

- `WaitingRoom` runs LiveKit's `PreJoin` device check locally and reports `deviceCheckPassed`.
- When the actor sends `admitted`, the client sets the E2EE key if present, then enables camera
  and microphone (`useLocalParticipantPermissions()?.canPublish` turns true).
- The clinician sees the lobby list from the actor, not from LiveKit presence.
- One LiveKit identity per device (`role:<random>`), so two tabs of one person no longer kick each
  other (Somnara bug).

### 9.7 Offline stance

The staff app and the portal are **online-only** in Phase 1, and say so: on disconnect a banner
appears, writes are disabled, cached screens stay readable until reload. Drafts in the note
editor survive a short disconnect (the `noteDraft` actor flushes on reconnect). A true offline
mode (home visits) is Phase 3 and is the one place syncmesh would be re-evaluated (§3.7).

---

## 10. How it ties together: the flows, step by step

Each flow names the procedure, actor and table at each step. A clinician can read the left
column only.

### 10.1 A patient books a video appointment online

| # | What happens | Where |
|---|---|---|
| 1 | The patient signs in to the portal with an e-mail code | Better Auth `emailOTP`; `patient_identity`, `patient_link` |
| 2 | They choose "Video consultation" and see free times | `portal.slots.find` → `computeSlots` over `availability_rule`, `date_override`, `time_off`, `external_busy`, existing participants and holds |
| 3 | They pick 10:40; the time is held for 10 minutes | `holds.create` → `slot_hold` + a blocking participant row; timer releases it |
| 4 | They confirm | `portal.appointments.book` with an idempotency key → `appointment` (`booked`), participants, `care_team_member` (attending) if missing, `audit_event`, `change_event`, outbox jobs (confirmation e-mail with `.ics`, reminders) |
| 5 | If two people pick the same time at once, the second is told it was just taken | the exclusion constraint on `appointment_participant` raises `23P01` → `scheduling.slot_taken` |
| 6 | The practice's calendar updates on every screen | `pg_notify` → relay → `clinicDay[org, site, date]` → staff calendars |
| 7 | If the service requires a pre-visit questionnaire, it appears under "Forms" | `questionnaire_response` (in-progress); the video join stays locked until it is completed |

### 10.2 The patient arrives in the waiting room

| # | What happens | Where |
|---|---|---|
| 1 | From 10 minutes before, "Join" is enabled | `visitRoom` timer opens the lobby; `video_visit.status = lobby_open` |
| 2 | The patient's browser asks for a grant | `POST /api/live/visit` → checks the patient owns this appointment → `{actorId, rivetToken, identityToken}` |
| 3 | The browser connects to the visit's actor | Rivet gateway checks the Rivet token; `createConnState` verifies the identity token and the role |
| 4 | The patient joins LiveKit hidden, unable to see, hear or be heard | `visitRoom.join` → LiveKit token with `hidden: true`, no publish, no subscribe |
| 5 | They run the device check | LiveKit `PreJoin`, locally; `deviceCheckPassed` → `video_admission.device_check_passed_at` |
| 6 | The doctor's screen shows "Frau Maier, waiting 2 min, device check passed" | `visitRoom` event `waiting`; doctor is connected to the same actor |

### 10.3 The video visit

| # | What happens | Where |
|---|---|---|
| 1 | The doctor clicks "Admit" | `visitRoom.admit` → `videoVisits.admit` (audited, `video_admission.admitted_at/by`) → `updateParticipant` with the full permission set |
| 2 | The patient's camera and microphone turn on; the call starts | client sees `canPublish` true; in E2EE mode the actor sends the per-visit key to that device only |
| 3 | An encounter opens | `encounters.start` → `encounter` (`VR`, `in-progress`) |
| 4 | Join and leave times are logged | LiveKit webhooks → `/webhooks/livekit` → `video_session_event` (kept 3 months) |
| 5 | If the practice uses the scribe and the patient agreed, the transcript and draft note appear beside the call | `consent(ai_scribe)`; LiveKit agent; `transcript_segment`; `noteDraft` actor; `suggestion` rows |
| 6 | The doctor ends the visit | `visitRoom.end` → `deleteRoom`; `video_visit.status = ended`; `encounter` stays open until the note is signed |
| 7 | If nobody joined 15 minutes after the start | timer → `appointments.markNoShow` |

### 10.4 Recording (only when allowed and consented)

1. The practice has `recording_enabled`; the service's video mode is `recorded`, not `e2ee`.
2. The doctor asks; each party's consent is recorded (`consent` rows, kind `recording`).
3. `visitRoom.startRecording(consentIds)` checks one consent per participant, then
   `startRoomCompositeEgress` to the EU bucket; every screen shows "Recording".
4. `egress_ended` webhook → `recording` row with `retain_until`.

GKV video visits in Germany may not be recorded (Anlage 31b); for them the practice setting is off.

### 10.5 The note, the codes and the prescription

| # | What happens | Where |
|---|---|---|
| 1 | The doctor edits the note; it autosaves | `noteDraft.edit` → debounced `notes.saveDraft` → `note_draft` (encrypted) |
| 2 | Suggested diagnoses and items appear; the doctor accepts some and rejects one with a reason | `suggestions.decide` → accepted rows become `condition`/`charge_item` with `suggestion_id`; rejected stays rejected with its reason (CHECK constraints) |
| 3 | The doctor drafts a prescription; an MFA may draft it too | `prescriptions.draft` → `medication_request` (`draft`), then `prescriptions.check` (interactions, allergies from the chart) |
| 4 | The doctor signs the note | `notes.sign` → `clinical_note` (`signed`), immutable by trigger; `note_draft` removed; encounter `finished` |
| 5 | The doctor sends the prescription for signature | `prescriptions.sign` → `signature_task` (`queued`) + outbox job to the PVS |
| 6 | The PVS signs it with the doctor's card and sends it to the E-Rezept service | outside our system (D3) |
| 7 | The PVS reports back; the chart shows "signed, sent" | `/webhooks/pvs` → `signature_task` (`signed`), `medication_request` (`sent`, external id) |
| 8 | The patient gets a portal message that the prescription is ready | outbox job; `portalSession` live update |

A correction after signing is a new note with `amends_id`; both remain visible, in order.

### 10.6 A patient asks for a repeat prescription

| # | What happens | Where |
|---|---|---|
| 1 | The patient picks the medication from their list and sends the request | `portal.requests.create` → `request` (`new`, `repeat_prescription`) with `patient_revision` |
| 2 | It lands in the MFA queue; the queue shows who is on it | `requestQueue[org, queue]`; `requests.assign`; `claimed` event |
| 3 | The MFA checks the chart and hands it to the doctor | `requests.handToDoctor` → `waiting_doctor` |
| 4 | The doctor approves; a prescription draft is created and sent for signature | `requests.decide` (doctor-only) → `medication_request` → §10.5 steps 5–8 |
| 5 | If nobody acts before the queue's deadline, it escalates | `requestQueue` timer from `escalate_at` → notification to the on-duty staff |
| 6 | The patient sees each status change | `portalSession` |

### 10.7 A message to the patient

1. An MFA drafts a reply (`messages.draft`, `approval_state = draft`).
2. A clinician approves it (`messages.approve`): an outbox job is written in the same transaction.
3. The worker sends it; only the provider's receipt can mark it `sent` (`clinic_settle_job`).
4. If the provider times out, it is `uncertain` until reconciled; the UI shows "delivery being
   checked", never "sent" and never a silent retry.

### 10.8 A lab result arrives

1. The lab result comes in through the PVS (DE) or an HL7 ORU feed (US) → `inbound_event`.
2. `diagnostic_report` + `observation` rows are created as the integration's system identity.
3. The relay pushes the change to `patientChart` viewers and to the ordering doctor's board.
4. The doctor acknowledges it (`results.acknowledge`) and may release it to the patient
   (`documents.release`), which the patient sees in the portal.

### 10.9 Someone loses access

| Change | When it takes effect |
|---|---|
| Staff deactivated (`staff.active = false`) | Their next statement returns no rows (RLS checks it per statement); the next actor action fails |
| Removed from a care team, grant revoked or expired | Next statement / next action |
| Practice membership removed | Next request; the grant route refuses new tokens |
| Open socket of a removed person | Receives broadcasts until the socket reconnects: at most the Rivet token lifetime (5 min), when `createConnState` re-runs; the board and portal actors send ids only, so a removed viewer cannot re-read the rows |

To close the 5-minute window for chart viewers, `careTeam.end` and `staff.deactivate` also call
`patientChart[…].disconnect(staffId)`, which closes that person's connections at once.

### 10.10 Break-glass

1. A doctor opens a chart they have no access to; the screen offers "Emergency access" with a
   required reason.
2. `breakGlass.open` → `break_glass_access` (60 min), `audit_event` (`break_glass.opened`),
   outbox notification to the privacy officer.
3. Every read during it is audited with the break-glass id.
4. The privacy officer reviews it in the compliance screen (`breakGlass.review`).

### 10.11 A patient asks to see, export or erase their data

- **See who accessed my record:** `portal.accessLog` from `audit_event` by `patient_id`.
- **Export:** `exports.patient` builds a FHIR Bundle (all resources for the patient, validated),
  delivered as a document in the portal.
- **Erase:** `erasure.request` → `erasure_request`. Clinical records stay until the retention
  date (the trigger enforces 10 years after the last clinical record in Germany); optional data
  (preferences, portal account) is erased now; at the retention date, drizzle-tenancy
  `eraseSubject` deletes or anonymizes the rows and shreds the patient's keyring, so copies in
  backups become unreadable.

---

## 11. Testing and regression

The approach combines Medplum's discipline (real Postgres, a fresh tenant per test, SQL
assertions, schema diff in CI) with medic-ai's (user journeys with evidence, negative controls,
fault injection, restore drills, review rounds until zero findings), and adds what both lack.

### 11.1 The layers

| Layer | What | Runs on | Gate |
|---|---|---|---|
| **Unit** | pure packages: `scheduling` (slots, DST, limits, round-robin), `fhir` mappers, `jurisdiction-*` validators, permission registry | Bun test | every commit |
| **Database assurance** | every RLS policy, constraint and trigger, from the restricted role: foreign read → not found; foreign insert → `42501`; signed note update → refused; overlapping booking → `23P01`; AI suggestion without decision → `23514` | disposable Postgres (18 and the previous major) | every commit |
| **Negative controls** | for each guard above, drop it inside a rolled-back admin transaction and assert the matching test **fails** (medic-ai `controls.ts`) | same | every commit |
| **Procedure contracts** | every procedure called by an authenticated caller per role: allowed roles succeed, others get `auth.forbidden` with an `auth.refused` audit row | same | every commit |
| **Fault injection** | audit insert fails → the write rolls back; outbox transport errors → `uncertain`, never resent blindly; relay down → clients catch up by `seq` | same | every commit |
| **Actor tests (engine)** | on a real Rivet engine: grant → connect → action; token expiry closes the socket and `getParams` re-runs `createConnState`; reconnect `catchUp`; revoked user cannot reconnect | Rivet engine in CI | every commit (this is the prototype's open item 1) |
| **Journeys** | Playwright, one spec per user-visible feature, in German and English, desktop and phone, with video/trace evidence and `summary.json` | isolated stack per run | every merge |
| **Video** | two headless browsers join a `visitRoom`: patient waits hidden, host admits, both publish; deny removes; E2EE on and off | LiveKit dev server | nightly |
| **Load** | slot search over 25 practices × 30 staff; chart open p95; 500 concurrent board viewers; RLS function cost at 1 M clinical rows | k6 + seeded data | weekly and before release |
| **Restore drill** | PITR restore into a fresh cluster; fingerprints of every table; RLS flags; sessions; history contiguity | staging | monthly |
| **Migration guard** | generated schema vs live database diff is empty; drizzle-tenancy `migrate` refuses bypasses | CI | every commit |
| **AI evaluations** | fixed set of de-identified visit transcripts → suggestion precision/recall per kind; no suggestion without sources | eval harness | every model or prompt change |

### 11.2 Regression discipline

- **CI is mandatory** (medic-ai had none). Nothing merges red.
- **A finding becomes a test named after it** (`F-031 booking reschedule skips availability`),
  and the fix lands with the test that fails without it.
- **Review rounds** (medic-ai's `review-*-rN.md` style): a read-only reviewer files P0–P3 with
  file:line and a failure scenario; implementers answer; the round repeats until zero P0/P1.
- **Baseline comparison**: journey evidence of the previous release is the baseline; a failing
  journey is classified as new, pre-existing or flaky before anyone changes code (medic-ai
  `r-regression.md` method).
- **Per-test tenant**: tests create their own practice instead of truncating tables (Medplum
  `createTestProject`), so suites run in parallel and never see each other's data.

---

## 12. Security, compliance and operations

### 12.1 Obligations (Germany first; not legal advice)

| Obligation | What the platform provides | What remains paperwork |
|---|---|---|
| DSGVO/BDSG Art. 9 health data; Art. 28 processor | tenancy, encryption, audit, erasure with retention, export, access disclosure | AVV per practice, sub-processor list, Art. 30 records, TOMs, DPIA (health data + AI + video) |
| §203 StGB confidentiality | per-practice keys; staff of the vendor have no plaintext access without break-glass support access, audited | confidentiality declarations for staff and sub-processors |
| §630f/g BGB records | immutable signed notes, versions, 10-year retention hold, patient copy (FHIR export) | — |
| §393 SGB V → BSI C5 Type 2 (from 1 Jun 2027) | the controls in this section | the C5 audit (168 criteria) |
| ISO 27001 | | ISMS, practically required by customers |
| Anlage 31b BMV-Ä + Art. 42 DSGVO (GKV video) | E2EE mode, admission lobby, device check, session logs 3 months, EU hosting, no recording | certification by an accredited body, or a certified SDK (D4) |
| EU AI Act Art. 4, 50; human oversight | suggestions need a decision; sources shown; AI disclosed to patients | AI literacy training, transparency texts |
| MDR | stay out of scope: no AI triage or diagnosis decisions; suggestions are documentation aids | a written intended-use statement; re-assess if features change |
| BFSG / EN 301 549 (accessibility) | portal built to WCAG 2.2 AA | audit |
| **US alternative**: HIPAA | the same controls; BAAs with cloud, LiveKit Cloud, SMS, e-mail, model providers | policies, risk analysis, BAAs |

### 12.2 Hosting baseline

- EU region; Postgres 18 managed (built-in `uuidv7()`), encrypted, PITR 35 days, cross-zone
  replica, daily logical backup to a separate account.
- App and worker containers, non-root, pinned images, SBOM, signed.
- Rivet engine self-hosted (or a contracted EU Rivet Cloud, **unknown**); LiveKit self-hosted with
  TURN/TLS on 443 and a pinned version (Somnara used `latest`).
- Object storage with KMS encryption, no public buckets.
- WAF and rate limits at the edge; shared rate-limit store in the app.

### 12.3 Encryption and keys

- **In transit:** TLS everywhere, including to Postgres; WebRTC DTLS-SRTP; E2EE for video in
  `e2ee` mode.
- **At rest:** disk encryption (cloud), plus field encryption with drizzle-tenancy keyrings:
  per-practice keys for most PHI columns, per-patient keyrings (`subjectEncrypted`) for content
  that must be shreddable. Ciphertext names its key version; rotation is `rotateKey` →
  `reencrypt` → `retireKeys`.
- **Key custody:** a `KeyStore` backed by a KMS (envelope keys) or Infisical with machine
  identities scoped per environment. **Never in git** (rotate Somnara's now).
- Searchable fields (names, KVNR) store a keyed hash for lookup next to the ciphertext.

### 12.4 Logging and monitoring

- Wide events per operation (medic-ai `packages/observability`, evlog) with an **allowlist** of
  fields; PHI never leaves the process in logs; masks for e-mail, IP, tokens, IBAN.
- Audit (the record of access) is separate from logs (the record of operation).
- Alerts: refused-access spikes, break-glass opened, outbox `uncertain` older than 1 h, relay lag
  above 5 s, RLS-function latency, failed sign-ins per account.

### 12.5 Operations

- Migrations only through the drizzle-tenancy admin in CI/CD (`migrateAll`, refuses bypasses);
  `minSchemaVersion` stops old app versions against a new schema.
- Deploys are rolling; Rivet actors move nodes with their (non-clinical) state.
- Incident response: on-call, a breach runbook (72-hour DSGVO notification), support access only
  through audited break-glass.
- Data residency documented per sub-processor.

---

## 13. Build plan

Phases with exit criteria, not dates. Each phase ends with its journeys green in CI and a review
round at zero P0/P1.

**Step 0: prove the risky seams (before anything else).**
1. Run `research/rivet-clinic`'s checks on a real Rivet engine: token expiry, reconnect,
   `getParams` re-running, revoked-user reconnect refused.
2. Build the change feed (§8.5) and the `liveCollection` adapter (§9.3) on the prototype; prove
   catch-up after a dropped socket and after a relay restart.
3. A two-browser `visitRoom` test on self-hosted LiveKit: hidden waiting, admit, deny, E2EE.
4. Measure the visibility RLS function at 1 M clinical rows.
Exit: all four pass, or the design changes where they fail.

**Phase 1: the platform core and the front door** (what Centric's pilot needs)
- Monorepo, CI, Postgres 18, drizzle-tenancy, Better Auth with enforced 2FA, the permission
  registry, the middleware chain, audit, history, outbox, change feed.
- Modules: practice, team, patients, access, scheduling (port and converge Somnara's engine),
  frontdesk, messages, requests, tasks, documents, forms, portal, audit.
- Actors: `practiceBoard`, `clinicDay`, `requestQueue`, `portalSession`, `patientChart`.
- Integrations: PVS adapter (master data in, signature queue out), SMS, e-mail, calendars
  (busy-only).
- Carry over from medic-ai: tenancy shape, middleware, outbox, test harness, emulators, FHIR
  export, booking intent. From Somnara: slot engine, LiveKit UI pieces, reference data.
Exit: a practice runs booking, check-in, inbox, messages and portal for a month without a P0.

**Phase 2: the visit**
- Encounters, chart (problems, allergies, meds, vitals), notes with signing, orders with the PVS
  signature queue, results, letters.
- Telehealth: `visitRoom`, `video_*` tables, webhooks, device check; GKV via a certified SDK
  (D4); our LiveKit path for private visits.
- `noteDraft` actor.
Exit: a doctor runs a full in-person and video visit end to end; signed notes immutable; session
logs complete.

**Phase 3: AI, billing and reach**
- Scribe and suggestions with evaluations; billing handover; private invoices.
- FHIR facade (read) with KBV/ISiK profiles; patient export.
- Certification of our video stack (Anlage 31b) if pursued; offline drafts for home visits (and
  the syncmesh re-evaluation, §3.7).
- US jurisdiction pack if D0 changes.

---

## 14. Open questions and risks

| # | Question / risk | Why it matters | How to close it |
|---|---|---|---|
| 1 | Rivet on a real engine (expiry, reconnect, hibernation) is unproven here | The live layer depends on it | Step 0.1 |
| 2 | Rivet Cloud and LiveKit Cloud EU contracts (AVV) **unknown** | Decides self-host vs managed | Ask both vendors |
| 3 | Rivet v3 previews may change the actor/connection API | Rework risk | Pin 2.3.x; track the v3 migration guide |
| 4 | RLS visibility function cost at scale is unmeasured | Could slow every query | Step 0.4; fall back to per-practice mode or materialized grants |
| 5 | KBV video certification path and cost | GKV telehealth revenue | D4; get quotes from a certification body and the SDK vendor |
| 6 | PVS integration access (vendors' APIs, contracts, lead times of 28–42 days per medic-ai's plan) | Critical path for Phase 1 | Start vendor conversations now |
| 7 | drizzle-tenancy is 0.0.0 with no public repo found locally | The foundation | Publish it, add CI, version it |
| 8 | Somnara's scheduling port may contain code translated from AGPL cal.com | Copyleft on the product | Re-derive from Cal.diy (MIT) where it was translated |
| 9 | The committed Infisical secret in Somnara | Every practice's key behind it | Rotate today; remove from history |
| 10 | Master patient index across practices of a group | Duplicate records, wrong merges | Phase 1 keeps one patient per practice + `patient_identity`; design an MPI before group-wide charts |
| 11 | AI model hosting in the EU and its contracts | Scribe availability | Choose provider; DPA; evaluation set |
| 12 | Scope: D1 (beside the PVS) vs full EHR | Years of certification work | Decide D1 explicitly |

---

## 15. Appendix: sources and glossary

### 15.1 Where each idea came from

| Idea | Source file |
|---|---|
| Forced RLS roles, active-staff predicate, composite FKs | `medic-ai/packages/database/migrations/20261018210004_forced-tenant-roles/migration.sql`, `…20261018205422_tenant-reference-guards` |
| Patient visibility and patient-self policies | `medic-ai/…/20261019030857_governance_guards`, `…20261021071926_portal_patient_scope` |
| Middleware chain, one permission per procedure, audited refusals | `medic-ai/apps/server/src/rpc.ts`, `apps/server/src/authz/guard.ts` |
| Permission registry | `medic-ai/packages/auth/src/index.ts` |
| Outbox with receipts and `uncertain` | `medic-ai/apps/server/src/jobs/*`, `medic_recover_job` |
| Negative controls, fault injection, restore drills | `medic-ai/apps/server/scripts/assurance.ts`, `controls.ts`, `scripts/testing/*` |
| Regression settle method | `medic-ai/.design-briefs/portal-phase1-reports/r-regression.md` |
| Tenancy library | `medic-ai/vendor/drizzle-tenancy-0.0.0.tgz` (README, `dist/plugins.d.ts`) |
| Slot engine, hosts, idempotency key | `Somnara/packages/scheduling/src/{availability,hosts,booking}.ts` |
| Per-practice encryption | `Somnara/packages/shared/src/crypto/*` |
| LiveKit token shape, UI pieces | `Somnara/packages/meeting/src/token.ts`, `packages/ui/src/components/sprechstunde/*` |
| KBV video requirements | `Somnara/docs/requirements-kbv-doc.md` |
| Compartments, AccessPolicy enforcement, audit coverage | `medplum/packages/server/src/fhir/repo.ts:1949-2018, 2417, 2571` |
| Visit lifecycle, sign and addenda | `medplum/examples/medplum-provider/src/utils/encounter.ts:40-115`, `components/encounter/*` |
| Test approach | `medplum/.github/workflows/build.yml:390-488`, `packages/server/src/test.setup.ts` |
| cal.com licensing and API gates | `FORK-cal.com/LICENSE`, `apps/api/v2/src/modules/auth/strategies/api-auth/api-auth.strategy.ts:231-237` |
| cal.com video adapter | `FORK-cal.com/packages/types/VideoApiAdapter.d.ts` |
| LiveKit permissions and lobby limits | `livekit-server-sdk` `RoomServiceClient.d.ts`; server `pkg/service/roommanager.go:915-921`, `pkg/rtc/participant.go:867` |
| Zero's replica and permissions | `rocicorp/mono` `zero-cache/src/config/zero-config.ts:65-80, 527-534`; `zero-permissions/src/permissions.ts:94-97` |
| syncmesh maturity | `research/syncmesh-audit-2026-10-04/README.md:7`, `packages/relay/src/posture.ts:56` |
| Rivet actor + Better Auth prototype | `research/rivet-clinic/` (README, `src/access.ts`, `src/actors/*`, `scripts/verify.ts`) |

### 15.2 Glossary

| Term | Meaning |
|---|---|
| **Actor** (Rivet) | A small server object with one key and one instance, holding connections and timers |
| **AVV** | *Auftragsverarbeitungsvertrag*, the DSGVO processor contract |
| **BAA** | US Business Associate Agreement under HIPAA |
| **Break-glass** | Emergency access to a chart outside normal permissions, with a reason, audited and reviewed |
| **BSNR / LANR** | German practice number / doctor number |
| **Care team** | The staff assigned to a patient; decides chart visibility in `care_team` mode |
| **Change feed** | `change_event` rows + `pg_notify`, telling actors what committed |
| **E2EE** | End-to-end encryption: the video server cannot see the media |
| **EBM / GOÄ** | German statutory / private fee schedules |
| **Encounter** | One visit, in person or by video |
| **FHIR** | HL7's standard for health data exchange; here the export and API shape, not the storage |
| **GKV / PKV** | German statutory / private health insurance |
| **KIM** | Secure e-mail inside the German health network (TI) |
| **KVNR** | The German statutory insurance number (KVID-10) |
| **MFA** | *Medizinische Fachangestellte*, the medical assistant |
| **Outbox** | Jobs written in the same transaction as the change, sent afterwards by the worker |
| **PVS** | *Praxisverwaltungssystem*, the certified German practice management system |
| **QES** | Qualified electronic signature (the doctor's HBA card) |
| **RLS** | Postgres row-level security |
| **TI** | *Telematikinfrastruktur*, the German health network (E-Rezept, ePA, KIM) |
