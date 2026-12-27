# A clinic on Rivet Actors, Better Auth and Postgres

> Written 2026-10-30. A small but complete slice of medical software: sign-in, practices and
> roles, a live patient chart, and a live clinic schedule. It's here so you can read the code
> in the order it runs before you build the real thing.
>
> **Versions:** `rivetkit` 2.3.31, `better-auth` 1.6.23 (the version Rivet's own
> `examples/jwt-better-auth` pins), Postgres 17, TypeScript 7.0.2.
> **Sources read:** the Rivet tree at `4a58441c` (`/tmp/rivet-20261030/rivet`): the
> `jwt-better-auth` example, `docs/actors/content/guides/authentication.mdx` and the
> RivetKit `.d.ts`. Also the Better Auth plugins in `~/Developer/better-auth`.

## Contents

1. [What is verified, and what isn't](#1-what-is-verified-and-what-isnt)
2. [The decisions, and why](#2-the-decisions-and-why)
3. [The pieces and how they connect](#3-the-pieces-and-how-they-connect)
4. [File map](#4-file-map)
5. [Postgres: every table](#5-postgres-every-table)
6. [Authentication and authorization](#6-authentication-and-authorization)
7. [The flows, step by step](#7-the-flows-step-by-step)
8. [Running it](#8-running-it)
9. [Open items](#9-open-items)

---

## 1. What is verified, and what isn't

| Claim | How it was checked |
|---|---|
| All code typechecks | `tsc -p .` with `strict` and `noUncheckedIndexedAccess`, against the published `rivetkit` 2.3.31 and `better-auth` 1.6.23 types |
| The Better Auth tables are exactly those in `db/better-auth.generated.sql` | Printed by Better Auth's own migrator (`getMigrations(auth.options).compileMigrations()`) for the config in `src/auth.ts` |
| The schema builds from nothing | `scripts/setup-db.sh` on a fresh Postgres 17.11 cluster: 17 tables, owned by the right roles |
| Authorization, the actor actions and the database guarantees behave as described | `scripts/verify.ts`: **33 of 33 checks pass**. Real Better Auth sign-up, sign-in, organizations, members and JWTs, against real Postgres, connecting as the restricted `clinic_app` role |

**Not verified:** anything that needs the Rivet engine. That is the WebSocket path through the
gateway, `issueToken`, token expiry closing the socket, reconnects, and the React hook at
runtime. `verify.ts` calls each actor's `createConnState` and actions directly, with a
stand-in context (`key`, `conn.state`, `broadcast`). The engine-dependent behavior below is
taken from Rivet's docs and types, and is marked as such where it matters.

## 2. The decisions, and why

| # | Decision | Why |
|---|---|---|
| D1 | **Postgres is the system of record. Actors hold no clinical data.** | Backups, point-in-time recovery, HIPAA-eligible managed hosting with a BAA, audits, and queries across patients (billing, reporting, "every patient allergic to penicillin") all need one database. The previous draft kept charts in each actor's SQLite and copied them to Postgres through an outbox. That meant two records, a copy that lagged, and patient data stored in Rivet's storage layer. This version drops all of that. |
| D2 | **An actor is the meeting point for one thing people watch together**: one patient chart, or one clinic's day. | That's what Rivet adds: a WebSocket per viewer, routing every viewer of a key to the same instance, presence, broadcasts, and sleeping when nobody's there. |
| D3 | **Better Auth owns identity**: users, sessions, practices (organizations), membership and roles, two-factor, and JWTs. | It's the pattern Rivet documents (`examples/jwt-better-auth`), and its organization plugin is a close fit for one practice with many staff roles. |
| D4 | **Two tokens per socket.** A **Rivet token** reaches exactly one actor ID. A **Better Auth JWT** tells the actor who is calling. | The Rivet gateway enforces which actor you can reach, but "it cannot decide what they may do there" (Rivet's authentication guide). The actor needs a verified identity to decide that. |
| D5 | **Every call re-checks role and care team in Postgres, inside the same transaction as the work.** | Removing someone's role or care-team entry stops their very next call. Nothing is cached on the connection except the user ID and name. |
| D6 | **The database enforces the rules that matter**: row-level security per practice, append-only audit and notes, and no double booking. | These hold even if application code has a bug, or a second app writes to the same database. |

## 3. The pieces and how they connect

```
┌───────────────────── Browser ─────────────────────┐
│ authClient (Better Auth)  ── cookie session ─────────────┐
│ usePatientChart(patientId)                              │
│   1. POST /api/rivet/patient-chart ─────────────────────▶│
│   ◀── { actorId, rivetToken, identityToken } ────────────│
│   2. WebSocket to the actor, with rivetToken             │
│      and params { identityToken } ──────────┐            │
└─────────────────────────────────────────────┼────────────┘
                                              │      ┌──────── Your server process (Node/Bun) ────────┐
                                              │      │ Hono                                           │
                                              │      │   /api/auth/*        → Better Auth handler     │
                                              │      │   /api/rivet/*       → session → authorized()  │
                                              │      │                        → issueToken + getToken │
                                              ▼      │ registry.start()  ← actors run in this process │
                         ┌──── Rivet engine ────┐    │   patientChart [org, patient]                  │
                         │ gateway: verifies the│───▶│   clinicDay    [org, clinic, day]              │
                         │ Rivet token, routes  │    │     createConnState → identify + authorized    │
                         │ to the one actor     │    │     actions         → authorized → SQL → audit │
                         └──────────────────────┘    │     broadcast after commit                     │
                                                     └──────────────┬─────────────────────────────────┘
                                                                    │ clinic_app (RLS)    clinic_auth
                                                                    ▼                         ▼
                                                    ┌──────────────── Postgres ──────────────────────┐
                                                    │ app tables (clinic_owner)   auth tables        │
                                                    │ patient, care_team, allergy, (clinic_auth)     │
                                                    │ clinical_note, appointment, user, session,     │
                                                    │ audit_event, clinic, room   member, jwks, …    │
                                                    └────────────────────────────────────────────────┘
```

The actors run inside your own server process: `registry.start()` in `src/server.ts`
connects it to the engine. That's why an actor can use the same `pg` pools and the same
Better Auth instance as the HTTP routes. This needs Rivet's native runtime (Node or Bun). On
the wasm runtime (Cloudflare Workers) it would be different.

## 4. File map

Read the files in this order. Each one depends only on the ones above it.

| File | Lines | What it does |
|---|---|---|
| `db/000_roles.sql` | 6 | The three database roles, and `btree_gist` |
| `db/better-auth.generated.sql` | 40 | Better Auth's tables, **generated** (reference only; `scripts/migrate.ts` applies them) |
| `db/002_auth_grants.sql` | 4 | `clinic_app` may read `member`, `organization` and three columns of `user` |
| `db/001_app.sql` | 137 | Every app table, constraint, trigger, RLS policy and grant |
| `src/permissions.ts` | 34 | Resources, actions and the six roles; `allows(role, permission)` |
| `src/db.ts` | 39 | The two pools; `withOrg()` (transaction + RLS scope); `audit()` |
| `src/auth.ts` | 27 | The Better Auth config: Postgres, email and password, organization, two-factor, JWT |
| `src/access.ts` | 59 | `identify()` (JWT → caller) and `authorized()` (the one check everything uses) |
| `src/actors/patient-chart.ts` | 153 | The chart actor |
| `src/actors/clinic-day.ts` | 141 | The schedule actor |
| `src/registry.ts` | 5 | Registers both actors |
| `src/server.ts` | 79 | The Hono routes: Better Auth, plus the two grant routes |
| `src/web/auth-client.ts` | 8 | Better Auth's browser client |
| `src/web/use-patient-chart.ts` | 65 | The React hook: grant, connect, load, live events, reconnect |
| `scripts/setup-db.sh` | 21 | Builds the database from nothing, in order |
| `scripts/verify.ts` | 143 | The 33 checks |

## 5. Postgres: every table

### 5.1 Three roles, so no single credential can do everything

| Role | Owns | Used by | Can't |
|---|---|---|---|
| `clinic_owner` | the app tables | migrations only | — (but the triggers still stop it editing notes or audit rows; checked) |
| `clinic_auth` | Better Auth's tables | `authPool`, only through Better Auth | touch app tables |
| `clinic_app` | nothing | `appPool`: the routes and the actors | see another practice's rows (RLS), UPDATE or DELETE notes or audit rows (never granted), write membership or users |

### 5.2 Setup order (`scripts/setup-db.sh`)

1. `db/000_roles.sql` as superuser: creates the roles and the `btree_gist` extension.
2. `scripts/migrate.ts` as `clinic_auth`: Better Auth creates its tables from `src/auth.ts`.
3. `db/002_auth_grants.sql` as `clinic_auth`: grants `clinic_app` read access to membership,
   and grants `clinic_owner` `REFERENCES`, so app tables can point at `"user"` and `"organization"`.
4. `db/001_app.sql` as `clinic_owner`: the app tables.

Step 4 needs step 2, because the app tables have foreign keys to `"user"` and `"organization"`.

### 5.3 Better Auth's tables (generated; `db/better-auth.generated.sql`)

Better Auth names its columns in camelCase, so SQL has to quote them: `"userId"`, `"organizationId"`.

| Table | Comes from | Key columns | Used here for |
|---|---|---|---|
| `"user"` | core | `id`, `name`, `email` (unique), `emailVerified`, `twoFactorEnabled` | Every person. App tables reference `"user"(id)` |
| `session` | core | `token` (unique), `userId`, `expiresAt`, `activeOrganizationId`, `ipAddress`, `userAgent` | The signed-in browser. `activeOrganizationId` is the practice the user picked |
| `account` | core | `userId`, `providerId`, `password` (hashed) | Credentials |
| `verification` | core | `identifier`, `value`, `expiresAt` | Email verification and reset codes |
| `organization` | organization plugin | `id`, `name`, `slug` (unique) | **One practice.** Every app row carries `organization_id` |
| `member` | organization plugin | `organizationId`, `userId`, `role` | **The roles.** `role` holds `physician`, `nurse`, … or several, comma-separated |
| `invitation` | organization plugin | `organizationId`, `email`, `role`, `status`, `inviterId` | Inviting staff |
| `"twoFactor"` | two-factor plugin | `userId`, `secret`, `backupCodes` | TOTP |
| `jwks` | jwt plugin | `id` (the `kid`), `publicKey`, `privateKey` | The keys that sign and verify the identity JWT |

### 5.4 The app's tables (`db/001_app.sql`)

Every table has `organization_id`. Foreign keys inside a practice are **composite**:
`(organization_id, patient_id) REFERENCES patient (organization_id, id)`. So the database
itself refuses an allergy row that points at another practice's patient. That doesn't depend on RLS.

| Table | One row is | Columns that matter | Rules the database enforces |
|---|---|---|---|
| `clinic` | a site | `name`, `timezone` (IANA) | `timezone` decides what "a day" means for `clinicDay` |
| `room` | an exam room | `clinic_id` | Belongs to a clinic of the same practice |
| `patient` | a person receiving care | `mrn`, `given_name`, `family_name`, `birth_date` | `UNIQUE (organization_id, mrn)` |
| `care_team` | a clinician assigned to a patient | `user_id`, `relationship`, `added_by`, `ended_at` | One **active** row per user and patient (`UNIQUE … WHERE ended_at IS NULL`). Ending is an update, so the history stays |
| `allergy` | one allergy on a chart | `substance`, `reaction`, `severity`, `status`, **`version`**, `updated_by` | `severity` and `status` are restricted by `CHECK`. `version` makes a stale save detectable |
| `clinical_note` | one signed note | `author_id`, `body`, `signed_at`, `amends_id` | **Append-only**: a trigger rejects UPDATE and DELETE, even from the owner. A correction is a new row pointing at the old one |
| `appointment` | one booking | `clinic_id`, `room_id`, `provider_id`, `patient_id`, **`period tstzrange`**, `status` | **Two `EXCLUDE` constraints**: no overlapping live booking for the same provider, or the same room, **at any clinic**. `period` is half-open (`[)`), so 09:00–09:30 and 09:30–10:00 can both be booked |
| `audit_event` | one access or change | `actor_user_id`, `action`, `patient_id`, `entity`, `entity_id`, `detail jsonb`, `at` | **Append-only** (trigger, plus no grant). Written in the same transaction as the change it records |

**Row-level security:** every app table has the policy
`organization_id = current_setting('app.organization_id', true)` for reads and writes.
`withOrg()` sets that value with `set_config(…, true)`, so it lasts only for that one
transaction. If `withOrg` isn't used, `clinic_app` sees **zero rows** (checked), so a
forgotten scope fails closed.

**What isn't modeled yet:** medications, problems, vitals, orders, results, encounters,
charges, claims and payers. They follow the same pattern: `organization_id`, composite
foreign keys, RLS, and either a version column (if editable) or append-only (if signed).

## 6. Authentication and authorization

### 6.1 Better Auth config (`src/auth.ts`)

| Setting | Value | Why |
|---|---|---|
| `database` | `authPool` (role `clinic_auth`) | Better Auth's tables live in the same Postgres, under their own role |
| `emailAndPassword` | on, minimum 12 characters | |
| `session.expiresIn` / `updateAge` | 12 h, refreshed every 15 min of use | About a clinical shift |
| `organization({ ac, roles, allowUserToCreateOrganization: false })` | | Staff can't create practices; your server does |
| `twoFactor()` | on, **not yet enforced** | See [open items](#9-open-items) |
| `jwt({ jwt: { audience: "clinic-actors", expirationTime: "5m", definePayload } })` | payload `{ org: activeOrganizationId }`, `sub` = user ID | The identity token the actors verify. Signed with EdDSA; the keys are in `jwks` |

### 6.2 Roles and permissions (`src/permissions.ts`)

| Role | `chart` | `schedule` | `billing` | Practice admin (Better Auth's own) |
|---|---|---|---|---|
| `owner` | — | read | read | everything |
| `admin` | — | read, book, check_in, cancel | — | everything except deleting the practice |
| `physician` | read, write, sign | read, book | — | — |
| `nurse` | read, write, sign | read, check_in | — | — |
| `front_desk` | — | read, book, check_in, cancel | — | — |
| `biller` | — | read | read, write | — |

On top of the role, **`chart` access always also requires an active `care_team` row** for
that patient. Owners and admins don't read charts unless they also hold a clinical role, as
the minimum-necessary rule requires. A member with `"physician,admin"` gets both.

### 6.3 The one check: `authorized()` (`src/access.ts`)

```ts
authorized(caller, permission, patientId | null, async (db) => { …the work… })
```

It runs in **one transaction**, scoped by RLS to the caller's practice:

1. Read the caller's current `member.role`. No membership, or a role without the permission → `forbidden`.
2. If `patientId` is given: an active `care_team` row must exist → otherwise `forbidden`.
3. Run the work with the same `db`. If the work throws, everything rolls back, including its audit row.

Three places call it, and they're the only three:
- **the grant route**, before any token is issued;
- **`createConnState`**, when each socket opens;
- **every action**, on every call.

### 6.4 The two tokens

| | Rivet token | Identity token |
|---|---|---|
| Minted by | `handle.issueToken({ subject, expiresIn: 300 })` in `src/server.ts`, using the engine credential only the server holds | `auth.api.getToken({ headers })` (Better Auth jwt plugin) |
| Checked by | the Rivet gateway, before your code runs | `identify()` in `createConnState`, through `auth.api.verifyJWT` (signature, `aud`, `exp`), plus `payload.org === key[0]` |
| Grants | `actor_gateway: ["read"]` on **one actor ID**, which permits every action on that actor | nothing by itself; it's who you are |
| Lifetime | 5 min; on expiry the engine closes the socket and RivetKit calls `getToken` again (Rivet docs) | 5 min |
| Sent as | the client's `getToken` | connection `params` through `getParams` (called "each time a new connection is opened": RivetKit `QueryOptions` type) |

The browser never names a user, and it can't name an actor it wasn't granted. Better Auth's
session cookie is HTTP-only and never reaches JavaScript. Neither token is stored anywhere;
they're fetched again on each connect.

## 7. The flows, step by step

### A. Sign in and choose a practice

1. `authClient.signIn.email({ email, password })` → `/api/auth/sign-in/email` → Better Auth
   checks `account.password` and writes a `session` row. The browser gets an HTTP-only cookie.
2. `authClient.organization.setActive({ organizationId })` → sets `session.activeOrganizationId`.
3. From now on every request carries the cookie; nothing else identifies the user.

### B. Open a chart (`usePatientChart(patientId)`)

1. **Grant.** The browser sends `POST /api/rivet/patient-chart { patientId }`. In `src/server.ts`:
   - `session()`: `auth.api.getSession` → `{ userId, organizationId }`. Not signed in → 401. No practice chosen → 409.
   - `check()` → `authorized(caller, { chart: ["read"] }, patientId)`. Off the care team → **403, and no token is issued**.
   - `grant()`: `getOrCreate([org, patientId])`. The **server** builds the key, so a browser can't
     ask for another practice's chart. Then, in parallel: `resolve()` → `actorId`,
     `issueToken` → Rivet token, and `auth.api.getToken` → identity token.
   - Response `{ endpoint, namespace, actorId, rivetToken, identityToken }` with `Cache-Control: no-store`.
2. **Connect.** `createClient({ getToken })`, then `.getForId(actorId, { getParams }).connect()`.
   (Rivet's docs: connect by ID, because resolving by key needs a grant this token doesn't have.)
3. **Gateway.** The engine checks the Rivet token against that actor ID and wakes the actor if it's asleep.
4. **`createConnState`** (`patient-chart.ts`): `identify(identityToken, key[0])` → `{ userId, organizationId, name }`,
   then `authorized(…, { chart: ["read"] }, key[1])`. If either throws, the socket is rejected.
   What it returns becomes `c.conn.state`.
5. **`onConnect`** broadcasts `viewers`, so everyone with this chart open sees who just joined.
6. **`onOpen`** in the hook → `getChart()` → `authorized(read)` → an `audit_event` row
   `chart.read` → allergies and notes.

### C. Edit an allergy

1. The clinician saves → `conn.updateAllergy({ id, expectedVersion: 2, … })`.
2. `UpdateAllergy.parse(input)` (zod). Action arguments come from the network, so they're validated like any request body.
3. `authorized(caller, { chart: ["write"] }, patientId, …)`: role and care team, re-read now.
4. `UPDATE allergy … SET version = version + 1 … WHERE id = $ AND patient_id = $ AND version = 2 RETURNING …`
   - **1 row:** saved as v3. `audit_event` `allergy.update` is written in the same transaction.
   - **0 rows:** read the stored version. If the row is missing → `not_found`. Otherwise →
     `conflict` with `metadata.currentVersion`. Nothing was written. The UI reloads and shows the
     clinician what changed. **No silent merge**, which is what you want for an allergy list.
5. COMMIT. Only then `c.broadcast("allergyChanged", allergy)`, so every open copy updates.
   No one is ever shown a change that later rolled back.

### D. Sign or amend a note

`signNote({ body, amendsId? })` needs `chart:sign`. The INSERT only happens if `amendsId` is
empty or belongs to **this** patient's chart. It writes the audit row `note.sign` or
`note.amend`, then broadcasts `noteSigned`. There is no edit or delete action, and Postgres would
refuse one anyway.

### E. Book an appointment (`clinicDay` [org, clinic, "2026-11-02"])

1. `book({ providerId, roomId, patientId, startsAt, endsAt })` needs `schedule:book`. The times
   are validated as ISO 8601 with an offset.
2. One `INSERT … SELECT` that inserts **only if** the room is in this clinic, the provider is a
   member of this practice, and the start falls on this actor's day **in the clinic's time zone**.
   Otherwise → `bad_slot`.
3. If it overlaps a live booking for that provider or room, **at any clinic**, Postgres raises
   `23P01` (exclusion violation), mapped to `slot_taken`. Each clinic day is its own actor, so two
   clinics could book at the same instant. The constraint is what makes that safe, not the actor.
4. COMMIT, write audit `appointment.book`, broadcast `scheduleChanged` to everyone watching that clinic's day.
5. `checkIn(id)` and `cancel(id)` move `booked → checked_in` and `booked → cancelled`, each with its own permission.

### F. Someone loses access

| What changes | When it takes effect |
|---|---|
| Their `care_team` row ends, or their `member` row is removed or downgraded | **Their next action fails** (checked: "alice's next call after leaving the care team → forbidden") |
| …but their socket is already open | Broadcasts keep arriving until the socket reconnects: **at most 5 minutes**, when the Rivet token expires and `createConnState` re-runs (expiry behavior from Rivet docs, not run here) |
| Their Better Auth session is revoked (sign-out, ban) | No new grants. Tokens already issued work for up to 5 minutes |

If 5 minutes is too long, shorten `RIVET_TOKEN_SECONDS`, or close that user's connections
when you change `care_team` (see [open items](#9-open-items)).

### G. Reconnect

The socket drops (network, token expiry, deploy). RivetKit calls `getToken` and `getParams`;
the hook shares one grant request between the two. `createConnState` runs again: a full
re-check. `onOpen` → `getChart()` again, **because events sent while the socket was down are
not replayed**.

## 8. Running it

```sh
cd research/rivet-clinic
npm install                       # standalone; not part of the syncmesh workspace
export PGHOST=localhost PGPORT=5432 PGUSER=postgres
export BETTER_AUTH_SECRET="$(openssl rand -hex 32)" BETTER_AUTH_URL=http://localhost:5173
export AUTH_DATABASE_URL=postgres://clinic_auth:change-me@localhost:5432/clinic
export APP_DATABASE_URL=postgres://clinic_app:change-me@localhost:5432/clinic
npm run typecheck
npm run db:setup                  # DROPS and rebuilds the "clinic" database
npm run verify                    # 33 checks; needs no Rivet engine
```

Running the real server also needs a Rivet engine with JWT issuance enabled, plus
`RIVET_ENDPOINT` (which includes the engine credential; keep it server-side). For the dev
server wiring, follow `examples/jwt-better-auth` in the Rivet repo (`vite-plugin-srvx`).

Output of the last run (2026-10-30, Postgres 17.11, Bun 1.4.4):

```
PASS  seed through RLS as clinic_app
PASS  alice (physician, care team) may open the chart
PASS  bob (nurse, not on care team) opens chart → forbidden
PASS  carol (front desk) opens chart → forbidden
PASS  dan (other practice) opens chart → forbidden
PASS  identify(alice JWT) → Dr Alice
PASS  dan's JWT used against riverside's chart → forbidden
PASS  tampered JWT → forbidden
PASS  patientChart.createConnState accepts alice
PASS  patientChart.createConnState rejects bob → forbidden
PASS  addAllergy → v1, broadcast allergyChanged
PASS  updateAllergy v1 → v2
PASS  second clinician saves from stale v1 → conflict
PASS  updateAllergy rejects bad input (severity 'extreme') → invalid_value
PASS  signNote + amendment linked by amendsId
PASS  getChart → 1 allergy, 2 notes (audited)
PASS  alice's next call after leaving the care team → forbidden
PASS  clinic_app UPDATEs a signed note (no grant) → permission denied
PASS  even the table owner UPDATEs a signed note (trigger) → append-only
PASS  even the table owner DELETEs audit rows (trigger) → append-only
PASS  DELETE an audit row → permission denied
PASS  RLS: other practice sees 0 of riverside's patients
PASS  RLS: no practice set → sees 0 rows
PASS  book alice 09:00 at North
PASS  book alice 09:15 at SOUTH (other actor, same provider) → slot_taken
PASS  book a North room through the South actor → bad_slot
PASS  book the next day through today's actor → bad_slot
PASS  back-to-back 09:30 is allowed ([) ranges)
PASS  checkIn → checked_in
PASS  list North 2026-11-02 → 2 appointments
PASS  nurse tries to book (no schedule:book) → forbidden
PASS  audit trail: allergy.add, allergy.update, note.sign, note.amend, chart.read, appointment.book, appointment.book, appointment.checked_in
PASS  broadcasts: allergyChanged, allergyChanged, noteSigned, noteSigned, scheduleChanged, scheduleChanged, scheduleChanged

ALL 33 PASSED
```

## 9. Open items

Ordered by how much they matter for patient data.

1. **Run it on a real Rivet engine.** Token expiry closing the socket, `getParams` re-running
   on reconnect, and the hook's reload after reconnect are documented by Rivet but haven't been
   run here. Port `scripts/verify.ts` to a socket-level test like the one in Rivet's
   `jwt-better-auth/tests/smoke.test.ts`.
2. **Enforce two-factor.** The plugin is on, but nothing requires it. Make `session()` in
   `src/server.ts` refuse users without `twoFactorEnabled` (and decide on an enrollment flow).
3. **Audit denied attempts.** A `forbidden` rolls back its transaction, so denied access
   leaves no trace. HIPAA reviews usually want those logged too. Write them from a separate
   connection when `authorized()` throws.
4. **Close sockets on revocation**, so a removed clinician stops receiving broadcasts at once,
   not within 5 minutes. For example, an admin action that tells the chart actor to drop that user's `c.conns`.
5. **Hosting and the BAA.** Self-hosting the Rivet engine keeps it inside your boundary. No
   patient data is stored in Rivet in this design, but it does pass through the gateway. Ask
   Rivet Cloud about a BAA before using it.
6. **Writes from outside the actors** (a portal, an HL7 feed) reach Postgres without telling
   the actors, so live screens miss them until they reload. Either route those writes through
   the actor actions (from the server, with its credential), or add Postgres
   `LISTEN/NOTIFY` → actor broadcast.
7. **Offline.** This is online and real-time; with no connection, nothing can be written.
   Offline charting is the part syncmesh adds on top.
8. **Clinical scope.** Medications, problems, orders, results, encounters and billing tables
   aren't modeled yet (see 5.4 for the pattern).
