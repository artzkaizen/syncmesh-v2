# Auth, permissions and the backend's handling of events — a code-grounded review

Date: 2026-10-05. Source of truth: the code in `packages/` and `apps/` at the working tree on
`api-surface-d26`. No design doc in `research/` or `plan/` was trusted; where a doc and the code
disagree, the code is what is reported. Every inbound byte is treated as hostile.

Competitor sources were read from code: Jazz (`/tmp/jazz-research-20261005` for 2.0-alpha and
`/tmp/jazz-classic-20261005` for 0.20.19), InstantDB (`/tmp/instant-research-20261005`), Zero
(`/tmp/zero-rocicorp-20261005`), Triplit (`/tmp/triplit-20261005`), LiveStore, TanStack DB,
Better Auth, OpenFGA, CASL and Permix from their local clones. Electric, PowerSync and Convex
row-level security were read from their docs.

"Confirmed" means the path was traced end to end in the code. Nothing was executed against a live
Postgres. "Suspected" means the code reads that way but the path was not fully closed.

---

## 1. Verdict

The device-side validator (`engine/src/validate.ts`, `author.ts`, `admit.ts`) is the only place
that enforces anything, and it has real bugs of its own. Every server door accepts weaker evidence
than a device does:

- **The relay** checks only the signature, then stores the event forever and sends it to everyone.
- **The HTTP door** trusts whatever principal the app hands it, often from headers. It commits rows
  to Postgres before the event exists, and leaves writes open in its row-level security.
- **Direct Postgres writes** produce no event and pass no check.

Nobody can tell an author their write was refused. A refused event pins that author's cursor
forever: the event shows as unsent forever and is re-offered on every sync. That is the same
"blocked queue" PowerSync documents as its main failure, the one Zero designed out with its "last
mutation ID advances on error" rule.

The fix is not a new permission language. It is one validation ladder that every door runs (relay,
HTTP, CDC and device) and a **signed verdict** that travels back to the author, so the backend can
reject, the author can roll back, and the queue keeps moving.

---

## 2. How the backend gets an event today: three doors

| Step | Mesh relay (`relay/src`) | HTTP / oRPC door (`orpc` → `drizzle` → `storage`) | Direct Postgres write |
|---|---|---|---|
| Who is the caller | nobody — `join` claims any 32-byte `peerId`, with no challenge (`connection.ts:100-118`, `frames.ts:200`) | whatever `api(request)` returns; can be a static `Api` with no principal (`orpc/src/http.ts:53,67-72`) | nobody |
| Decode, size, rate | yes: 8 MiB cap, a token bucket per **socket** (`connection.ts:156-168`, `limits.ts:38`) | body parsed after the principal (`http.ts:74`) | — |
| Signature | yes (`ingest.ts:37`) | the event is signed by the **server's own** key afterwards (`storage/src/writer.ts:149`) | — |
| Grant, revocation, grace | **no** | the validator runs with the **server** as author (`writer.ts:134-137`) | — |
| Partition granted | **no** | **no** for the caller — the instance comes from the app's resolver; `can()` never checks the caller holds it (`engine/src/can.ts:40-50`) | — |
| Policy (`allow`) | **no** | `actorDenies` → `can(...)` before COMMIT (`writer.ts:93-110,130-133`), skipped when no actor (`writer.ts:97`) | **no** |
| On refusal | a non-fatal `error` frame naming no event; the client closes and reconnects on any error frame (`session.ts:199-201`), then re-pushes (`:145-160`) — a possible loop | Postgres transaction rolled back; 422 `{error: message}`, tag lost (`http.ts:98-100,137`) | — |
| Storage | appended and kept forever (`ingest.ts:46`) | rows COMMIT, **then** `engine.mutate` signs (`writer.ts:142→149`) | rows exist; no event (`dialect-postgres.ts:49,73`, trigger gated on `syncmesh.armed`) |
| Fan-out | to every client whose *self-declared* interest matches (`ingest.ts:52`); across Redis, presence, digest and snapshot go to everyone unverified (`fan-in.ts:47`) | the fold, then the relay | never |

Only a device runs the full ladder: `admit.ts:127-147` → `validate.ts:105-134`, in the order
signature → grant → device → revocation → grace → partition → columns → policy → park in quarantine.

---

## 3. Can the backend reject? Should it? How does it roll back?

### Today

- **The relay cannot reject on authority grounds.** It has no validator.
- **A device can reject**: it parks the event in quarantine (`admit.ts:162-185`), and its cursor for
  that author stops **below** the event (the comment at `admit.ts:119-127` and
  `transport/src/holdback.ts:8-15`).
- **Nothing tells the author.** `client/src/sync-state.ts:8-13` says so outright: "There is
  deliberately no `"rejected"`... a refused write is indistinguishable from one still in flight."
- **Confirmed consequence.** `ackedThrough` is the maximum acknowledged sequence (`sync-state.ts:63-68`).
  A peer's cursor never passes a refused event, so for every peer that refused it, that event and
  **every later event** from the author read as `"local"`. They are re-offered on every session,
  for the life of the device. One bad write poisons the outbox's status.
- **The only rollback is `correct()`** (`engine/src/authority.ts:110-160`). It is an
  authority-signed overwrite plus a `_corrections` row. A watchdog or an operator has to call it.
  Nothing calls it on refusal. It cannot "undo" an insert the server never folded, unless someone
  writes a compensating delete by hand.
- **Refusals are retried after every batch that folds anything** (`quarantine.ts:204-292`,
  `withRetry`). A refused event can be admitted later when state changes, which is deliberate. But
  the verdict an author would need is never final.
- **The HTTP door does roll back correctly** for a policy denial: `Refused` is thrown inside
  `sql.begin` (`capture.ts:197,206-208`). But it commits rows and then signs (`writer.ts:142→149`),
  so a failure in `engine.mutate` leaves committed rows with no event and returns a 422.

### What every competitor does, for calibration

| System | Server rejects? | What the author sees | Rollback | Queue after a reject |
|---|---|---|---|---|
| Zero (custom mutators) | yes: the server mutator throws | `mutate().server` promise, `{error:'app'}` | the optimistic write is dropped when the server's last mutation ID passes it | **advances** — the error is recorded, the next mutation proceeds (`process-mutations.ts:347-420`) |
| Jazz 2 | yes: the whole transaction `Fate::Rejected(AuthorizationDenied)` | a rejected fate | cascades to dependent transactions | advances |
| Jazz Classic | **no** — the sync server stores and relays invalid-role transactions | nothing | each reader ignores invalid transactions when parsing | n/a |
| InstantDB | yes: CEL check inside the JDBC transaction; any failure rolls back all | the `transact` promise rejects; error subscribers fire | the pending mutation is deleted and the optimistic state recomputed | advances |
| Convex | yes: `throw` | promise rejects | none needed (no optimistic writes by default) | n/a |
| PowerSync | your `uploadData` backend | a 4xx **blocks the upload queue** (their docs warn of exactly this) | the next checkpoint overwrites local state | blocked unless you return 2xx with the error in the body |
| Triplit | yes: `WritePermissionError` | `onFailureToSyncWrites` | none automatic; the write stays in the outbox | app must clear it |
| TanStack DB | your `onInsert`/`onUpdate` throws | `isPersisted.promise` rejects | optimistic state rolled back | advances |
| **syncmesh today** | relay: no; device: parks | **nothing** | none automatic | **pinned forever** |

### What it should be

**Should the server reject?** Yes, and at every door. The relay is the one peer that sees every
write. A relay that stores what every honest device will quarantine is paying storage and fan-out
to deliver an attack. Jazz Classic made this exact choice and paid for it in bandwidth. But
rejection has three different meanings, and each needs a different mechanism:

| The rule is… | Example | Mechanism | Rollback |
|---|---|---|---|
| **Mechanical, deterministic** — signature, grant, partition, columns, `allow` | a viewer edits a product | **reject**: every door runs the same ladder; refusal becomes a signed verdict | the author un-folds the event and anything built on it |
| **Must never be visible, even briefly** | unique name, payment, inventory reservation | **authority procedure** — no event exists until the authority says yes | none needed |
| **Eventually true, business judgment** | price below floor, over a daily limit | **admit, then correct** | the authority overwrite folds everywhere |

The current code has the second and third, but not the verdict loop the first one needs.

---

## 4. Confirmed findings, ranked

Severity is for a multi-tenant deployment with a public relay. Each finding has a repro idea.

### Critical — confidentiality and integrity at the relay

1. **The relay serves the whole room to anyone.** `catchup.ts:86-96` runs `store.allSince(theirs)`,
   filtered only by the client's *own optional* interest. Every device's grant (account, role,
   claims, partitions) is on the first page (`catchup.ts:56,100`). Blobs are fetched by hash with no
   grant check (`ingest.ts:108-111`). There is no encryption anywhere in `packages/`.
   *Repro:* `joinFrame([1], randomPeer, new Map())`.
2. **No peer authentication on join.** `peerId` is 32 bytes, unproven (`frames.ts:200`). Joining as
   a victim closes the victim's socket (`connection.ts:107`) and broadcasts cursors in their name
   (`:118`), which forges the victim's `delivered` state on every client.
   *Repro:* loop `join` with the victim's id.
3. **The relay stores and fans out unauthorized events.** `ingest.ts:37-52`: verify signature, dedup,
   append, broadcast. No grant, partition, policy or revocation check.
   *Repro:* a fresh keypair signs an insert into another org's partition or into `_policy`; the
   relay acks it and keeps it forever.
4. **A forged grant suppresses any device's real grants.** `grant-cache.ts:33-39` reads `device` and
   `issuedAt` without verifying the signature (`readGrantOrigin`, `wire/grant.ts:137-158`). Newest
   wins, and the device is attacker-chosen.
   *Repro:* send `[core{device: victim, issuedAt: 9999-…}, junk sig]`; the victim's real grants are
   never forwarded again, so every joiner quarantines the victim's events on `NoGrant`.
5. **Redis is a trusted channel with no authentication.** The 16-byte tag only drops echoes
   (`redis-fanout.ts:43-47`). `fan-in.ts:47` sends non-`relayed` frames to all clients unverified.

### Critical — the HTTP door

6. **The principal comes from headers in the reference server.** `apps/chat/src/server/server.ts:237-244`
   reads `x-account`, `x-role` and `x-partition`, with `Access-Control-Allow-Origin: *`.
7. **No principal means authority power.** With a static `Api` or `meshApi` without `as`,
   `actorDenies` returns `undefined` (`writer.ts:97`), and the event is authored by the authority, so
   `global` tables and every author-based rung pass.
8. **The caller's partition is never checked against anything the caller holds.** Any role that
   satisfies a rule in one org works in every org it names (`engine/src/can.ts:40-50`).
9. **Rows commit before the event exists** (`writer.ts:142→149`). A failure in `engine.mutate`
   leaves rows in Postgres that no peer will ever see.
10. **Concurrent transactions on one handle hang the driver.** `begin` awaits `txTail` and only then
    replaces it (`drizzle/src/proxy.ts:72-97`). Two `begin`s pass together, the second overwrites
    `openTx`, and the first `commit` waits on the second's gate forever. Handles are shared per
    `(instance, principal)` (`client/src/handles.ts:58-67`).
    *Repro:* `Promise.all([api.x.create(a), api.x.create(b)])`.
11. **Writes that don't look like writes escape capture.** `isWrite = /^\s*(insert|update|delete)\b/i`
    (`proxy.ts:35`). A `WITH … INSERT`, a leading comment, or `SELECT fn()` that writes commits with
    no event and no `allow` check.
12. **Row-level security is open for writes and fails open in two places.** Writes:
    `WITH CHECK (TRUE)` / `USING (TRUE)` (`storage/src/rls.ts:219-224`). Reads:
    - `not(...)` with no principal set evaluates to TRUE (`rls.ts:181`).
    - A missing partition setting shows every instance (`rls.ts:211`).
    - A superuser bypasses everything, and the chat compose file connects as the image superuser.
13. **Reads and writes enforce different rules.** Reads compile the bundled `allow`
    (`rls.ts:237`, `drizzle/src/read.ts:50`); writes prefer the synced `_policy` (`can.ts:43`).
    After a policy publish, the read rules and write rules diverge.
14. **Error messages leak SQL and parameters.** Drizzle's `DrizzleQueryError` message (`Failed query: … params: …`)
    is returned verbatim (`http.ts:94,100`). A primary-key violation also acts as a row-existence
    oracle that row-level security can't hide.

### High — the device validator itself (the code every honest peer trusts)

15. **`rowIs`, `owner` and `claimEquals`/`claimHas` read the incoming patch before the stored row.**
    `cell()` iterates `[ctx.patch, ctx.row]` (`policy/src/evaluate.ts:75-79`).
    - **Lifecycle gate bypass:** `update: rowIs({status: "draft"})` passes for a patch that sets
      `status: "draft"` alongside the change it wanted to make.
    - **Ownership hijack:** `update: owner("createdBy")` passes for a patch that sets `createdBy` to
      the attacker.
    - The Postgres compiler (`rls.ts`) has no patch, so the server and the device disagree on the
      same rule.

    Instant's split of `data` (stored) versus `newData` (after the write) and Jazz 2's
    `whereOld`/`whereNew` exist precisely to make this unambiguous.
16. **Immutable columns are not enforced anywhere.** A grep for `immutable` in `packages/*/src`
    finds nothing, so `owner()` has no protection against item 15.
17. **No rules means allow.** `checkPolicy` returns ok when `rules === undefined`
    (`engine/src/validate.ts:270`); row-level security writes `TRUE` too (`rls.ts:208`). This is
    InstantDB's most criticised default. Triplit, Jazz 2 and Convex-with-helpers all default to deny.
18. **No grant configured means no policy at all.** With `grantFor: null`, `checkAuthor` returns
    `undefined` (`author.ts:39-40`), and `checkPolicy` skips (`validate.ts:270`). That is the
    intended "trusted mesh" mode, but nothing at construction forces it to be a conscious choice.
19. **One grant per device, so one role across every partition.** `wire/src/grant-registry.ts`
    (keyed by `grant.device`) and `relay/src/grant-cache.ts` both keep only the newest grant per
    device.
    - An owner of shop A and a viewer of shop B on one phone: the newer grant **replaces** the
      older, and shop A disappears.
    - A grant has one `role` for all its `partitions` (`wire/src/grant.ts:14-24`).
20. **The relay ignores expiry; devices use their own clock.** The relay never reads `expiresAt`
    and pages expired grants forever. The device checks expiry against its local clock (`now`) but
    checks revocation and grace against the **author's own** HLC stamp (`author.ts:79-80,129`).
    Jazz Classic's equivalent is the one hole the Jazz research flagged: backdating. An author with
    a skewed clock can write "before" its revocation.
21. **Equivocation.** Dedup is by `peerId-seq` (`ingest.ts:43-45`). Two different signed events with
    one seq: the first kept wins, and two relays can disagree forever.

### Medium — robustness

- Rate limits are per socket, not per peer or IP (`connection.ts:67`).
- Room queues and pre-open buffers are unbounded (`room.ts:221`, `serve.ts:224`).
- Repeated `join` leaks `room.clients` entries and amplifies every broadcast (`connection.ts:106-111,187`).
- Any path opens a new room, and so a new SQLite file (`posture.ts:55`).
- The HTTP handle cache grows without bound (`handles.ts:58-67`).
- An `EmptyMutation` still commits non-schema changes (`capture.ts:186-200`).
- Store error text is echoed to clients (`catchup.ts:88`, `ingest.ts:71`).
- Suspected:
  - the fold's upsert under `FORCE ROW LEVEL SECURITY` with no settings may fail (`projection.ts:53`);
  - a row moving partition halts the CDC loop on `WrongPartition` (`cdc/src/capture.ts:176-177`).

---

## 5. What the field does — the patterns, side by side

| | Identity input | Rules declared | Where enforced | Read model | Write model | Lookups in rules |
|---|---|---|---|---|---|---|
| **Jazz Classic** | an account keypair; Better Auth plugin **escrows the secret** (sent in plaintext in `x-jazz-auth`, stored encrypted with the auth secret) | group roles: reader, writer, writeOnly, manager, admin; `extend` inheritance | every client, cryptographically; the server relays everything | encryption: the read key is sealed to members, and rotates on removal | signatures plus "role at the transaction's own time" | none (walk references) |
| **Jazz 2** | JWT from any issuer (Better Auth `jwt()` + JWKS); an account can link several identities; a local-first identity root | `allowRead/Insert/Update/Delete` with `.where`, `exists`, `allowedTo.read("project")` with `maxDepth`, `whereOld`/`whereNew`, `session.where({"claims.role":…})` | the server only; `canX()` on the client returns `"unknown"` offline | the server narrows each subscription | transaction rejected as a whole, cascading to dependants | `exists` on relations, bounded depth |
| **InstantDB** | magic code, OAuth, `createToken`, guests; no Better Auth | `instant.perms.ts`: CEL per namespace (`view/create/update/delete`), `$default`, `bind`, `fields`, `ruleParams`, `link`/`unlink` | the server only (Java CEL); the client never evaluates | fetch, evaluate per row, silently filter (push-down to SQL behind a flag) | pre-checks, write, post-checks for create, all in one transaction | `data.ref('a.b')`, `auth.ref('$user…')` — unbounded graph walks |
| **Zero** | an opaque token or cookie forwarded to *your* endpoints | plain TypeScript: read helpers that rewrite queries, write helpers that assert | your server (`/query`, `/mutate`) | `defineQuery` returns a rewritten query | `defineMutator` runs on both client and server; the server throws to reject | `.one()`, `related`, `whereExists` |
| **Triplit** | JWT; roles matched from claims | schema `permissions[role].{read,insert,update,postUpdate,delete}.filter` | the server only | the filter is ANDed into the query | the old row for `update`, the new row for `postUpdate` | `exists()` subqueries |
| **PowerSync** | JWT via JWKS | sync streams: `WHERE owner = auth.user_id()`, subqueries | the server builds buckets | precomputed buckets | your backend | SQL subqueries |
| **Electric** | your cookie or header | your proxy sets `where` and `params`, or a gatekeeper signs a shape JWT | your proxy | a shape per table | your API | none |
| **Convex** | `ctx.auth.getUserIdentity()`, Better Auth component | code; optionally `wrapDatabaseReader/Writer` rules | the server | silent filter | throw | `db.get`, indexes |
| **LiveStore** | `syncPayload` or forwarded cookie | `validatePayload` per connection, `onPush`/`onPull` | the sync backend | per store: the store id *is* the tenant | `onPush` throws | none |
| **Better Auth** | sessions in the database; `jwt()` plugin, **EdDSA/Ed25519 by default**, JWKS | `createAccessControl({resource: actions[]})` statements, `organization` members, roles, teams | in-process | — | — | — |
| **CASL** | — | rules as JSON `{action, subject, conditions, fields, inverted, reason}`; `packRules` | anywhere; `accessibleBy` turns rules into a database query | conditions as query | conditions on the object | none |
| **OpenFGA / SpiceDB** | — | relation tuples plus `editor from parent`; CEL conditions | a central check service | `ListObjects` | `Check` | graph traversal |
| **Permix** | — | typed action tree; closures | in-process; `dehydrate` turns closures into booleans | — | — | — |

**Your own idioms, from your repos:**
- otterdeploy: Better Auth `createAccessControl` statements, an `authorizeCapability(actor, {scope, mode, permission})` → `{allowed, status, reason}` shape, and oRPC typed `.errors()` middleware.
- kaitosec: SpiceDB with an outbox drainer that fails closed.
- procuris: `customSession`, `admin`, `apiKey`.

**The laws every safe system converged on:**
- default deny;
- deny overrides allow;
- a rule is a pure function of the request plus *pre-fetched* state;
- rules are serializable data;
- the old row and the new row are named separately;
- claims are bound from the authenticated connection, never from input (Jazz 2 INV-RLS-18);
- a rejected write is recorded and the queue moves on (Zero, Jazz 2, Instant).

**What only a mesh needs, and nobody else has:**
- verification without a server: Jazz Classic's signatures and our grants;
- rules a peer can evaluate with only what it holds: no `ref()` walks, because a missing link reads
  like an absent one (Instant's own weakness for partial replicas);
- a time no author can backdate.

---

## 6. Recommended design

Three layers. Each answers one question, and none reaches into another.

### Layer 1 — Identity: who is this human (Better Auth, the Jazz 2 way)

Better Auth stays the identity provider and never touches the data plane. Do **not** copy Jazz
Classic's key escrow. Copy Jazz 2: Better Auth's `jwt()` plugin (EdDSA by default) issues a
short-lived JWT, and the server exchanges it for a grant.

```ts
// server — one route; Better Auth answers "who", the issuer answers "what this device may do"
export const grants = os.$context<{ headers: Headers }>()
  .use(requireSession)                                   // auth.api.getSession → ORPCError UNAUTHORIZED
  .route({ method: "POST", path: "/mesh/grants" })
  .input(z.object({ device: PeerIdSchema, proof: DeviceProofSchema }))   // device signs a server nonce
  .errors({ NOT_A_MEMBER: {}, DEVICE_PROOF_INVALID: {} })
  .handler(async ({ input, context }) => {
    verifyDeviceProof(input.device, input.proof, context.nonce);         // binds the key, not just a claim
    const memberships = await auth.api.listMembers(/* the user's orgs */);
    return memberships.map((m) =>                                         // one grant PER partition
      issueGrant(issuer, {
        account: context.user.id,
        device: input.device,
        partition: `org:${m.organizationId}`,
        role: m.role,
        claims: { permissions: flatten(ac, m.role) },                    // createAccessControl statements, flattened
        validFor: Temporal.Duration.from({ hours: 12 }),
      }),
    );
  });
```

The rule is that every claim a peer acts on is signed. A cookie can open the HTTP door. It can never
admit a write on a BLE link.

### Layer 2 — Rules: what any holder may do (InstantDB's file shape, Jazz 2's semantics, deterministic only)

One rules value per schema. It reads like `instant.perms.ts`, but it compiles to the existing
`PolicyNode` AST, so it stays data and evaluates the same on every peer.

```ts
export const rules = defineRules(schema, ({ role, claim, old, next, account, deny }) => ({
  $default: deny(),                                   // default-deny, stated
  products: {
    read:   role("viewer"),
    insert: all(role("editor"), next.eq("createdBy", account)),     // `next` = after the write
    update: all(
      role("editor"),
      old.eq("archived", false),                      // `old` = the stored row, never the patch
      next.unchanged("id", "createdBy"),              // immutables, enforced by the ladder
    ),
    delete: any(role("owner"), all(role("editor"), old.eq("createdBy", account))),
  },
  invoices: {
    update: deny({ because: "invoices are corrected by the office" }),   // the reason rides the verdict
  },
}));
```

What changes from the code today, and why:
- **`old` and `next` replace the single `cell()` lookup.** This fixes findings 15 and 16. It matches
  Instant's `data`/`newData`, Jazz 2's `whereOld`/`whereNew`, and Triplit's `update`/`postUpdate`.
- **Default deny, including tables with no block.** This fixes finding 17.
- **`deny({ because })`.** The reason is carried in the verdict, so a refusal says why.
- **No `ref()` or graph walks.** A peer holding a partition can't prove a link is absent.
  Relationships are flattened into grant claims at issuance, like a Cedar entity slice. Jazz 2's
  bounded `exists` stays an authority-only option, used inside `.authority()` procedures only.
- **One compile target per door, from the same AST.** The device evaluator, the relay validator, and
  Postgres row-level security for reads *and* writes all compile from it. Writes get a real
  `WITH CHECK` using `old`/`next`. Settings fail closed: no settings means FALSE, never `IS NULL OR`.
  Row-level security reads the synced `_policy`, not the bundled one (finding 13).

### Layer 3 — Grants: signed, per partition, and delegable (our own layer)

```ts
interface Grant {
  v: 2;
  account: string;
  device: PeerId;
  partition: PartitionKey;        // ONE partition per grant: registries key (device, partition)
  role: string;
  claims: JsonObject;             // flattened statements, member ids, …
  issuedAt: Instant;
  expiresAt: Instant;
  issuer: PeerId;                 // the root issuer, or a delegate
  chain?: GrantWire;              // the delegate's own grant, carrying `mayIssue: { roles, maxDepth: 1 }`
}
```

- **Keyed by `(device, partition)`**, in the device registry *and* the relay cache. This fixes
  finding 19.
- **Verified before it is cached anywhere**, relay included. This fixes finding 4.
- **Delegation** (Jazz Classic's invite-as-keypair, made explicit): an owner's grant can carry
  `mayIssue`, so an offline `share()` mints a grant on the device, and the chain is verified to the
  root. Depth is capped at 1, roles can be attenuated but never raised.
- **Time that can't be backdated.** Revocation and grace compare against the later of the author's
  HLC and the receiver's **last authority-stamped checkpoint** for that partition. An author can't
  claim "before the revocation" once a peer has seen an authority checkpoint dated after it. This
  fixes finding 20.

### The ingest pipeline: one ladder, every door

```
frame → size/rate (per peer and per IP, not per socket)
      → authenticated link: the peer signs the relay's nonce in `join` (fixes 1, 2)
      → decode → signature
      → grant(device, partition) verified → revocation → grace (authority-stamped time)
      → partition held by THIS caller → columns → rules(old, next)
      → equivocation check: same (peer, seq) with a different hash ⇒ evidence, ban the device
      ─ admitted → store → fan out ONLY to links whose grants hold that partition (fixes 1)
      ─ refused  → do NOT store or forward; record a signed verdict (below)
```

The relay runs `createValidator` with the same schema and rules. Grants travel first, as today, so
the relay can judge events. Catch-up and live fan-out filter by the **joiner's verified grants**,
not by its self-declared interest. Redis frames carry an HMAC with a node key, and every event is
re-validated on arrival. A peer never trusts another node's verdict. The HTTP door runs the same
ladder, with the caller's principal as author context, and **signs the event inside the Postgres
transaction**, before COMMIT. A failure to sign rolls back the rows (fixes finding 9).

### Rejection, rollback and the queue: the verdict loop

Every peer that judges an event can produce a verdict. Only the authority's verdict is **final**.

```ts
// a reserved, authority-signed row in the partition — it travels like data
_verdicts: { event: EventId, author: PeerId, seq: SeqNum,
             outcome: "refused", rung: "policy" | "grant" | …, because?: string, at: Instant }
```

1. **The cursor advances past a final refusal**, the way Zero advances its last mutation ID on
   error. The verdict *is* what the cursor covers. The queue never pins, and the author's later
   writes become `delivered`. This fixes the stuck outbox in §3.
2. **The author rolls back automatically.** When `_verdicts` names one of its own events, the engine
   re-folds the affected rows without that event, plus any later events of its own that touched
   those same rows and no longer validate (Jazz 2's cascade). Rows return to their pre-write state.
   The user's input is kept in `$drafts`.
3. **The status gains its missing value.** `SyncState` adds `"refused"` with `{ rung, because }`.
   The current comment says it is unobservable, and with verdicts it becomes observable.
4. **Non-final refusals** (a peer that only lacks a grant it hasn't received yet) stay in quarantine
   and are retried, as today. They are never reported to the author as a refusal, because the
   authority may still admit them.
5. **Business-rule violations are not refusals.** They stay admit-then-`correct()`. A `_corrections`
   row is already the right shape.
6. **Authority procedures need none of this.** No event exists until the authority commits, which
   is already correct in the code.

This gives every write one of four outcomes the author can see: `local` → `delivered` → (`refused` +
rolled back) or (`corrected` + reason). The HTTP door maps these to typed oRPC errors
(`.errors({ POLICY_DENIED: { data: z.object({ rung, because }) } })`) instead of a tagless 422.

---

## 7. Order of work

1. **Relay: authenticate the peer on join; fan out and catch up by the joiner's verified grants;
   verify grants before caching.** Findings 1–4. Until this lands, a public relay is an open
   database.
2. **HTTP door: require a principal (no `as` fails at construction); delete the header-trust example;
   sign inside the transaction; fix the `begin` race; detect writes by capture, not regex.**
   Findings 6–11.
3. **Rules: `old`/`next`, immutables, default deny, `because`; one compiler per door; row-level
   security fails closed and reads the synced `_policy`.** Findings 12–17.
4. **Grants v2: per partition, delegation chain, authority-stamped time.** Findings 19–20. This
   changes the wire, so the grant vectors must be regenerated.
5. **Verdicts: `_verdicts`, cursor advance, author rollback, `refused` state.** §3.
6. **The relay runs the full validator; equivocation becomes ban evidence.** Finding 21, and the
   quarantine at the relay.
