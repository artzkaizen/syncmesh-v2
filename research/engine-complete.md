# syncmesh — the complete engine, back to front (v2, challenged)

**What this is.** The whole sync engine specified in one file: every layer, from the bytes on the
wire to the React hook, plus every public export, client and server. **It is a design, not
code.** Items marked ★ don't exist in the code yet. Everything unmarked is shipped on `main`
(`638eed6`, 2026-09-29).

**Revision (2026-10-05, after review):** procedures use `main`'s unified `procedure()`: the prefix is
the contract, and `.server(fn)` replaces `.authority()` + `handlers` as a terminal; one chain each, `.client` / `.server` /
`.handler`, split at build time like TanStack Start (§4, §9). `judge`, `settle`, `handlers`, `hooks`
and `watchdogs` are gone. Grants send seconds plus `validFor` on the wire (§7.3). `drizzleTable` is
never spread (§6). Every example shows its imports (§7.2, §20). Names follow the naming skill
(`main:.agents/skills/naming/SKILL.md`): no new `*Of`/`*For` helpers, and collision-registry names
(`syncOf`, `scopeOf`) are renamed where this design touches them.

**How it was made.**
1. **Read.** 23 sync engines, each read from source into a dossier with `path:line` citations, in
   `research/engines/`. Those dossiers are the evidence; this file is the only thing to read.
2. **Draft.** A first draft (v1) was written from them.
3. **Attack.** Three adversarial reviews tried to break v1 on security, distributed correctness
   and API quality. They found 11 critical problems, 25 high or medium ones, 9 contradictions in
   the text and 15 places where v1 broke a recorded preference or a shipped shape.
4. **Rewrite.** This v2 fixes all of them. §27 lists each finding and where it was fixed; §28
   lists what is still open.

**Engine tags** used throughout:

| Tag | Engine | Tag | Engine | Tag | Engine |
|---|---|---|---|---|---|
| Z | Zero | P | PowerSync | A | Automerge |
| R | Replicache | L | LiveStore | Y | Yjs + Hocuspocus |
| C | Convex | Q | TanStack DB | O | Loro |
| I | InstantDB | J2 / J1 | Jazz 2 / Jazz Classic | CR | cr-sqlite |
| T | Triplit | D | Ditto | TB | TinyBase |
| E | ElectricSQL | V | Evolu | CD | PouchDB / CouchDB |
| X | RxDB | LB | Liveblocks | FS | Firestore |
| S | syncmesh (this repo) | BA | Better Auth | TU | Turso / SQLSync |

---

## Part I — The model

### 1. The one idea

**Every peer folds every write it can verify immediately. The authority is the only judge whose
verdict is final.** The authority delivers its verdicts inside a signed, hash-chained checkpoint,
so a verdict can't be withheld, reordered or forged. Each device keeps **a base**, the state as of
the last checkpoint and certified by its digest, and **everything above the base** (its own writes
and other peers' writes not yet judged). A refusal is undone by recomputing from the base. Nothing
is ever inverted.

This is Jazz 2's model (one authority, a typed accept or reject per transaction, settled state kept
apart from the pending overlay) and Zero's model (results delivered as replicated data, a queue
that never blocks), carried onto a mesh where peers sync with each other for weeks without the
server. Ditto, LiveStore, PowerSync and syncmesh v0 all fail this: refusals are silent or block the
queue.

### 2. Invariants

| # | Invariant | Breaks it (code) |
|---|---|---|
| 1 | Every write is accepted locally, offline or not | Z refuses writes after 60 s offline |
| 2 | A write is one signed event, numbered per `(author, partition)` ★, deduplicated everywhere, with the same outcome on resend | I, T and P re-execute resends |
| 3 | The same ladder runs at every door: device, relay, HTTP, CDC | S relay checks the signature only |
| 4 | A peer serves a partition's bytes only to links whose verified grants cover that partition | S serves the whole room |
| 5 | Every write gets exactly one final outcome, from the authority: accepted or refused | S, D, L, Y: silence |
| 6 | A refusal never blocks the queue | P, L, Q, T, X block |
| 7 | Rollback recomputes from the certified base | L inverts changesets |
| 8 | No input the author chooses decides a security question: clocks, `deps`, ids in frames, grant dates | S, J1 (author time), A and Y (self-asserted ids) |
| 9 | Rules see the stored row (`old`) and the proposed row (`next`) separately | S reads the patch first |
| 10 | Default deny | I, C helpers |
| 11 | A peer's verdict is advice. Only a covering checkpoint makes an outcome final | v1 (peer-final verdicts diverge) |

### 3. Roles and topology

| Role | Holds | Does |
|---|---|---|
| **device** | its Ed25519 key, grants per partition | writes, folds, validates (advice), serves covered partitions to covered links |
| **authority** | `trust.authority` key, one per deployment | judges every event (guards + replay), emits the checkpoint chain, runs `.server` steps |
| **issuer** | `trust.issuerKey` (often the same server) | mints root grants |
| **delegate** | a grant with `mayIssue` | mints constrained child grants offline (§5.4) |
| **checkpointer stand-in** ★ | a key the issuer certified | emits checkpoints while the authority is down (§11.7) |
| **relay** | a `relay`-role grant per partition it carries ★ | stores and forwards after the ladder; serves catch-up by grants |
| **thin client** | a session only | procedures run on the server as the caller |

```
              authority ── checkpoint chain ──▶ everyone (signed, hash-chained)
                 ▲  events, signed authority calls
         relay ◀─┴─▶ relay        (each holds relay grants, runs the ladder)
           ▲            ▲
  phone ◀─BLE─▶ phone ◀─LAN/AWDL/Wi-Fi Aware─▶ laptop (OPFS leader + tabs)
```

### 4. Where code runs: one chain, read top to bottom

v1 and the first v2 spread write logic over five places: a shared `.handler`, server `handlers` in
a `*.server.ts` file, a per-table `judge`, `watchdogs` and `hooks`. A developer couldn't see what
runs where. That's gone.

**Every procedure is one `procedure()` chain (§9).** Its prefix is the contract (what it is); its
terminals are the implementation (what it does, and where). The chain says, step by step and in execution
order, what runs on the device and what runs on the server. A build plugin splits the two, exactly
as TanStack Start's compiler does with `createServerFn` and `createMiddleware().client().server()`
(`start-plugin-core/src/start-compiler/handleCreateServerFn.ts`, `handleCreateMiddleware.ts`).

| The chain contains | On the device | On the server | Offline |
|---|---|---|---|
| `.handler(fn)` | runs `fn`: the write lands now, as one signed event | **replays `fn`** with the same input against authoritative state | works |
| `.server(guard)` then `.handler(fn)` | runs `fn` (the guard is stripped from the device bundle) | runs `guard`, then replays `fn` | works; the write stays pending until the server judges it |
| `.server(fn)` as the last step | an RPC stub, so the call goes to the server | runs `fn` | fails now with `AuthorityUnreachable` (or queued with `queuedLink`) |
| `.client(fn)` before any of the above | runs `fn` first (device-only work: a draft, a toast) | stripped | — |

That is the whole model. Zero runs one mutator on both sides and lets the server override it;
Replicache runs the server copy of a mutator by name at its push endpoint; TanStack Start splits
`.client()` and `.server()` halves at build time. This takes all three and puts them in **one
visible chain**.

**What the server's replay decides:**

| Replay result | Outcome | Author sees |
|---|---|---|
| same effects as the event | `accepted` | the write stays |
| different effects (state moved underneath it, e.g. a rank or a stock count) | `corrected`: the server's effects win and are written as an authority event | the row updates to the server's result; `correction.reason` = `"replayed"` (Zero: the server result wins on rebase) |
| the guard or the handler throws a declared error | `refused` | the write is rolled back; the typed error goes to the author |
| unknown procedure name | `refused` (`UnknownProcedure`) | — |

The replay is what makes the procedure label on an event trustworthy. A forged event that claims
`issues.create` but carries other effects is corrected or refused at the server.

**Determinism.** Handlers take `id()` and `now` from the context. Both are derived from the event
(`id()` from `(author, seq, n)`, `now` from the event's stamp), so the device run and the server
replay compute the same thing. `crypto.randomUUID()` and `Temporal.Now` inside a handler are a lint
error.

**`permissions` rules still exist** because they are the only check a phone can run offline against
another phone's write. They read only deterministic inputs (§8.3), so every peer reaches the same
answer. Anything that needs state or secrets goes in a `.server` guard. The v1 `settle` option,
`judge`, read sets, `hooks` and `watchdogs` are all deleted.

**Security never depends on the bundle split.** Stripping `.server` code keeps secrets and size out
of the client bundle. Enforcement comes from the server's replay and guards, which a modified
client can't skip.

### 5. Packages

All shipped on `main` unless marked: `kernel`, `temporal`, `result`, `wire`, `policy`, `schema`,
`engine`, `storage`, `drizzle`, `transport`, `transports`, `ble`, `relay`, `cdc`, `client`,
`orpc`, `react`, `tanstack-db`, `devtools`, `docs`, plus the adapters `browser`, `sqlite-wasm`,
`sqlite-expo`, `sqlite-node`, `sqlite-bun`, `postgres`, `react-native`, `lan-node`, `relay-node`,
`cloudflare-do`.

New: **`@syncmesh/auth`** ★ (identity on-ramps), **`@syncmesh/vite`** ★ (the build plugin that splits
`.client` and `.server` code, §9.3) and **`@syncmesh/testing`** ★ (mock authority and the test
harnesses). §23 has every export.

---

## Part II — Definition

### 6. Schema

```ts
// sync/schema.ts — a module const
import { accounts, drizzleTable, global, ladder, local, partition, syncSchema, t, user } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import * as z from "zod";
import * as db from "../db/tables.js";                 // the app's Drizzle tables, unchanged

export const workspace = partition("workspace", {
  roles: ladder("owner", "admin", "member", "guest"),  // senior first
  claims: z.object({                                    // ★ §7.3: declared, typed, signed into each grant
    department: z.enum(["sales", "eng", "ops"]),
    plan: z.enum(["free", "pro"]),
  }),
  lease: Temporal.Duration.from({ days: 7 }),           // ★ §13.6
});

export const schema = syncSchema({
  tables: {
    // drizzleTable returns the whole entry — { columns, partition, permissions, … } — so there is nothing to spread
    issue: drizzleTable(db.issue, {
      partition: workspace,
      merge: { views: "counter" },
      relations: ({ one }) => ({                        // ★ §8.7: what an issue points at, Drizzle-shaped
        project:  one(db.project, { from: db.issue.projectId }),    // `to` defaults to db.project's primary key
        assignee: one(accounts,   { from: db.issue.assigneeId }),   // the account in assigneeId
      }),
      access: ({ shared, any }) => ({                   // ★ §8.7: who counts as a viewer or editor
        viewer: any(shared({ grantedBy: "editor" }), "assignee", "project.members"),
        editor: any("assignee", "project.admins"),
      }),
      permissions: ({ role, account, old, next, claims, is, any, all, except }) => ({
        read: any(
          role("admin"),                                // role
          old.creatorId.equals(account),                // row: what they created
          is("viewer"),                                 // relation (§8.7)
          claims.department.equals(old.department),     // attribute: the caller's department is the row's (§7.3)
        ),
        insert: { member: next.creatorId.equals(account) },   // the authority's own inserts skip permissions (§8.3)
        update: all(next.estimate.atMost(100), {        // the limit applies to every role, owners included
          admin:  except(["creatorId", "createdAt"]),
          member: { when: is("editor"), columns: { title: old.creatorId.equals(account), status: true } },
        }),
        delete: { admin: true, guest: old.creatorId.equals(account) },   // safe: no update entry can change creatorId (§8.3)
      }),
    }),
    project: drizzleTable(db.project, {
      partition: workspace,
      relations: ({ many }) => ({
        members: many(accounts, { through: db.projectMember, from: db.projectMember.projectId, to: db.projectMember.accountId }),
        admins:  many(accounts, { through: db.projectMember, from: db.projectMember.projectId, to: db.projectMember.accountId,
                                  where: { role: "admin" } }),   // keys typed from projectMember's columns
      }),
      permissions: () => ({ read: "guest", insert: "admin", update: "admin", delete: "admin" }),
    }),
    projectMember: drizzleTable(db.projectMember, {
      partition: workspace,
      permissions: () => ({ read: "member", insert: "admin", update: "admin", delete: "admin" }),
    }),
    folder: drizzleTable(db.folder, {
      partition: workspace,
      relations: ({ one }) => ({ parent: one(db.folder, { from: db.folder.parentId }) }),
      access: ({ shared, any, via }) => ({
        viewer: any(shared({ grantedBy: "viewer" }), via("parent", "viewer", { depth: 8 })),   // a folder's viewers see its subfolders
      }),
      permissions: ({ is }) => ({ read: is("viewer"), insert: "member", update: "member", delete: "admin" }),
    }),
    invoice: drizzleTable(db.invoice, {
      partition: workspace,
      permissions: ({ deny }) => ({
        read: "member",                                 // a role name: that role and up
        insert: "admin",
        update: "admin",                                // "not once sent" needs state → a .server guard on the procedure (§9)
        delete: deny("invoices are voided, never deleted"),
      }),
    }),
    catalogue:  drizzleTable(db.catalogue,  { partition: global }),
    preference: drizzleTable(db.preference, { partition: user }),
    draft:      drizzleTable(db.draft,      { partition: local }),
  },
  presence: {
    viewing: { partition: workspace, columns: { issueId: t.text(), typing: t.boolean() },
               ttl: Temporal.Duration.from({ seconds: 15 }) },   // ★ was `of` + `ttlMs: number` (naming skill; Temporal)
  },
});
```

The issues app on `main` spreads `...named(team)` only because it wraps `drizzleTable` to silence
warnings; `drizzleTable` itself accepts `partition` and `allow`
(`main:packages/schema/src/from-drizzle.ts:242-265`), which v2 renames `permissions` ★. The options
below go into the same object.

| Option | Default | Meaning |
|---|---|---|
| `partition` | — | the unit of custody. A holder gets every event core in it, and the rows its `read` rules allow (§8.6). Row identity is `(partition, table, key)` ★: a row can't move partitions; a move is a delete plus an insert in a `.server` procedure |
| `permissions` ★ (was `allow`) | deny ★ | §8 |
| `relations` ★ | — | what a row points at: `one(table, { from })`, `many(target, { through, from, to, where? })`, Drizzle-shaped (§8.7) |
| `access` ★ | — | who counts as a `viewer`, `editor`, …, built from `relations` and direct shares; `is(...)` reads it (§8.7) |
| `merge` | `lww` | per column: `lww`, `max`, `min`, `counter` ★, `set` ★, `text` ★ (Loro) |
| `operations` ★ | `[]` | the custom operation names `permissions` may use |
| `replicate` ★ | `"devices"` | `"authority-only"`: never leaves the server; read it through `.server` queries. For data no device may hold, such as secret relationships (§8.7). Rows only some holders may read don't need it: they go only to devices that may read them (§8.6) |
| `retain` ★ | `Temporal.Duration.from({ days: 90 })` | tombstone lifetime and the stale-replay horizon |
| `merge`/`onWarn` | — | shipped derivation options |

**Columns.** `t.text() .integer() .float() .boolean() .timestamp() .json(schema?) .blob() .uuid()`,
with `.nullable() .primaryKey() .unique() .check(schema) .default(value) ★`.
- `.unique()` is enforced by the server's replay, against a real unique index under SERIALIZABLE.
  Devices can't enforce it, so a duplicate is `corrected` or `refused` when the server replays.
- `.default()` lets a newer build add a non-null column.

**Which columns can change** ★ is part of the `update` permission, as with SQL's
`GRANT UPDATE (title, …)`: `only([...])` lists what an update may change, and `except([...])` lists
what it may not. There is nothing else to declare. The row's primary key can never change, and its
cell must equal the row key. From the `update` rule, `syncSchema` **derives** which columns are
**stable** (no update entry can change them). Only stable columns may be read through `old.…`
(§8.3).

**Merge-safety at construction** ★ (cr-sqlite does the same at table creation). `syncSchema`
refuses a `.check()` that spans two columns, since peers could disagree on it.

**Ids.** `id()` from the handler context: UUIDv7, deterministic per event (§4). Human-facing
numbers are data minted by `.server` procedures.

**Evolution.**
- `schemaVersion` rides in every event. Older builds keep and relay newer events byte-for-byte and
  park them.
- Events a checkpoint already covers are never re-evaluated.
- Additive-only within a major version; the manifest hash is checked at boot; `ALTER` runs at boot.
- A breaking change is a new partition kind plus a `.server` migration procedure.

### 7. Identity, auth and grants

#### 7.1 Keys

| Key | Is | Signs |
|---|---|---|
| device (Ed25519) | the `PeerId` | events (`prev` hash-chained per `(author, partition)` ★), presence, link handshakes, signed authority calls ★ |
| account (Ed25519) | the person | `_links` rows vouching for that person's devices |
| issuer | the root of trust | root grants, checkpointer stand-in certificates ★ |
| authority | the judge | checkpoints, authority-call responses ★ |

A device restored from a backup is **re-keyed** ★, because reused `(author, seq)` pairs would read
as equivocation.

#### 7.2 Better Auth ★ (`@syncmesh/auth`)

Better Auth stays the identity provider and never touches the data plane (Jazz 2). Jazz Classic is
the counter-example: it escrows the account secret, sent in plaintext.

**Where every value comes from.** Two keypairs are made once, on the server:

```ts
// scripts/keys.ts — run once; store the private halves in your secret manager
import { createIdentity, randomBytes } from "@syncmesh/wire";
const issuer    = createIdentity(randomBytes(32)).unwrap();   // signs grants ("who belongs")
const authority = createIdentity(randomBytes(32)).unwrap();   // signs checkpoints and verdicts ("what's final")
console.log({ ISSUER_PEER: issuer.peerId, AUTHORITY_PEER: authority.peerId });   // public halves → client env
```

A `PeerId` is the hex of an Ed25519 public key. Devices hold only the public halves, which is how
a phone checks a grant or a verdict with no server in reach. The issues demo on `main` derives both
keys from fixed seeds inside the client bundle (`apps/issues/src/app/identity.ts:43,53`), so every
install can rebuild the private keys. That's acceptable for a demo and must never ship.

**The grant exchange** ★ is one server-only procedure: a logged-in device trades its session for
signed grants ("exchange" as in OAuth's token exchange). Better Auth answers "who is this?" only to
a server that can reach it; a grant is what a peer can check offline.

| Step | Done by |
|---|---|
| 1. `POST /syncmesh/grants` with the session cookie or token, the device's public key, and its signature over a server nonce | the device: `betterAuth(...)` calls it after login and before grants expire |
| 2. Check the session | `createGrantExchange`, through Better Auth |
| 3. Check the device holds that key (the signed nonce), so no one can mint a grant for another key | `createGrantExchange` |
| 4. Which workspaces is this person in, with which role and claims? | **the app's `memberships`**, the only code you write |
| 5. Check the claims against the partition's declared `claims` (§7.3) | `createGrantExchange` |
| 6. Sign one grant per workspace for this device, valid for `validFor` | `createGrantExchange`, with the issuer key |
| 7. If the role changed since the last grant, write a `_revocations` row for the old one | `createGrantExchange` |

```ts
// procedures/grants.ts
import { createGrantExchange, mergeStatements } from "@syncmesh/auth";
import { auth, roles } from "../auth.js";   // your Better Auth instance; roles = { owner, admin, member, guest } from ac.newRole(...)

export const grants = createGrantExchange({   // the route POST /syncmesh/grants comes with it; the authority only
  memberships: async ({ request }) => {
    const session = await auth.api.getSession({ headers: request.headers });
    const orgs = await auth.api.listOrganizations({ headers: request.headers });
    return Promise.all(orgs.map(async (org) => {
      const { members } = await auth.api.listMembers({
        headers: request.headers,
        query: { organizationId: org.id, filterField: "userId", filterValue: session.user.id },
      });
      const held = members[0].role.split(",");                       // Better Auth stores several roles as "admin,member"
      return {
        partition: workspace.of(org.id),
        role: workspace.roles.senior(held),                           // a ladder: the most senior role held
        claims: { statements: mergeStatements(held.map((name) => roles[name].statements)) },    // this member's, not ac.statements
      };
    }));
  },
  validFor: Temporal.Duration.from({ hours: 12 }),
});
```

Checked against Better Auth 1.7.7:
- **`getActiveMember` can't be used per organization.** It reads `session.activeOrganizationId`
  and takes no `organizationId` (`plugins/organization/routes/crud-members.mjs:369-400`).
  `listMembers` takes `organizationId` and a filter (`crud-members.mjs:437-480`).
- **`ac.statements` is every permission the app defines.** `createAccessControl(s)` returns
  `{ newRole, statements: s }` (`plugins/access/access.mjs:69-74`), so putting it in a grant would
  make `can(...)` pass for everyone. Each role's own statements are on the role `ac.newRole(...)`
  returns.
- **A member can hold several roles,** as `"admin,member"` (`organization/permission.mjs:4`). A
  grant carries one role, so a ladder takes the most senior (`RoleSet.senior`); flat roles are open
  (§28).

`grantContract` (`@syncmesh/auth/contract`) is exported only for callers outside the app (a CLI,
another service) that need the route's shape without the server code.

```ts
// client.ts — every import shown
import { createClient, httpLink } from "@syncmesh/orpc";
import { ble, lan, webSocket } from "@syncmesh/transports";
import { parsePeerId } from "@syncmesh/kernel";
import { betterAuth } from "@syncmesh/auth";
import { createAuthClient } from "better-auth/client";
import { jwtClient, organizationClient } from "better-auth/client/plugins";
import { schema } from "./sync/schema.js";
import { router } from "./procedures/index.js";

export const client = createClient({
  schema,
  procedures: router,
  auth: betterAuth(createAuthClient({ plugins: [organizationClient(), jwtClient()] })),
  trust: {
    issuer: parsePeerId(import.meta.env.VITE_ISSUER_PEER).unwrap(),       // public key: whose grants to believe
    authority: parsePeerId(import.meta.env.VITE_AUTHORITY_PEER).unwrap(), // public key: whose verdicts are final
  },
  link: httpLink(import.meta.env.VITE_API_URL),       // where .server-only calls go
  transports: [
    ble({ id: "nearby" }),                            // id = this transport's name in $status and $transports.remove
    lan({ id: "room" }),
    webSocket({ id: "acme", bootstrap: ["wss://eu.relay.example.com", "wss://us.relay.example.com"] }),
  ],
});
```

- **`bootstrap` is a list** because a room usually has several relays. The socket dials the first
  that answers and rotates on every reconnect, resuming from cursors wherever it lands
  (`main:packages/transports/src/web-socket.ts:50-55`).
- **`webSocket`'s `id`** is the room, which is the path on the relay.
- **`betterAuth(...)`** is a `SessionProvider`. On session start and before expiry it calls the
  `grants` procedure with `{ device, nonce, sig }`; the server refuses a key that didn't sign its
  nonce.
- **Membership changes are pushed** ★. The server mints or revokes grants and sends them as grant
  frames over the mesh. `client.$grants.refresh()` is the explicit pull.
- `jwtSession({ getToken })` adapts any other JWT provider.
- **A cookie opens the HTTP door and nothing else.** Peers only ever verify grants.

#### 7.3 Grants v2 ★

```ts
interface Grant {                        // in memory (Temporal, per the no-bare-numbers rule)
  v: 2; account: AccountId; device: PeerId;
  partition: PartitionKey;               // one per grant; registries key (device, partition)
  role: string; claims: JsonObject;      // ★ validated against the partition's declared `claims` (below)
  issuedAt: Temporal.Instant;
  validFor: Temporal.Duration;           // ★ expiresAt = issuedAt + validFor (derived, not sent)
  issuer: PeerId;
  mayIssue?: { roles: readonly string[] };
  chain?: Uint8Array;
}
```

**On the wire these are plain integers.** Temporal exists only in memory; `main` already encodes
`epochMilliseconds` as a CBOR integer (`main:packages/wire/src/grant.ts:94-95`). v2 shrinks that
further:

| Field | `main` today | v2 | Bytes (CBOR) |
|---|---|---|---|
| `issuedAt` | epoch **ms** (uint64) | epoch **seconds** (uint32) | 9 → 5 |
| `expiresAt` | epoch ms (uint64) | dropped; send **`validFor` in seconds** | 9 → 3 (12 h = 43 200) |

That's 18 → 8 bytes per grant. It's small next to the 64-byte signature and 32-byte key, but free.
Event stamps stay in ms because the HLC needs that resolution.

**Claims are declared on the partition ★**, like roles. `claims: JsonObject` was untyped, so a
misspelled or never-set claim made a rule silently false.

```ts
export const workspace = partition("workspace", {
  roles: ladder("owner", "admin", "member", "guest"),
  claims: z.object({                                   // any Standard Schema
    department: z.enum(["sales", "eng", "ops"]),
    plan: z.enum(["free", "pro"]),
    statements: z.record(z.string(), z.array(z.string())).optional(),    // ★ Better Auth access-control statements, read by can(); was `permissions`, which now names the table block
  }),
});
```

| Question | Answer |
|---|---|
| which claims exist | the `claims` schema. In rules, `claims.department` is typed from it: an undeclared name, a value outside an enum, or `has` on a claim that isn't a list is a compile error |
| where they're set | `memberships` in the grant exchange (§7.2), whose return type is checked against the schema. Values come from Better Auth (member, organization, `additionalFields`) or the app's database |
| who checks them | the issuer, before signing; every peer, on receipt. A grant with malformed claims is rejected |
| how they change | a new grant, pushed, plus a `_revocations` row for the old one. In force within seconds online, and no later than `validFor` |
| delegation | a child grant's claims are a subset of its parent's (§7.4 c) |
| size | capped at 1 KiB per grant, because grants travel on every link. Over the cap fails at issuance |
| secret? | no: peers holding the partition see each other's grants |
| evolution | additive (new optional claims), like columns |

A claim is a small fact about the person in this partition. A list of objects ("the 400 projects
they're on") is a relation (§8.7).

| Rule | Why |
|---|---|
| verify before holding, everywhere, relays included | the relay grant cache took unsigned grants (P3) |
| keyed `(device, partition)`; newest **root** grant wins; a delegate grant never supersedes a root grant | one grant per device (P7); security #11 |
| a new root grant for `(device, partition)` comes with a `_revocations` row naming the previous grant's hash | a demotion sticks at peers that saw the old grant (security #11) |
| `issuedAt > receiverNow + maxDrift` is parked | future-dated squatting (security #11) |
| validity is judged **at the event's basis checkpoint** (§13.6), not at the receiver's clock | orphaned history (N11); offline past expiry (contradiction 6) |
| grants are exchanged only for partitions both link ends hold, found by comparing salted hashes `H(partition ‖ linkNonce)` | grants-first leaked membership (contradiction 1) |

#### 7.4 Delegation ★ (constrained; fixes security #1 and #2)

A child grant is valid only if **all** of these hold:

- **(a)** its `partition` equals the parent's;
- **(b)** its `role` is in `mayIssue.roles` and no senior to the parent's role;
- **(c)** its `claims` are a subset of the parent's claims;
- **(d)** its `expiresAt` is no later than the parent's;
- **(e)** it carries no `mayIssue` of its own;
- **(f)** its `account` is the parent's account, or is backed by a `_links` row signed by that
  account's key over `device`.

Revoking a grant that carries `mayIssue` **voids every grant whose chain contains it**, whatever
its `issuedAt`. Honest children are re-issued from the root. A delegate may write `_revocations`
rows only for grants it issued.

#### 7.5 Links ★

- **Every medium.** A signed X25519 handshake, signing the transcript over both ephemeral keys
  (SIGMA), then the salted-partition-hash intersection, then grants for the intersection only.
  A link is admitted if the intersection is non-empty, or if the peer is asking for a grant
  (rate-limited).
- **Relay WebSocket.** The challenge-signed join, as shipped on `main` (`proveJoin` /
  `verifyJoinProof`). A newer **proven** join for the same key replaces the old socket.
- **HTTP.** The shipped `Caller`, resolved by `createServer({ caller })` from a Better Auth session
  or bearer JWT. There are no header-asserted principals.

---

### 8. Permissions

#### 8.1 The AST ★

```ts
type PolicyNode =
  | { kind: "allow" } | { kind: "deny"; because?: string }
  | { kind: "role"; role: string }                                  // ★ { kind: "authority" } removed: the authority skips rules (§8.3)
  | { kind: "claim"; path: string; op: "eq" | "has" | "includes"; side?: "old" | "next"; column?: string; value?: Scalar }
  | { kind: "cell"; side: "old" | "next"; column: string; op: "eq" | "ne" | "lt" | "lte" | "gt" | "gte" | "in" | "isNull"; value?: Scalar | Scalar[] | Token }
  | { kind: "only" | "except"; columns: string[] }                  // which columns an update may change
  | { kind: "columns"; rules: Record<string, PolicyNode> }           // ★ per column: may change when its rule holds
  | { kind: "is"; access: string }                                   // ★ the caller is in this row's access set (§8.7)
  | { kind: "any" | "all"; of: PolicyNode[] } | { kind: "not"; of: PolicyNode };
type Token = { token: "account" | "device" | "at" };                // ★ at: the event's own signed stamp

type RelationDef =                                                   // ★ §8.7, Drizzle-shaped; target "accounts" means an account id
  | { kind: "one"; target: string; from: string; to?: string }      // `to` defaults to the target's primary key
  | { kind: "many"; target: string; through: string; from: string; to: string; where?: Record<string, Scalar> };
type AccessNode =                                                    // ★ §8.7
  | { kind: "path"; path: string[] }                                 // "project.members" → ["project", "members"]
  | { kind: "shared"; grantedBy: string }                            // edges in _relations
  | { kind: "via"; relation: string; access: string; depth?: number }   // recursive: the same set on the row a relation reaches
  | { kind: "any" | "all"; of: AccessNode[] } | { kind: "not"; of: AccessNode };
```

The node names stay `main`'s (`eq`, `lte`, `in`); the builders (§8.2) are what changed. A role
object (§8.2) is not a node: it compiles to `any(all(role(r), value), …)`.

`old` is the stored row, absent on insert. `next` is the stored row with the patch applied. Both
are evaluated on the **whole** row before any cell is applied (CR applies merges cell by cell, so
its triggers see rows that never existed).

#### 8.2 Builders

| Builder | Reads | Was |
|---|---|---|
| `"member"` (a role name), `true` | grant / nothing | `role("member")`, `allow()` |
| `{ admin: …, member: … }` ★ (a role object) | grant | shorthand, below |
| `role(name)` | grant: that role and every senior one | `role` |
| `account`, `device`, `at` ★ | value tokens; `at` is the event's own signed stamp | — |
| `old.<column>` ★: `.equals(v)`, `.oneOf(vs)`, `.atMost(v)`, `.atLeast(v)`, `.lessThan(v)`, `.greaterThan(v)`, `.isNull()` | stored row; `v` is a value or a token | `rowIs`, `compare`, `isIn`, `owner` (all patch-first: P4). "Not equal" is `not(old.x.equals(v))` |
| `next.<column>` ★, the same methods | row after the change | new |
| `claims.<name>` ★: `.equals(v)` (a value or `old` / `next` column), `.has(column)` (a list claim holds the row's value), `.includes(value)` (a list claim holds a literal) | grant claims, typed from the partition's `claims` ★ | `claimEquals`, `claimHas`, `claimIncludes` |
| `can(module, action)` | the `statements` claim | same |
| `is(access)` ★ | the row's access set (`viewer`, `editor`, …), at the event's basis (§8.7) | new |
| `only(cols)` | patch | `patchOnly`: the change touches only these columns |
| `except(cols)` ★ | patch | the change touches none of these columns |
| `columns: { title: rule, status: true }` ★ | patch | per column: it may change when its rule holds; unlisted columns may not |
| `deny(because?)` ★, `any`, `all`, `not` | — | `deny`, plus a reason |

**Columns and claims are values ★**, like `account`, so a rule reads left to right and every name
is typed from the table or the partition:

```ts
old.creatorId.equals(account)               // the row's creator is the caller
next.estimate.atMost(100)                   // the change keeps the estimate at 100 or less
next.status.oneOf(["open", "done"])
claims.department.equals(old.department)    // the caller's department is the row's
claims.plan.equals("pro")                   // the caller is on the pro plan
claims.projects.has(old.projectId)          // the caller's project list has the row's project
claims.flags.includes("beta")               // the caller's flags include "beta"
```

- **One way to name a column:** `old.x` or `next.x`, whether it's compared with a value, a token or
  a claim. A comparison with a claim is written from the claim's side.
- **`has` and `includes` are the same check** (a list holds a value). `has` takes a column and
  `includes` takes a literal, so each reads as what it is.
- **Wrong names fail to compile:** a column the table doesn't have, a claim the partition doesn't
  declare, a value outside an enum, or `has` on a claim that isn't a list.

**A role object is shorthand inside the full rule language ★.** An operation's value is a role
name, `true`, `deny(…)`, any rule, or a role object. In a role object each role's value is one of:

| Value | Means |
|---|---|
| `true` | always |
| a rule | when it holds |
| `only([...])` / `except([...])`, or a `columns` map | update only: these columns may change |
| `{ when, columns }` | both: when the rule holds, these columns may change |

- **It compiles to plain rules:** `{ admin: true, member: r }` is
  `any(role("admin"), all(role("member"), r))`.
- **Every rule position accepts one, so it composes.** `all(next.estimate.atMost(100), { … })`
  applies the limit to every role, owners included. `all(role("member"), not(role("admin")))` is
  "members, but not admins".
- **A senior keeps every junior's entry,** because `role("member")` already means member and up. A
  flat role set (`flat(...)`) has no seniors: each role matches its own key, and a rule meant for
  every role is written without a role in it.
- **`when` reads `old` and `next` alike**, so there is no separate `check`.

**Which tool for which question:**

| Question | Use |
|---|---|
| how senior is this person here? | a **role** |
| what is true about this person (department, plan)? | a **claim**, declared on the partition (§7.3) |
| what is true about this row (status, creator)? | a **row condition** (`old` / `next`) |
| who is connected to this object (members, shares, folders, teams)? | an **access set** built from relations (§8.7) |

Together these cover role-based, attribute-based, row-based and relationship-based access
control, in any combination.

`owner("id")` on `main` becomes `old.id.equals(account)`; `id` is the PK, so it never changes. Today
`owner("id")` on the issues app's `member.update` lets any member take over any profile row by
patching `id` (P4).

#### 8.3 Semantics

- **Default deny.** No block, a missing operation, or an operation not in `operations` all deny. A
  mesh with no issuer must say `trust: { mode: "open" }`, which is logged at boot.
- **The authority's own events skip `permissions` ★.** `.server` steps and CDC rows (§13.9) are the
  app's own code, and rules exist to limit clients; InstantDB's `admin?` and Jazz 2's `SYSTEM` do
  the same. They still pass the signature, partition and column checks. "Only the server may
  insert" is written by leaving `insert` out. There is no `authority()` builder and no reserved
  `authority` key.
- **Deny wins.**
- **Every peer must reach the same answer**, so a rule may read only:
  - `next` (the row after the change);
  - the grant at the event's basis (role, account, claims);
  - `at`, the event's own stamp (an author stamping beyond `clockDrift` is parked, as grants are);
  - relations at the event's basis checkpoint (§8.7);
  - `old` on **stable** columns: columns no branch of the `update` rule can change.

  **How stability is derived at startup.** For each branch of the `update` rule (each role entry of
  a role object is one branch):
  - a branch with `only([...])` may change the listed columns;
  - a branch with `except([...])` may change every other column;
  - a branch with a `columns` map may change the columns it lists;
  - a branch with none of these may change every column.

  A column no branch may change is stable; the PK always is. A rule that reads `old.x` on a column
  some branch can change fails at startup and names the branch:
  `"delete reads old.creatorId, but the admin branch of update can change creatorId — add
  except([\"creatorId\"]) there, or check it in .server"`.

  Because a stable column never changes, every peer sees the same `old` value whatever order
  writes arrive in. This is the fix for the race both attacks found: a delete guarded by a
  changeable `locked` column got different verdicts depending on arrival order.

  This applies to write rules. A `read` rule decides delivery, not a verdict: a sender checks it at
  its base and in its current state, and sends only when both allow (§8.6). So a `read` rule may
  read any column, such as `claims.department.equals(old.department)` in §6.
- **Pure.** No reader's clock, no network. Other rows are read only through relations, at the
  event's basis (§8.7).
- **Rules ship to every device and are not secrets.** Secrets go in `.server` code, which the build
  removes from device bundles.

#### 8.4 Enforcement points

| Point | Runs | Final? |
|---|---|---|
| author, before the write lands | `permissions` (incl. `only` / `except` / `columns`) + column checks | advice (shown synchronously) |
| every receiving peer | the ladder (§12) | advice |
| relay | rungs 0–12 for sealed partitions; the full ladder otherwise | advice |
| server | the ladder + the procedure's `.server` guard + the **replay** of `.handler` | **final** |
| HTTP thin client | runs at the server: the same for writes; reads through the caller's read policy (§8.6) ★ | final |
| UI | `useCan(client.x.update.can(input))`: a dry-run of `.handler` | advice |

#### 8.5 Changing rules

`server.$policy.set(workspace.of("acme"), doc)` publishes a `_policy` row ★ (named surface for the
shipped `setPolicy`). **The policy that judges an event is the one in force at the event's basis
checkpoint** ★. An author can't backdate into old rules; the shipped `grace` is replaced by
`lease` (security #9).

#### 8.6 Read authorization

| Granularity | Mesh | HTTP door |
|---|---|---|
| partition | **enforced by every sender** ★ | enforced |
| table and row | **a device receives only rows it may read** ★ (below) | enforced by the read policy (below) |
| column | not on the mesh | the procedure's `.output(schema)` drops undeclared fields |

**Row subsets on the mesh ★.** A device can't be stopped from reading what it holds, so a `read`
rule decides which rows a device **receives**:
- **A plain role** (`read: "guest"`) keeps whole-partition sync: every holder holds every row.
- **A conditional read** (`{ admin: true, member: old.creatorId.equals(account) }`, `is("viewer")`)
  means each device holds only the rows it may read.
  - **From the server:** the server keeps each device's visible set. It sends rows entering it and
    **move-outs** for rows leaving it, and an honest device deletes those (as Zero and Electric do).
  - **Phone to phone:** a peer sends a row only if the receiver may read it both at the sender's
    base checkpoint and in the sender's current local state, judged on the receiver's grant and
    proofs (§8.8). Revoking someone and then writing (Zanzibar's "new enemy" problem) is safe
    whether the revocation is pending or confirmed.
  - **Every holder still receives every event core;** bodies go only to devices that may read the
    row (commitments, §30.3 #7). Each author's chain stays gap-free, so the seq-gap problem stays
    fixed (contradictions 2, 3, 8).
- **On a device, rows it can't read aren't there.** A query or a `.server` step that needs them goes
  to the server.
- **Data private to one person** goes in the `user` partition and needs no rule.

**Server reads: the caller's view of each table ★.** A device needs no read filter: its replica
only ever received what it may read. The server's Postgres holds every partition, so each query has
to see only the caller's rows. Who wrote the SQL decides how the rule gets in:

| SQL written by | Example | How the `read` rule applies |
|---|---|---|
| syncmesh | sync, catch-up, move-outs | `policyPredicate` compiled into the query's `WHERE`, the caller's values bound as parameters |
| the write path | every write, from any door | the ladder judges `old` / `next`; a refusal rolls back (§11, §12) |
| the app's `.handler`, run at the server for an HTTP caller | `db.select().from(issue).innerJoin(project, …)` | **`PolicyDialect`**: every table in the query becomes `policy.view(table)` |
| the app's `.server` step | admin work, checks across partitions | runs as the authority, with full access |

**How the dialect works.** It reuses Drizzle's own machinery for "a query that acts as a table".
`pgView(name).as(qb)` keeps a query plus its typed columns relabelled to the view's name
(`drizzle-orm@0.45.2 pg-core/view.js:20-45`). A view renders only its name, so it needs a
`CREATE VIEW` (`sql/sql.js:129-135`); a subquery, `qb.select().from(t).where(…).as("t")`, renders
inline with bound parameters (`sql/sql.js:160-168`). A view per table could only learn the caller
from session settings, so the read policy uses the subquery form, built for each request.

Every table reaches SQL through two dialect methods: `buildFromTable` (selects, subqueries, an
update's `FROM`: `pg-core/dialect.js:125, 230, 274`) and `buildJoins` (`dialect.js:191-228`).
Relational queries go through `buildSelectQuery` too (`dialect.js:1083, 1103, 1118`). The server's
`db` is already built on its own dialect instance (`main:packages/drizzle/src/postgres.ts`,
`pgDialect()`), so:

```ts
// @syncmesh/drizzle — built for each HTTP request from the caller's grant
const policy = createReadPolicy(schema, principal);   // the read rules compiled, the caller's values bound
policy.view(issue);   // a Drizzle subquery: the issue rows this caller may read, aliased "issue"

class PolicyDialect extends PgDialect {
  constructor(readonly policy: ReadPolicy) { super(); }
  override buildFromTable(table) {
    return super.buildFromTable(this.policy.view(table));
  }
  override buildJoins(joins) {
    return super.buildJoins(joins?.map((join) => ({ ...join, table: this.policy.view(join.table) })));
  }
}
```

The handler's query, unchanged, reaches Postgres as:

```sql
select … from (select * from "issue" where "_partition" = $1 and "creatorId" = $2) "issue"
inner join (select * from "project" where "_partition" = $1) "project" on …
where "issue"."status" = 'open'
```

- **The subquery keeps the table's name**, so the rest of the query reads `"issue"."status"` as
  before; an aliased table keeps its alias. Postgres folds a plain subquery into the outer query, so
  indexes are used as with a normal `WHERE`.
- **A table with no `read` rule** becomes `where false` (default deny, §8.3).
- **The subquery inside `view` is built with a plain `PgDialect`**, never `PolicyDialect`, or its
  own `from(issue)` would be rewritten forever.
- **Raw SQL is refused** on the caller's `db`: `db.execute(sql…)` names tables the policy can't
  safely rewrite without parsing SQL, so it fails with `UnfilteredSql`. `.server` steps (the
  authority) and devices (an already-filtered replica) may use raw SQL.
- **Writes** need nothing new: the ladder judges them on every path.
- **Drizzle v1** rewrote the relational query builder; the two overrides must be re-verified against
  it before the upgrade.

**Why not Postgres RLS.** RLS is built for untrusted SQL authors (clients querying the database
directly). Here the SQL author is the app's own handler; the caller only supplies parameters. The
policy closes what RLS gets wrong for this case:

| RLS problem | With the read policy |
|---|---|
| identity through pooled-connection settings; a missing `SET LOCAL` reads as empty | the caller's values are parameters of the query itself |
| owners, superusers and `BYPASSRLS` roles skip it | the filter is in the SQL, whoever runs it |
| setting lookups and `::jsonb` parsing per row | plain comparisons against parameters |
| non-`LEAKPROOF` operators losing indexes | applies only to RLS policies |
| policies drifting from code | no policies: the rule is compiled at query time |
| testing | snapshot the SQL each rule compiles to |

`main` today fails open: with no principal and no partition the settings are never set
(`main:packages/drizzle/src/postgres.ts:55-62`), the partition filter is
`setting IS NULL OR "_partition" = setting` (`main:packages/storage/src/rls.ts:214`), and a table
with no rule is readable (`rls.ts:210`). The read policy replaces that path.

**RLS as an optional second layer**, for psql, BI tools or other services that bypass Drizzle:
`postgres({ rls: true })` generates policies from the same `policyPredicate` with Drizzle's own
`pgPolicy` (`pg-core/policies.js`), so drizzle-kit tracks them in migrations. When on:
- `FORCE ROW LEVEL SECURITY` (as shipped);
- boot fails if `current_user` has `rolsuper` or `rolbypassrls`;
- each setting is read once per query, as `(SELECT …)`;
- a missing setting means no rows (no `IS NULL OR`);
- boot compares `pg_policies` with the compiled output and fails on a hand edit.

**Names.** `createReadPolicy` (factory), `ReadPolicy`, `policy.view(table)` (a view of one object,
a method on its owner), `PolicyDialect`, `UnfilteredSql`. `policyPredicate` is `main`'s existing
compiler (`storage/src/rls.ts:85`), reused: it gains a `principal` input and returns Drizzle `SQL`
with bound parameters instead of `current_setting(…)` text. Renamed on touch: `literalOf` →
`sqlLiteral`, `scalarKindOf` → `scalarKind`.

#### 8.7 Relations ★: who is connected to an object

The question is asked **from the object**, as in Zanzibar (Google's authorization system), SpiceDB
and OpenFGA: "who can view issue 42?" The answer is a walk through a graph:

```
issue:42 ─shares───▶ account:bob
         ─assignee─▶ account:ana
         ─project──▶ project:7 ─members─▶ account:ana, account:raj, team:eng#member ─▶ …
```

- **Edges** are `object · relation · subject`. A subject is an account, or another object's
  access set (`team:eng#member`).
- **Access sets compose edges:** `viewer = shares ∪ assignee ∪ project→members`.

**Where edges live.** Most already exist in the app's tables, so syncmesh reads them where they are:

| Source | Example | Stored in |
|---|---|---|
| a column pointing at a row or an account | `issue.projectId`, `issue.assigneeId` | the row |
| a membership table | `projectMember(projectId, accountId, role)` | that table |
| a direct share with no table of its own | "share issue 42 with Bob", "share this folder with team eng" | `_relations(table, objectId, relation, subjectKind, subjectId, subjectRelation?)`: a system table per partition that syncs like any row |

**Declaring them ★** (§6 shows `issue`, `project` and `folder`). Two keys on the `drizzleTable`
entry, two jobs:
- **`relations`** says what a row points at. It uses Drizzle's vocabulary and Drizzle's own column
  objects, and has nothing to do with permissions.
- **`access`** says who counts as a `viewer`, `editor`, …, built from those relations and from
  direct shares. `is("viewer")` and `$access` read it.

| Builder | In | Means | Drizzle 1.0 |
|---|---|---|---|
| `one(table, { from, to? })` | `relations` | the row of `table` this row's `from` column points at; `to` defaults to its primary key | `r.one.x({ from, to })` |
| `one(accounts, { from })` | `relations` | the account whose id is in `from`. `accounts` comes from `@syncmesh/schema` | — |
| `many(target, { through, from, to, where? })` | `relations` | rows of `through` whose `from` column points at this row; `to` names the target. `where` filters the `through` rows, its keys typed from `through`'s columns | `r.many.x({ from: a.through(b), to: c.through(d) })` |
| `"assignee"`, `"project.members"` | `access` | a path: a relation that reaches accounts, or a relation and then a relation or access set on the row it reaches | — |
| `shared({ grantedBy })` | `access` | edges in `_relations`; only callers in the object's `grantedBy` set may add or remove them | — |
| `via(relation, access, { depth? })` | `access` | the same access set on the row a relation reaches, recursively (`via("parent", "viewer")`); `depth` defaults to 8 | — |
| `any` / `all` / `not` | `access` | union, intersection, exclusion (SpiceDB's `+`, `&`, `-`) | — |

- **Why not Drizzle's own `defineRelations`.** `drizzleTable` already reads Drizzle tables
  structurally, without depending on drizzle-orm (`main:packages/schema/src/from-drizzle.ts:23-58`).
  `relations` works the same way: no relational query builder in device bundles, no whole-schema
  type (each entry's types stay local), and it works on the drizzle-orm 0.45.2 the repo has, since
  `through` is an option here rather than Drizzle 1.0's builder method.
- **Typing.** In `"project.members"` the first segment is typed from this entry's `relations`. Later
  segments are declared on another table's entry, which this entry's types can't see, so
  `syncSchema` checks them at startup and names both tables when one is wrong.

In `permissions`, `is("viewer")` holds when the caller is in the row's `viewer` set. It composes
with roles, claims and row conditions.

**Asking outside a rule:**

| Question | Zanzibar | syncmesh |
|---|---|---|
| may this account view issue 42? | Check | `client.$access.check(issue, id, "viewer", account)` |
| who can view issue 42? | Expand | `client.$access.who(issue, id, "viewer")`: the tree of accounts and teams |
| which issues can this account view? | ListObjects | the server, to build each device's subset (§8.6) |

**How a check runs.** Walk the definition from the object: read a column edge from the row, look a
membership or share up in the forward index `(table, objectId, relation)`, and expand team sets.
Stop at the first match; keep a visited set, the depth limit and a node budget per check. A reverse
index `(subjectKind, subjectId)` answers "which". On Postgres each definition also compiles to SQL
(`EXISTS`, plus a recursive CTE with the depth limit), shared by the read policy (§8.6), the
subsets and the authority's checks.

**Every peer reaches the same answer: checks run at the event's basis checkpoint.** The basis is
Zanzibar's *zookie*, a token that pins a check to a snapshot.
- **Every edge, whatever its source, is kept in the relation index with `(validFrom, validTo)`
  checkpoint numbers,** so a check "as of checkpoint n" is exact on every peer.
- **Column edges are versioned too,** so a relation may start from a column that changes
  (`assigneeId`). The stable-column rule (§8.3) applies only to `old.…` reads.
- **History older than `lease` is compacted.**
- **The authority checks against its current state and is final.** Someone removed after their
  basis is refused by the authority, even when peers advised yes.

**Who sees the edges:** an account sees the edges of objects it may read.

**Non-goals:**

| Not doing | Instead |
|---|---|
| one graph across partitions or apps (a hosted Zanzibar) | edges live in the object's partition or in `global`. An edge into another partition is checked with a proof (§8.8), flattened into a claim at issuance, or checked in `.server` |
| unbounded recursion | `depth` per recursive edge (default 8) and a node budget per check. A cycle in definitions is a startup error; cycles in data stop at visited nodes |
| a device answer past the budget | `unknown` (advice, as Jazz 2's `canRead` returns); the authority decides |
| secret relationships | edges replicate to whoever can read the object. A secret edge goes in a `replicate: "authority-only"` table, and rules using it run on the server only |
| instant effect on peers | an edge change judges peers' writes from the next checkpoint on; the authority applies it at once |
| un-sending bytes | an honest device purges on move-out; a malicious one keeps what it had. No sync engine can recall bytes |
| conditional edges (SpiceDB caveats) | `all(is(...), <row or claim condition>)` |
| a flattened team index (Zanzibar's Leopard) | later, if deep team nesting gets slow |

Prior art in the dossiers: InstantDB `data.ref("owner.id")` (`instantdb.md`, cel.clj:415-424);
Jazz 2 `exists`, `Inherits{max_depth}` and `allowedTo.read("relation")` (`jazz.md` §4); Zero
`whereExists`; Triplit `exists` filters.

#### 8.8 Rules are small, facts are big: proofs ★

Rules ship to every device: kilobytes, even for a big app. The facts they read can't: a channel
with millions of subscribers can't put its member list on every phone. So **the writer carries the
proof, not the reader.**

- **Roles and claims already work this way.** A grant is an issuer-signed certificate; a receiver
  checks one signature and never sees the other members.
- **Relations work the same way.** The authority keeps each partition's relation index in a
  **sparse Merkle tree** and signs its root in every checkpoint (`relations`, §13.1). The author
  attaches inclusion proofs for the edges its check used, against its basis checkpoint: about 24
  hashes, ~800 bytes at 10M edges. A sparse Merkle tree also proves absence, so
  `not(is("banned"))` can be checked.
- **Proofs travel beside the signed core,** like bodies under commitments (§30.3 #7), and only
  toward receivers that lack the facts. A receiver drops them once it holds the edges.
- **Where an author gets them.** Proofs are always about the author ("I'm a member of project 7").
  The author fetches them with its grant refresh, caches them, and uses them offline while its basis
  is within `lease`. The authority keeps old roots for that window.
- **Across partitions.** Any device can check a proof against another partition's signed root, so an
  edge into another partition needs no `.server` check.
- **Fallback.** Unprovable means `unknown`: the peer stores and relays the write and shows it
  pending, and the authority's verdict is final. Security never depends on a peer's check; proofs
  make that check strong during long offline stretches.

| A check reads | How a peer gets it |
|---|---|
| rules | shipped to every device, versioned per partition (§8.5) |
| facts about the author: role, claims, edges | carried with the event: the grant plus proofs |
| facts about the row: `old` / `next` | held; if the row is outside the device's subset, `unknown` |

**At WhatsApp and Telegram scale** (the group sizes are the products' public limits, not from the
dossiers):

| Case | Size | Mapping | Pressure point |
|---|---|---|---|
| WhatsApp group | ≤ 1,024 members | a partition per group; members are grants; admin actions are `role("admin")` | none: the member list is small enough to replicate |
| Telegram supergroup | up to 200,000 members, years of messages | a partition per group; each post carries its grant; the member list is `authority-only`, proven per event | a whole partition on every phone: needs windowed history (§30.3 #1) |
| Telegram channel | unlimited subscribers, a few admins | writers are admin grants; readers hold a read-only role, or no grant for a public channel (`read: true`) | fan-out runs through the relay fleet (§30.3 #5) |
| Linear-style workspace | thousands of members and projects | edges replicated and checked locally at the basis | none |

### 9. Procedures: one builder, the contract is the chain's prefix

#### 9.1 What's already on `main`

`procedure()`, in `main:packages/orpc/src/procedures.ts:250-350`, commit `3ccde96`
(2026-09-28, "Unified procedure() builder with method-selected chains"). Its own doc comment says:

> One builder for all three kinds: a contract is everything before the terminal, and the terminal
> only says where it runs — `.handler()` here, `.authority()` there. The HTTP method says what it
> is: GET/QUERY is a query, everything else a mutation — so there is no `.via()` step, and a POST on
> a query is unrepresentable.

```ts
// shipped today
procedure().route({ method: "POST", path: "/books" })
  .input(BookInput).output(Book).handler(async ({ db, input }) => …);
procedure().route({ method: "POST", path: "/issues/number" })
  .input(Claim).output(Numbered).errors({ NO_SUCH_ISSUE: … }).authority();
```

Two ideas in it settle the design:

1. **The method decides the kind**, so there's one entry point (no `query` vs `mutation` choice,
   and no POST on a query).
2. **The prefix is the contract.** Everything before the terminal (`.route`, `.input`, `.output`,
   `.errors`) is pure data, and builders are immutable values. A prefix you `export` *is* a
   contract. No `implement()` or separate contract package is needed: v2's `@syncmesh/contract`,
   `implement()` and `.serverOnly()` are dropped.

What's still wrong on `main` is the terminal: `.authority()` has no body, and the body lives in a
`handlers` map in another file. So the only change is to the terminals.

#### 9.2 The terminals ★

**Each terminal names where its code runs. Chain order is execution order.**

| Terminal | Runs on | Means |
|---|---|---|
| `.handler(fn)` | the device, then replayed on the authority | works offline; one signed event |
| `.server(fn)` as the last step | the authority only | needs the server (replaces `.authority()` + `handlers`) |
| `.server(fn)` followed by `.handler(fn)` | the authority runs `.server` first, then replays `.handler`; the device runs `.handler` | works offline; the authority adds a check |
| `.client(fn)` before either | the device only | device-side work: a draft, a toast |

#### 9.3 Laid out as contract, then implementation

```ts
// contract/invoices.ts — prefixes only: WHAT each procedure is. No code runs.
import { procedure } from "@syncmesh/orpc";
import * as z from "zod";

export const listInvoices = procedure()
  .route({ method: "GET", path: "/workspaces/{workspaceId}/invoices" })       // GET ⇒ query
  .input(z.object({ workspaceId: Id }));

export const createInvoice = procedure()
  .route({ method: "POST", path: "/workspaces/{workspaceId}/invoices" })      // POST ⇒ mutation
  .input(z.object({ workspaceId: Id, customerId: Id, amountCents: z.int().min(1) }))
  .errors({ CREDIT_LIMIT: { message: "Over the customer's credit limit" } });

export const claimInvoiceNumber = procedure()
  .route({ method: "POST", path: "/workspaces/{workspaceId}/invoices/{invoiceId}/number" })
  .input(z.object({ workspaceId: Id, invoiceId: Id }))
  .output(z.object({ number: z.int().min(1) }))
  .errors({ NO_SUCH_INVOICE: { message: "The invoice hasn't reached the server yet" } });
```

```ts
// procedures/invoices.ts — terminals: WHAT each procedure does, device and server in one place
import { claimInvoiceNumber, createInvoice, listInvoices } from "../contract/invoices.js";
import { invoice } from "../db/tables.js";
import { creditLimit, nextNumber } from "../billing.js";      // only used inside .server → not in device bundles

export const list = listInvoices
  .handler(({ db }) => db.select().from(invoice).orderBy(desc(invoice.createdAt), asc(invoice.id)));

export const create = createInvoice
  .server(async ({ input, db, errors }) => {                   // ① the authority: check first
    if (input.amountCents > await creditLimit(db, input.customerId)) throw errors.CREDIT_LIMIT();
  })
  .handler(async ({ input, db, id, now, principal }) => {      // ② the device now (offline); the authority replays it after ①
    await db.insert(invoice).values({
      id: id(), customerId: input.customerId, amountCents: input.amountCents,
      createdBy: principal.account, createdAt: now, status: "draft",
    });
  });

export const claimNumber = claimInvoiceNumber
  .server(async ({ input, db, errors }) => {                   // last step is .server ⇒ the authority only
    const [row] = await db.select().from(invoice).where(eq(invoice.id, input.invoiceId));
    if (row === undefined) throw errors.NO_SUCH_INVOICE();
    const number = await nextNumber(db, input.workspaceId);
    await db.update(invoice).set({ number }).where(eq(invoice.id, input.invoiceId));
    return { number };
  });

export const router = { invoices: { list, create, claimNumber } };
```

A small app writes the same thing as one chain with no split: `procedure().route(…).input(…)
.server(…).handler(…)`. The split is a file-layout choice, not a different API.

#### 9.4 Who needs what

| Consumer | Imports | Gets |
|---|---|---|
| your app (has a replica) | `router` (terminals) | `.handler` leaves run locally and offline; `.server`-only leaves go over `link`. The terminal tells the type which call shape it is |
| another service, a CLI, a partner | `contract/*` (prefixes) only | every call over HTTP: a typed oRPC client from the shipped `toContract`/`contractJson`, with no implementation code and no server dependencies |
| OpenAPI | either | shipped `server.openapi()` / `contractJson` read the prefix data |

That's why `.serverOnly()` is no longer needed in the contract. Only a caller with a replica cares
where a procedure runs, and that caller has the terminals. A remote caller runs everything on the
server anyway.

#### 9.5 What the authority's replay decides

| Result | Outcome | Author sees |
|---|---|---|
| same effects | `accepted` | the write stays |
| different effects (state moved) | `corrected`: the authority's effects win | the row updates; `correction.reason = "replayed"` |
| `.server` or `.handler` throws a declared error | `refused` | rollback; the typed error goes to the author |

**Determinism.** `id()` and `now` come from the context and are derived from the event.
`crypto.randomUUID()` and `Temporal.Now` inside `.handler` are a lint error (next to `main`'s
shipped `syncmesh/no-server-import-in-app` lint).

**Contexts:**

| Step | Gets |
|---|---|
| `.handler` (mutation) | `{ input, db, principal, self, id, now }` |
| `.handler` (query) | `{ input, db: ReadOnlyDb, principal, self }` |
| `.server` | `{ input, db, principal, request?, errors, because }` |
| `.client` | `{ input, next }` |

The partition comes from the `<kind>Id` input field, as `main`'s `scopeOf` reads it (renamed `callScope` per the naming skill's collision registry).

#### 9.6 The build plugin ★ (`@syncmesh/vite`)

TanStack Start's compiler does the same split (`start-plugin-core/src/start-compiler/`):
- `createServerFn` bodies become RPC stubs on the client (`handleCreateServerFn.ts`);
- `createMiddleware().server()` is stripped from the client (`handleCreateMiddleware.ts:66-68`).

| Build | `.client` | `.server` before `.handler` | `.server` as the last step | `.handler` |
|---|---|---|---|---|
| device | kept | **removed** | **replaced by an RPC stub** over `link` | kept |
| server | removed | kept | kept, registered by route | kept |

- **Imports.** Imports used only inside removed code are tree-shaken. A server-only module that
  survives into a device bundle fails the build (TanStack's import protection, plus `main`'s lint).
- **Without the plugin**, behavior is identical; only the bundle differs. Security comes from the
  authority's guards and replay, never from the split.

#### 9.7 Server-only calls that travel through peers ★ (security #12)

- A call that travels A → B → authority is **signed by A's device key**, with A's grant; the
  principal comes from that grant.
- **The response is signed by the authority.**
- **Idempotency key** = `(principal, x-request-id, hash(input))`; a mismatch is
  `IdempotencyConflict`. Failures are recorded as well as successes.

#### 9.8 Words

| Word | Is |
|---|---|
| **the authority** | a role: the server whose public key is `trust.authority`. It judges every write and signs checkpoints |
| ~~`.authority()`~~ | `main`'s bodiless terminal. Replaced by `.server(fn)` as the last step: same meaning, with the body attached |
| **contract** | a `procedure()` prefix: route, input, output, errors |
| **implementation** | the terminals: `.client`, `.server`, `.handler` |

#### 9.9 What else used to be a server seat

| Was | Now |
|---|---|
| `.authority()` + a `*.server.ts` `handlers` map | `.server(fn)` as the last step |
| `query` / `mutation` as separate entry points | `procedure()`; the method picks the kind. `query` and `mutation` stay as shipped shorthands |
| `judge` per table | a `.server` step before `.handler` on the procedures that write that table |
| `settle: "authority"` + read sets | the authority replays `.handler` against its own state |
| `watchdogs` | app code calling a `.server`-only procedure on a timer |
| `hooks` | `onTelemetry` (shipped) |
| `correct()` | a `.server`-only mutation that writes; `because("…")` sets the reason |

### 10. Reads and lookups

**Calling a query.** `client.issues.list(input)` returns a `QueryCall<T>`: thenable to
`Result<ReadAnswer<T>, CallError>`, with `~mesh` for adapters. Lookups are Drizzle in handlers: by
id, by unique key (enforced by the server's replay), joins, keyset pagination on `(rank, id)`.

**`useQuery`**, exactly as shipped:

```ts
const { data, state, diff, status, answered, coverage, isEnabled, error } =
  useQuery(client.issues.list({ workspaceId }));
// status: "pending" | "error" | "success" | "disabled"   (no isReady, no "idle" — removed on main on purpose)
// answered: "none" | "local" | "settled"
```

**What reads see.** The base plus everything above it, as one view; there is no layer API. Per-row
sync state stays the shipped column helper, renamed `rowSync(self, table)` ★ (`syncOf` is in the naming skill's collision registry: drizzle vs devtools), kept **off** list queries by default as
`main` decided. A list doesn't re-run on every ack.

**Per-row sync state** ★: shipped `SyncState = "local" | "delivered" | "remote"` gains `"refused"`.
`main`'s own comment says the state was missing only because a refusal couldn't be observed, and
the checkpoint chain makes it observable.

**Badges for pending and refused writes**, without per-row cost:

```ts
const overruled = useQuery(client.$operations.list({ outcome: ["pending", "refused"], workspaceId }));  // ★ a descriptor
// join by row key in the component; a refused INSERT has no row any more, so the badge lives in this list, not the row
```

**Live-query guarantees** (shipped):
- first delivery is async and complete;
- table-level invalidation ★, narrowed by partition;
- coalesced, latest-wins;
- stable row identity, with a keyed `diff`.

**Coverage.** `coverage` names the latest **held checkpoint**: "as of the authority's state at
`at`". A relay saying it has nothing more doesn't count.

---

### 11. Writes and operations

#### 11.1 Calling a write (shipped shape, decision D27 kept)

```ts
const write = client.issues.create({ workspaceId, title: "Fix footer" });
write.id;          // operation id: a UUID allocated before commit (crash-safe lookup), as shipped
write.committed;   // Promise<Result<WriteResult<T>, CallError>> — local durability; nothing past it on Write (D27)
write.status();    // OperationRow | undefined
write.subscribe(listener);
```

Invalid input is `Err(InputInvalid)` through `committed`, as shipped; it never throws.

#### 11.2 The operation record

The shipped `OperationRow`, plus ★ `verdict` and `input`:

```ts
interface OperationRow {
  id: string; peer: PeerId; seq: SeqNum; label: string; at: Temporal.Instant ★ (was atMs);
  status: OperationOutcome;              // "applied" | "blocked" | "superseded" | "refused" ★
  correction?: { by: PeerId; reason: string };
  verdict?: {                            // ★ present once a checkpoint covers the event
    outcome: "accepted" | "refused";
    reason?: RefusalReason; because?: string; root?: string;   // root: the cascade origin
    checkpoint: { n: number; at: Temporal.Instant };
  };
  input?: unknown;                       // ★ local-only: the call's input, so retry can re-run it
}
```

- `applied` keeps its shipped meaning: folded here. Final acceptance is `verdict.outcome ===
  "accepted"`.
- An update to a row that a concurrent, later delete removed is `superseded`, not `refused` (LB's
  `ignored`). It was legal, it just lost.
- Custody stays the shipped `vouches`.

#### 11.3 Waiting, watching, retrying

| Need | Spelling |
|---|---|
| wait for a write's final outcome (rare: tests, save-and-navigate) | `await client.$operations.get(id).settled()` ★: on `OperationRef`, never on `Write` |
| every refusal or correction, exactly once, even after a restart | `client.$operations.onOverruled(listener)` ★; React `useOverruled(listener)`. Refusals are persisted until a listener has seen them; awaiting `settled()` claims the refusal, so no double toast (J2 `wait()` claims) |
| list by outcome | `client.$operations.list({ outcome, label?, workspaceId? })` ★: a live descriptor usable with `useQuery` (replaces v1's `refused()`/`byRow`; shipped `unsettled()` and `byEvent` stay) |
| retry after a refusal | `client.issues.create.retry(operationId, (input) => edited)` ★ on the leaf, typed by that leaf's input: a **new** operation; the refused id stays refused (J2) |
| row history | `mesh.history(table, key)` (shipped) |
| sign-out with pending writes | pending operations are kept **per account** and resume when that account signs in again ★ (FS); other accounts on the device never see them |

#### 11.4 Capability checks (shipped)

`useCan(client.issues.update.can({ workspaceId, id }))` returns a `boolean`, as shipped. On
procedures with a `.server` guard a `true` is advice; the UI shows `pending` until the server
judges the write. No shape change.

#### 11.5 Write mechanics ★ (one SQL transaction)

1. Validate the input.
2. Take the engine's write lock (serialized per engine) and open a transaction.
3. Arm capture **by transaction, not by regex**. Run the handler.
4. Net the per-row changes. Check the PK against the `RowKey`, column types and `permissions` (whose `only` / `except` / `columns` bound which columns may change)
   (`old`/`next` on whole rows). Record `deps`: the above-base rows the handler read or wrote.
5. Allocate `(author, partition)` seq, the HLC stamp, `basis` = the newest held checkpoint, and
   `prev` = this author's previous core hash. Sign, append, fold, project, and write the operation
   row.
6. COMMIT. Any failure rolls everything back and returns a typed error.

The outbox then sends the event **only on links whose verified grants cover its partition** ★
(security #8).

---

## Part III — The backend: ingest, verdicts, rollback

### 12. The ladder: every door

**Doors.** The relay, the relay fleet, every peer link, the authority, HTTP, CDC, and snapshots
all run it. Direct database writes are blocked: the app's Postgres role has `SELECT` only.
Snapshots are accepted only when requested and certified by a checkpoint.

**Rungs.** The class column says what a failure means:
- **drop**: garbage. No record is kept; the sender is rate-limited.
- **park**: kept with its bytes and re-tried when the missing thing arrives.
- **refuse**: advice at a peer, **final at the authority**.

Each event is validated **on its own**. A failure never drops the batch around it (TinyBase drops a
whole message for one bad stamp). A refused or parked event never enters digests, snapshots or
served state (TinyBase forwards refused values for exactly that reason).

| # | Rung | Check | Class (peer / authority) |
|---|---|---|---|
| 0 | link | authenticated link; per-peer **and** per-IP budgets; frame size | drop |
| 1 | decode | canonical CBOR | drop |
| 2 | signature | Ed25519 over the received core bytes | drop |
| 3 | dedup | `(author, partition, seq)` held with the same hash: answer with the stored outcome | — |
| 4 | equivocation | same `(author, partition, seq)` with a different hash, or a broken `prev` chain | evidence frame / §13.5 |
| 5 | schema version | newer than this build | park |
| 6 | clock | `hlc ≤ now + bound`. **Peer bound 30 s, authority 60 s** (a peer's bound is tighter, so honest peers never get refused). The authority parks while within 10 min, then refuses | park / park → refuse |
| 7 | causality | `seq` contiguous per `(author, partition)` (holdback by **receipt**); `hlc` and `basis` never decrease per author | park (gap) / refuse (regression) |
| 8 | basis | `basis` names a checkpoint this node holds, or is waiting for | park |
| 9 | grant | a verified grant for `(device, partition)` valid **at `basis.at`** | park / refuse |
| 10 | revocation | not revoked as of `basis`; voided chains included (§7.4) | refuse |
| 11 | lease | the event's first covering checkpoint is within the partition's `lease` of `basis`, counted in **authority-up time** (§13.6) | park / refuse |
| 12 | partition | the kind matches, the grant lists it; reserved-table author class | refuse |
| 13 | dependency | updates and deletes target a row held, or held as a tombstone; at the server, every `deps` event is judged first | park |
| 14 | columns | known table; PK = `RowKey` and unchanged; types; `.check()` | park (unknown table) / refuse |
| 15 | rules | `permissions[op]` over whole `old`/`next` rows, under the policy at `basis`. Skipped for the authority's own events (§8.3) | refuse |
| 16 | server only | the procedure's `.server` guard, then the **replay** of `.handler` (§4, §13.4); `.unique()` | — / accept, correct or refuse |

**Sealed partitions.** Relays can't read them, so relays run rungs 0–12 only; devices and the
authority run them all.

**What a node does with each result:**

| Result | Store | Serve or fan out | Tell |
|---|---|---|---|
| admitted | yes | to covered links | ack |
| park | yes, with bytes, persisted; capped per author, and only for authors holding a verified grant | **forward toward the authority only** | — |
| refuse (peer) | yes, with bytes, flagged | **forward toward the authority only**; never to other peers | `refusal` frame to the author, `final: false` |
| refuse (authority) | §13 | in the next checkpoint | the checkpoint |
| drop | no | no | rate-limit |

That is correctness fix #5: a peer that refuses (perhaps on a stale `_policy`) never strands an
event the authority would accept. The bytes still reach the authority, and the author's queue isn't
pinned. `ahead` lists only events held with their bytes.

---

### 13. Checkpoints: verdicts, time and rollback

#### 13.1 The checkpoint chain ★

```ts
interface Checkpoint {
  v: 1;
  partition: PartitionKey;                 // mandatory (main leaves it optional)
  epoch: string;                           // changes only on authority reset/restore (§13.7)
  n: number;                               // per (partition, epoch), +1 each
  prev: Hash;                              // hash of checkpoint n-1 (chain)
  at: Temporal.Instant;                    // authority clock
  up: Temporal.Duration;                   // cumulative authority-up time (lease clock, §13.6)
  self: SeqNum;                            // the authority's own seq in this partition
  cursors: { delta: [PeerId, SeqNum][]; root: Hash };   // changed cursors + Merkle root of all
  heads: Hash;                             // Merkle root of each author's latest core hash (equivocation)
  refused: { event: EventId; reason: RefusalReason; because?: string; root?: EventId }[];  // since n-1
  policy: Hash; revocations: Hash;
  state: Record<TableName, Hash>;          // per-table digest of the confirmed state AT this checkpoint
  relations: Hash;                         // ★ sparse Merkle root of the relation index AT this checkpoint (§8.7, §8.8)
  sig: Signature;                          // the authority's key (or a certified stand-in, §13.7) — never a delegate
}
```

**An event is final** when the node holds the chain contiguously through some `n` whose cursors
cover the event. It is **accepted** unless some checkpoint in the chain lists it in `refused`.

Because refusals live **inside** the signed checkpoint:
- a relay can't withhold them (security #5);
- they can't arrive "after" the acceptance (correctness #2);
- they need no separate `_verdicts` table. v1's table is gone.

Prior art: PowerSync's checksum gate (data is published only against a complete checkpoint) and
Jazz 2's `FateUpdate`. Checkpoints use deltas and a Merkle root, so their size doesn't grow with the
number of authors (correctness #13). Authors fully compacted below every cursor are retired from
the delta.

#### 13.2 Layers on a device

| Layer | What | Stored |
|---|---|---|
| **base** | state as of checkpoint `n`, whose per-table digests match `checkpoint.state` | yes; Turso keeps base pre-image pages for cheap restore, the equivalent here is `base_rows` |
| **above** | every admitted event above the base's cursors, own and others' | the log; state is the fold `base ⊕ above` |

Reads see `base ⊕ above` (§10). When checkpoint `n+1` arrives (or several at once, batched):

1. **Advance the base.** `base ⊕ (events now covered, minus refused)`. Verify the per-table
   digests. A mismatch means the node is missing or holds wrong events: it repairs from a
   certified snapshot and reports `snapshot-untrusted`.
2. **Recompute** every row touched by a refused event, from `base ⊕ the remaining above events`
   (P re-resolution, Q/T recompute). Batched: collect the affected `(table, key)` set, refold each
   row once, using an `events_by_row` index (correctness #13).
3. **Cascade is the authority's.** It lists cascaded events in `refused` with `root`. Peers don't
   decide cascades (correctness #4b). For **unjudged** events above the new base that read a
   refused event's rows, a peer re-runs the ladder as **advice only**, which may move their
   operation to `pending` but never to `refused`.
4. **Settle operations.** `verdict` is written on each covered own operation. A refusal is
   persisted for `onOverruled` until it is claimed.
5. **Compact.** Events ≤ the base's cursors may be dropped from the log, since the base now holds
   them, certified (correctness #2, #3).

Normal-form merges (snapshot or repair) are accepted **only into the base and only with a
certificate** (correctness #3: a repair can't resurrect a refused contribution).

#### 13.3 Counters and text

A refused counter contribution is never retracted; it is simply never added. Recompute starts from
the base, whose counters hold accepted contributions only.

A **corrected** counter write, where the server's replay computed a different increment, is
applied as the server's own contribution.

For Loro `text`:
- the base is rebuilt with a refused delta excluded;
- later deltas whose Loro frontier depends on it are refused by the server as cascades, and their
  authors can retry;
- an edit older than the checkpoint horizon is refused `Stale` (Liveblocks' retention window).

#### 13.4 The server's replay, and `deps` ★

- **Replay.** For every event, the server runs the procedure's `.server` guard (if any), then
  re-runs its `.handler` with the event's input, `id()` and `now`, against authoritative state
  (§4). Effects that match mean accepted; different effects mean corrected; a throw means refused.
  This replaces v1's per-table `judge` and the read-set OCC check. Any read the handler makes, such
  as "stock > 0", is re-made against the real state (Zero and Replicache re-run the mutator; Convex
  re-checks read sets).
- **`deps`** is the set of above-base events whose rows the handler read or wrote, captured by the
  transaction. The server uses it to order replays: an event is replayed only after its deps are
  judged. If a dep was refused, the event is replayed without it, which usually corrects or refuses
  it as a cascade.
- **Receivers never trust `deps` alone.** Cascade candidates come from the refused event's write
  set (security #7).

#### 13.5 Equivocation ★ (security #6, correctness #14)

- Every core carries `prev`, the author's previous core hash per partition, so each author's log is
  a hash chain, and checkpoints commit to every author's head.
- A conflicting second core is forwarded as an `evidence` frame with both signed cores. It is never
  silently dropped.
- **The variant a checkpoint covered first wins.** The authority refuses the other variants with
  `Equivocation`, revokes the author's grant **from that seq**, and offers `onEquivocation` to the
  app.
- Once compacted, the checkpoint's `heads` root still settles which variant is real.

#### 13.6 Time: basis and lease ★ (security #3, #9; correctness #6; S N4)

- Every event names its `basis`: the newest checkpoint its author held when writing. A receiver
  that doesn't hold that checkpoint parks the event until it arrives. `basis` never decreases per
  author.
- **Grants, revocation and policy are all judged at `basis`.** That is a time the authority signed,
  not one the author chose.
- **Lease.** An event is acceptable only if its first covering checkpoint is within the partition's
  `lease` of its basis, measured in **authority-up time** (`checkpoint.up`), which doesn't advance
  while the authority is down.
  - A stolen device's window is at most `lease` of authority-up time, then its writes are refused.
  - A weeks-long outage refuses nobody: the lease clock stopped.
  - v1's "receipt vouched before revocation" clause is **deleted** (security #3).
- **Honest bound, stated once.** A revoked device can still write events that are accepted, for up
  to `lease`, as long as its basis predates the revocation. Default `lease` is 7 days; strict
  partitions set hours.

#### 13.7 Authority availability, failover and fleets ★ (correctness #6, #8)

| Situation | Behavior |
|---|---|
| authority down | devices keep writing and syncing peer-to-peer; everything stays above the base; the lease clock is frozen; compaction pauses. Under `storage-pressure`, a device may collapse above-base `settle: "peer"` events into a **local** base (never authority-table events), and reports it |
| long outage | the issuer may certify a **checkpointer stand-in** key (a cold-standby server) that continues the same epoch and chain |
| fleet | **one checkpoint writer per partition**, held by a Postgres advisory-lock lease. Other instances ingest and serve. guards, replays and `.unique()` run under SERIALIZABLE |
| restore from backup | on boot the authority **collects its own signed checkpoints back from the mesh** and adopts every one newer than its backup as binding before judging anything. If it can't, it starts a new `epoch`, and devices re-base from a certified snapshot (L `backendId`, E handle 409). A device seeing an older chain than one it holds refuses it (C `maxObservedTimestamp`) |
| durability | checkpoints are fsynced before emission |

#### 13.8 The queue

| Situation | Behavior |
|---|---|
| refused (final) | terminal; cursors advance; never re-sent; persisted for `onOverruled` |
| refused or parked by a peer | forwarded toward the authority; not re-sent to that peer |
| superseded (concurrent later delete) | terminal, not an error (LB `ignored`) |
| authority unreachable | not a verdict; operation stays above the base; `$status` shows "no route to authority" |
| transient server error | retried with jittered backoff, bounded per event, then `$recovery` reports `authority-unavailable`. The class comes from the typed error, never from message text (CD, Q) or the SQL error class (TU). Resource exhaustion jumps to maximum backoff (FS) |
| lost ack | the operation reads "possibly stored" (LB), and the next checkpoint settles it; never "failed" (I, Q timeout = reject) |
| restart | outbox = log; operations, parked events and unclaimed refusals all persisted |

#### 13.9 Writes from other doors

- **HTTP.** One transaction: capture → ladder → sign → append → project → operation row, COMMITted
  together (S P9). Principal from `caller`. Writes go through the ladder; reads through the caller's
  read policy (§8.6), which replaces fail-open RLS (S P11).
- **CDC.** The authority's own events: laddered like any write, with the rules rung skipped (§8.3);
  each mapped row names its partition.
- **Direct SQL.** Refused by Postgres roles: `syncmesh_engine` owns, `syncmesh_app` gets `SELECT`.
- **Corrections.** `server.$correct(tables.invoice, key, patch, { reason })` ★, typed by table. It
  is an authority write that marks the displaced operation `correction` (shipped semantics); when
  the authority picked the final value it says so (LB's "rectified" op).

---

## Part IV — Under the hood

### 14. Merge

| Strategy | Allowed on | Semantics | From |
|---|---|---|---|
| `lww` | all | higher `(hlc, peerId)` wins per cell | S. The HLC is bounded by rung 6, so a future stamp can't win forever |
| `max` / `min` | all | by value, then lww | S |
| `counter` ★ | `peer` | PN-counter: per-author contributions summed; written as `increment(n)` | Z avoid (lost counter updates); FS avoid (base-value leak) |
| `set` ★ | `peer` | add-wins observed-remove set | A, Y |
| `text` ★ | `peer` | a Loro text CRDT per cell, merged by its own algorithm; base rebuilt on refusal (§13.3) | O, Y |
| row existence | all | insert/update vs delete by the later stamp; a delete keeps stamps only (fixed on `main`) | S |

Losing values stay inspectable through `mesh.history` (CD `_conflicts`).

### 15. Sync protocol

**Event core.** `[core, sig]`, canonical CBOR, bytes kept verbatim. Keys:

| Key | Field | Status |
|---|---|---|
| 0 | v | shipped |
| 1 | peerId | shipped |
| 2 | seq per `(author, partition)` | ★ (was per author) |
| 3 | hlc `[ms, logical]` | shipped |
| 4 | schemaVersion | ★ |
| 5 | procedure | shipped |
| 6 | partition | shipped |
| 7 | changes | shipped |
| 8 | deps (§13.4) | ★ |
| 9 | prev (core hash) | ★ |
| 10 | basis (checkpoint hash) | ★ |
| 11 | input (the procedure's validated input, for the server's replay) | ★ |

**Session frames:**

| Tag | Frame | Change |
|---|---|---|
| 0 | `grant` | only for the salted-hash partition intersection ★ |
| 1 | `grant-request` | signed by the requesting key ★ |
| 2 | `cursors` | per `(author, partition)`; `from` must equal the link's authenticated peer ★ |
| 3 | `event` | shipped |
| 4 | `presence` | grant- and schema-checked on receive ★ |
| 5 | `digest` | BLAKE3 over sorted `(key, stamp)` of **confirmed** state only ★ |
| 6 | `snapshot` | requested only; carries the checkpoint and certificate ★ |
| 7 | `refusal` ★ | `{ event, reason, because?, final: false }` from a peer |
| 8 | `checkpoint` ★ | the signed checkpoint |
| 9 | `evidence` ★ | two conflicting signed cores |
| 10 | `verdict-req` ★ | "which checkpoint covers these events?"; answered only to the author or to covered peers |

**Relay frames.** As shipped (challenge-proven join, hello, page, relayed, blobs), plus
checkpoints in pages and `refusal`. Catch-up is filtered by **verified grants**, not by
self-declared interest.

**Close codes.** 4400–4499 means don't reconnect; 4500+ means reconnect with jittered backoff (Y, O).

**Catch-up.** Per-`(author, partition)` contiguous cursors with `ahead` and holdback (S).
Resumption is keyed by the remote storage incarnation (A). Range-based set reconciliation is
optional for BLE groups of three or more (V, D). Below the retention floor, a joiner gets a
certified snapshot.

### 16. Storage

| Store | Contents |
|---|---|
| log | `(peer, partition, seq) → core, sig, status (live \| parked \| peer-refused \| refused)`, plus `events_by_row` ★ |
| base ★ | `base_rows` + base cursors + held checkpoint chain |
| state | `base ⊕ above`, materialized |
| projection | the app's Drizzle tables. On **devices**, synced tables carry no UNIQUE or FK constraints, because recompute and provisional rows would break them (correctness #10). The authority keeps its own |
| operations | shipped `_syncmesh_operations` + `verdict`, `input` (local) ★ |
| parked, peer refusals ★ | persisted, capped per author |
| grants | keyed `(device, partition)` ★ |
| blobs | keyed **`(partition, hash)`** ★ (security #10), chunked at 256 KiB, resumable |
| peer state ★ | `(peer, incarnation, cursors)` |
| drafts | shipped |

**Atomicity.** Append, fold, projection, operations and the checkpoint advance are one transaction
per batch, always.

**Postgres roles** ★: `syncmesh_engine` owns everything; `syncmesh_app` has `SELECT` only.
Server reads go through the caller's read policy (§8.6). RLS is an optional second layer for
tools outside Drizzle: forced, generated with `pgPolicy`, and **fails closed** when a setting is missing.

### 17. Offline, multi-tab, revocation of custody

- **Offline.** Writes are always accepted; reads are local; authority calls fail now or are queued
  idempotently (`queuedLink`).
- **Restart.** Restores the base, log, operations, parked events and unclaimed refusals.
- **Browser.** One leader per identity owns storage and network, elected with Web Locks with queued
  requests; tabs are followers (shipped `serveMesh` / `connectMesh`; L). A follower's write becomes
  the leader's event.
- **Native.** An exclusive directory lock; a second open fails `StoreLocked`.
- **Custody ends** ★. When a device's grant for a partition is revoked or expires unrenewed past the
  lease, the device **purges that partition's store** (FS purges on a denied read).
- **Sealed partitions rotate their content key** on revocation (`main` `KeyRing`/`KeyEpoch`), so a
  revoked device reads nothing new. It can't unread what it already held, and the API doesn't
  pretend otherwise.

### 18. Transports

`ble`, `lan`, `awdl`, `wifiAware`, `webSocket`, `webSocketListener`, `http`, all shipped. One
session per peer across media; the route scorer picks per frame class; `$transports.add/remove`;
`knocks`.

**Admission** is derived from grants (non-empty partition intersection, or a rate-limited grant
request). `admission` is an override that fails closed with a `Temporal.Duration` timeout (D).

**Health.** `$status` reports per-source conditions such as "BLE permission denied", "app in
background", "no route to authority" (D).

### 19. Presence and blobs

**Presence** (shipped `$presence(instance)`):
- On receive ★: signature, a grant covering the partition, the topic's `columns`, and
  `expires ≤ now + ttl`.
- Relays serve presence only to covered peers.
- `ttl` is a `Temporal.Duration` ★.

**Blobs.** Shipped verbs `put`, `fetch`, `stream`, `retain`, `release`, `retained`, `has`. ★ They
are reached the way presence is, by instance: `client.$blobs(workspace.of(id)).put(bytes)`. A blob
is served only to peers covered for **that** partition. Referencing it from another partition
means re-uploading it (security #10). Unreferenced blobs are released after `retain`.

### 20. The server

```ts
// server.ts — every import shown
import { createServer, postgres } from "@syncmesh/orpc";
import { postgresDriver } from "@syncmesh/postgres";
import { createIdentity, hexToBytes } from "@syncmesh/wire";
import { Temporal } from "@syncmesh/temporal";
import connect from "postgres";
import { auth } from "./auth.js";
import { schema } from "./sync/schema.js";
import { router } from "./procedures/index.js";       // the SAME router the client gets — .server steps included

const issuerKey = createIdentity(hexToBytes(process.env.ISSUER_SEED!)).unwrap();
const authority = createIdentity(hexToBytes(process.env.AUTHORITY_SEED!)).unwrap();

export const server = await createServer({
  schema,
  procedures: router,                                  // no handlers map: the server halves are in the chains
  identity: authority,                                 // the server IS the authority
  storage: postgres({ driver: postgresDriver(connect(process.env.DATABASE_URL!)) }),   // reads: the read policy (§8.6); rls: true only for tools outside Drizzle
  trust: { issuer: issuerKey.peerId, issuerKey, authority: authority.peerId },
  caller: async (request) => resolvePrincipal(await auth.api.getSession({ headers: request.headers })),  // ★ the HTTP door
  custody: { websocket: true },                        // shipped: also act as the relay
  checkpointEvery: Temporal.Duration.from({ seconds: 5 }),  // ★
});

Bun.serve({ port: 8080, fetch: server.fetch, websocket: server.websocket });
```

**`createServer` options.** The shipped `ClientOptions` plus `custody`, and ★ `caller` and
`checkpointEvery`. The `handlers`, `watchdogs`, v1's `judge` and `hooks` are gone: write logic
lives in the procedure chains, and logging uses the shipped `onTelemetry`.

**The `Server` object.** As shipped: `api`, `mesh`, `fetch`, `websocket`, `custody`,
`openapi(info)`, `stop()`. Added ★: `$policy.set(partition, doc)` and `$checkpoint(partition)`.

**A scheduled job** is plain app code calling a `.server` procedure:

```ts
setInterval(() => server.api.issues.sweepStale({ workspaceId }), durationMs(Temporal.Duration.from({ hours: 1 })));
```

### 21. Errors

Shipped names are kept: `InputInvalid`, `AuthorityUnreachable`, `NothingWritten`, `StoreLocked`,
`PolicyDenied`, and the rest. Every error is a `TaggedError` with a `cause`.

**Two classes, decided by type** (FS's code table): terminal (`WriteError`, `Refused`) and
retryable (`AuthorityUnreachable`, `StoreFailure`, `RateLimited`).

**New** ★:
- `Refused { reason: RefusalReason; because?; root? }`
- `IdempotencyConflict`
- `GrantChainInvalid`, `DelegationExceeded`, `DeviceProofInvalid`
- `Stale`
- `RefusalReason` values: `PolicyDenied`, `SchemaViolation`, `WrongPartition`,
  `PartitionNotGranted`, `ReadOnlyPartition`, `GrantRevoked`, `LeaseExpired`, `ClockAhead`,
  `CausalityViolation`, `Equivocation`, `Conflict`, `Judged`, `Cascade`, `Stale`

### 22. Observability, devtools, testing

- **`$status`, `$inspect`, `$recovery`** as shipped. ★ Additions: `$inspect.checkpoints()`,
  `$inspect.parked()`, and the recovery issues `refused-unclaimed`, `base-mismatch`,
  `authority-epoch-changed`.
- **Devtools panels** ★: checkpoint chain, base vs. above, parked/refused, evidence.
- **`@syncmesh/testing`** ★:
  - `testMesh({ devices, authority })` with a mock authority: `refuseNext`, `failNext`, `down()`,
    `up()`, `restore(backup)`, `advance(duration)`.
  - A **convergence harness**: random order, duplication and loss across N peers, asserting
    identical bases, digests and verdict sets (Y `TestConnector`).
  - A **rejection suite**: every `RefusalReason` × {author online, offline, relayed} × {with and without a `.server`
    guard}, asserting rollback, cascade, cursor advance and `onOverruled` exactly once.
  - **Every counterexample from §27 as a regression test.**
- **Shipped suites, kept:** `driverTests`, `transportTests`, `virtualAir`, wire vectors (plus
  grant v2, checkpoint, event-core v2), and chaos.

---

## Part V — The complete public API

Shipped signatures are abbreviated; ★ marks additions and changes. Types are written so inference
carries them (the type review's issues are fixed here).

### 23. Signatures

#### 23.1 `@syncmesh/schema`

```ts
function partition<const K extends string, const R extends readonly string[], S extends StandardSchemaV1 = never>(
  kind: K, options: { roles: RoleSet<R>; claims?: S /* ★ §7.3 */; sealed?: boolean; lease?: Temporal.Duration /* ★ */ },
): Partition<K, R, Output<S>> & { of(id: string): PartitionKey<K> /* ★ */ };
function ladder<const R extends readonly string[]>(...roles: R): RoleSet<R>;   // shipped
function flat<const R extends readonly string[]>(...roles: R): RoleSet<R>;

function drizzleTable<const D extends DrizzleTableLike, P extends Partition,
  const Rel extends Record<string, Relation> = {}, const Access extends Record<string, AccessSet> = {}>(table: D, options: {
  partition: P;
  relations?: (ctx: RelationsCtx<D>) => Rel;                          // ★ §8.7: what a row points at
  access?: (ctx: AccessCtx<keyof Rel & string>) => Access;            // ★ §8.7: who counts as viewer, editor, …
  permissions?: (ctx: PermissionCtx<Row<D>, PartitionRoles<P>, PartitionClaims<P>, keyof Access & string, Ops>)   // ★ was `allow`
    => PermissionBlock<PartitionRoles<P>, Ops>;
  merge?: Partial<Record<ColumnName<D>, StrategyName>>;
  operations?: readonly Ops[];                          // ★
  replicate?: "devices" | "authority-only";             // ★
  retain?: Temporal.Duration;                           // ★
  onWarn?: (w: DrizzleWarning) => void;
}): TableEntry<D, P>;                                   // the whole entry — no spreading

const accounts: AccountsTarget;                          // ★ the target of an edge to an account (§8.7)

function syncSchema<const T extends Record<string, TableEntry<any, any>>, const PC extends PresenceMap>(
  manifest: { tables: T; presence?: PC },
): Schema<T, PC>;                                       // ★ table names and row types survive (mapped over T)
```

#### 23.2 Rule builders

```ts
type PermissionBlock<Roles extends string, Ops extends string> =                  // ★ was AllowBlock
  Partial<Record<"read" | "insert" | "update" | "delete" | Ops, Permission<Roles>>>;
type Permission<Roles extends string> = Roles | true | Rule | RoleEntries<Roles>;  // ★ a role name means that role and up
type RoleEntries<Roles extends string> =                                          // ★ the role object; no reserved `authority` key
  Partial<Record<Roles, true | Rule | Changes | { when?: Rule; columns?: Changes }>>;
type Changes = Rule /* only / except */ | Record<string, true | Rule>;           // ★ which columns an update may change

interface PermissionCtx<Row, Roles extends string, Claims, AccessName extends string, Ops extends string> {   // ★ was AllowCtx
  role(name: Roles): Rule; account: Token; device: Token; at: Token;             // ★ at: the event's own stamp; authority() removed
  old: RowValues<Row>;                      // ★ only stable columns (derived from update's entries) pass the startup check
  next: RowValues<Row>;                     // ★
  claims: { [K in keyof Claims]-?: ClaimValue<Claims[K]> };                      // ★ typed from the partition's `claims`
  can(module: string, action: string): Rule;                                      // reads the `statements` claim
  is(access: AccessName): Rule;                                                   // ★ §8.7
  only(cols: readonly (keyof Row)[]): Rule; except(cols: readonly (keyof Row)[]): Rule;   // ★ except
  any(...r: (Rule | RoleEntries<Roles>)[]): Rule; all(...r: (Rule | RoleEntries<Roles>)[]): Rule; not(r: Rule): Rule;
  deny(because?: string): Rule;                                                   // ★ was deny({ because }); allow() is now `true`
}
type RowValues<Row> = { [K in keyof Row]-?: ColumnValue<Row[K]> };               // ★ old.x / next.x
interface ColumnValue<T> {
  equals(v: T | Token): Rule; oneOf(vs: readonly T[]): Rule; isNull(): Rule;
  atMost(v: T): Rule; atLeast(v: T): Rule; lessThan(v: T): Rule; greaterThan(v: T): Rule;   // ordered columns only
}
interface ClaimValue<T> {                                                         // ★ claims.x
  equals(v: T | ColumnValue<T>): Rule;
  has(column: ColumnValue<Element<T>>): Rule;    // list claims only: the list holds the row's value
  includes(v: Element<T>): Rule;            // list claims only: the list holds a literal
}

interface RelationsCtx<D> {                                                       // ★ §8.7, Drizzle-shaped
  one<T extends DrizzleTableLike | AccountsTarget>(target: T, o: { from: TableColumn<D>; to?: TableColumn<T> }): Relation;
  many<T extends DrizzleTableLike | AccountsTarget, J extends DrizzleTableLike>(target: T,
    o: { through: J; from: TableColumn<J>; to: TableColumn<J>; where?: Partial<Row<J>> }): Relation;
}
interface AccessCtx<RelName extends string> {                                     // ★ §8.7
  shared(o: { grantedBy: string }): AccessSet;
  via(relation: RelName, access: string, o?: { depth?: number }): AccessSet;
  any(...s: (AccessSet | Path<RelName>)[]): AccessSet; all(...s: (AccessSet | Path<RelName>)[]): AccessSet;
  not(s: AccessSet | Path<RelName>): AccessSet;
}
type Path<RelName extends string> = RelName | `${RelName}.${string}`;            // first segment typed; the rest checked by syncSchema
```

Names: `RowValues` / `ColumnValue`, because `Column` and `Columns` are already `@syncmesh/schema`
exports; `RolesOf` → `PartitionRoles`, renamed on touch to match `PartitionClaims`.

#### 23.3 `procedure()` (shipped builder, ★ terminals)

```ts
function procedure(): { route<M extends QueryMethod | WriteMethod>(r: RouteMeta & { method: M }):   // shipped
  Prefix<M extends QueryMethod ? "query" : "mutation"> };
const query: Prefix<"query">; const mutation: Prefix<"mutation">;                                   // shipped shorthands

interface Prefix<K, I = void, O = unknown, E extends DeclaredErrors = {}> {   // the contract: pure data, exportable
  input<S extends StandardSchemaV1>(s: S): Prefix<K, Output<S>, O, E>;
  output<S extends StandardSchemaV1>(s: S): Prefix<K, I, Output<S>, E>;
  errors<const X extends DeclaredErrors>(m: X): Prefix<K, I, O, E & X>;
  // terminals ★
  client(fn: (ctx: { input: I; next: () => Promise<void> }) => Promise<void>): Prefix<K, I, O, E>;     // device only
  server(fn: (ctx: ServerContext<I, E>) => Promise<O> | O): ServerLeaf<K, I, O, E>;                     // the authority only
  handler(fn: K extends "query" ? (ctx: QueryContext<I>) => Runnable<O> : (ctx: MutationContext<I>) => Promise<O> | O): Leaf<K, I, O, E, "offline">;
}
// ServerLeaf is a finished leaf (where: "server") that also offers .handler(fn) → Leaf<K, I, O, E, "offline"> (then .server was a guard)
interface MutationContext<I> { input: I; db: MeshDb; principal: Principal | undefined; self: PeerId; id(): string; now: Temporal.Instant }
interface QueryContext<I>    { input: I; db: ReadOnlyDb; principal: Principal | undefined; self: PeerId }
interface ServerContext<I, E> { input: I; db: MeshDb; principal: Principal | undefined; request?: Request; errors: ErrorFactories<E>; because(reason: string): void }
```

#### 23.4 `createClient` and `Client`

```ts
function createClient<R extends Router, T, PC>(options: {
  schema: Schema<T, PC>; procedures: R;          // the router of finished leaves
  storage?: SqliteStorage | PostgresStorage;    // shipped: sqlite({ dir, driver, stores, store, stateStore, blobs }) | postgres({ driver, rls, blobs })
  trust?: { issuer?: PeerId; authority?: PeerId; issuerKey?: Identity; accountKey?: Identity; accounts?: boolean; mode?: "granted" | "open" /* ★ */ };
  auth?: SessionProvider;                        // betterAuth(client) ★ | jwtSession(...) ★ | createAuth(...)
  link?: AuthorityLink;                          // httpLink(url) | queuedLink(...): carries .server-only calls
  transports?; knocks?; mesh?; admission?; certificate?; entropy?; identity?; onError?; now?; undoDepth?; clockDrift?;   // shipped
}): Client<R, PC>;

// each leaf of R:
//   query (both)       → (input) => QueryCall<T>                    local read
//   query (server)     → (input) => QueryCall<T>                    goes over `link`
//   mutation (both)    → (input) => Write<T>                        shipped: { id, committed, status, subscribe }
//                        .can(input) => CanCall (shipped; useCan → boolean) · .retry(operationId, edit?) => Write<T> ★
//   mutation (server)  → (input) => Promise<Result<T, CallError | DeclaredError<E>>>   over `link`, idempotent by request id
type Client<R, PC> = Api<R> & {
  $ready; $status; $transports; $peers; $routes; $inspect; $schema; $query; $accounts; $drafts; $auth; $flush(); $close(); $mesh;   // shipped
  $operations: OperationsView & {                // get(id) → OperationRef (+ .settled() ★), byEvent, unsettled, receipts ★ (was receiptsOf), soleCustody, vouches ★ (was vouchesOf)
    list(filter: { outcome?: OperationOutcome | readonly OperationOutcome[]; label?: string }): QueryCall<OperationRow>;  // ★
    onOverruled(listener: (op: OperationRow) => void): () => void;                                                       // ★
  };
  $grants: MeshGrants & { refresh(): Promise<Result<void, CallError>> /* ★ */ };
  $access: {                                     // ★ §8.7
    check(table: TableName<T>, id: string, access: AccessName<T>, account: AccountId): Promise<Result<"yes" | "no" | "unknown", StoreFailure>>;
    who(table: TableName<T>, id: string, access: AccessName<T>): Promise<Result<AccessTree, StoreFailure>>;
  };
  $presence(instance: PartitionKey): Topics<PC>;   // shipped
  $blobs(instance: PartitionKey): Blobs;           // ★ by instance (security #10); verbs shipped
};
```

#### 23.5 `createServer` and `Server`

```ts
function createServer<R, T, PC>(options: ClientOptions<R, T, PC> & {
  custody?: Custody;                                         // shipped: also act as the relay
  caller?: (request: Request) => Promise<Caller | undefined>;  // ★ shipped Caller type; undefined ⇒ 401
  checkpointEvery?: Temporal.Duration;                       // ★
  idempotency?: IdempotencyStore;                            // shipped type; default Postgres ★
}): Promise<Server<R, PC>>;

type Server<R, PC> = Client<R, PC> & { api; mesh; fetch; websocket?; custody?; openapi(info); stop() } & {   // shipped
  $policy: { set(partition: PartitionKey, doc: PolicyDoc): Promise<Result<void, WriteError>> };   // ★
  $checkpoint(partition: PartitionKey): Promise<Result<Checkpoint, StoreFailure>>;               // ★
};
```

#### 23.6 `@syncmesh/auth` ★

```ts
// client
function betterAuth(client: BetterAuthClient): SessionProvider;
function jwtSession(o: { getToken(): Promise<string | null> }): SessionProvider;
// shared — an oRPC router fragment (procedures are oRPC)
// @syncmesh/auth/contract: grantContract = procedure().route({ method: "POST", path: "/syncmesh/grants" }).input({ device, nonce, sig }).output({ grants })
function createGrantExchange<P extends Partition>(o: {   // ★ was grantExchange(contract, o)
  memberships(ctx: ServerContext<unknown, {}>): Promise<readonly { partition: PartitionKey<P["kind"]>; role: PartitionRoles<P>; claims?: PartitionClaims<P> /* ★ typed */; mayIssue?: { roles: PartitionRoles<P>[] } }[]>;
  validFor: Temporal.Duration;
}): ServerLeaf<typeof grantContract>;   // = grantContract.server(...), route attached
function mergeStatements(statements: readonly Statements[]): Statements;   // the union of Better Auth role statements
// @syncmesh/schema
interface RoleSet<R extends string> { senior(held: readonly string[]): R | undefined }   // ★ the most senior known role held; ladders only
```

#### 23.7 `@syncmesh/react`

`syncmeshReact(client)` returns `{ api, Provider, useStatus, usePeers, useLinkEvents, useSession,
useRoutes }`, as shipped. The data hooks are standalone imports, as shipped: `useQuery`,
`useLiveQuery`, `useCan` (→ `boolean`), `useOperation`, `usePresence`. Added ★:
`useOverruled(listener)`.

#### 23.8 `@syncmesh/testing` ★

- `testMesh(o)`: devices, `authority`, `link(a, b)`, `partition(...)`, `advance(d)`
- the mock authority: `refuseNext(n, reason)`, `failNext(n)`, `down()`, `up()`, `restore(backup)`
- `convergence(o)`
- `rejectionSuite(o)`

#### 23.9 `@syncmesh/drizzle`: the read policy ★ (§8.6)

```ts
function createReadPolicy<T, PC>(schema: Schema<T, PC>, principal: Principal | undefined): ReadPolicy;
interface ReadPolicy {
  view<D extends PgTable | Subquery>(table: D): D | Subquery;   // the rows this caller may read, aliased as the table; no rule ⇒ `where false`
}
class PolicyDialect extends PgDialect {                          // overrides buildFromTable and buildJoins
  constructor(policy: ReadPolicy);
}
class UnfilteredSql extends TaggedError("UnfilteredSql")<{ message: string }> {}   // raw SQL on the caller's db
```

### 24. Every export, by package (generated from `main`, plus ★)

This inventory is `main` as shipped, including its grandfathered `*Of`/`*For` exports (`snapshotOf`,
`storeNameFor`, …). Under the naming skill each is renamed when a ★ change touches its module, never
in a rename-only sweep. Collision-registry names (`syncOf`, `scopeOf`, `identityOf`, `windowOf`,
`epochOf`, `bodyOf`, `mintFor`) are fixed on sight.

#### `@syncmesh/browser` (75 exports)

`Ask`, `CallBody`, `CallPath`, `CarrierPort`, `ClientMessage`, `ConnectOptions`, `ConnectScope`, `Control`, `DeviceReading`, `DeviceSource`, `DirectLink`, `Elector`, `EnterBody`, `FollowerClient`, `FollowerMesh`, `HostCensus`, `HostMesh`, `HostMessage`, `HostScope`, `HostWorkerUnavailable`, `InspectAnswer`, `InspectBody`, `LeaveBody`, `LedgerAnswer`, `LedgerBody`, `LedgerFailure`, `LedgerPath`, `LinkReading`, `MediumReading`, `MeshCallFailed`, `MeshHost`, `MeshHostGone`, `MeshInspector`, `MeshLink`, `MeshLinkFailure`, `MeshLinkOptions`, `MeshTab`, `MeshWire`, `NoElection`, `NoInspector`, `NoRendezvous`, `NoSuchMeshHandle`, `NoWriteLedger`, `OpenHandleBody`, `RemoteDevice`, `RemoteInspect`, `RemoteOperations`, `Rendezvous`, `RendezvousAsk`, `RendezvousTell`, `RouteReading`, `ServeOptions`, `SqlBody`, `Standing`, `Topic`, `TopicBody`, `WirePort`, `broker`, `connectMesh`, `deviceReading`, `elect`, `failures`, `hostOn`, `hostWorker`, `joinMesh`, `leaveMesh`, `linkOver`, `openMeshLink`, `openWire`, `remoteDevice`, `remoteInspect`, `remoteLedger`, `rendezvousAvailable`, `rendezvousOver`, `serveMesh`

#### `@syncmesh/cloudflare-do` (13 exports)

`DurableRelayContext`, `DurableSqlStorage`, `DurableSqlValue`, `DurableWebSocket`, `RelayDurableHost`, `RelayDurableHostOptions`, `Restored`, `Resume`, `decodeResume`, `doSqliteDriver`, `durableRelaySocket`, `encodeResume`, `relayDurableHost`

#### `@syncmesh/lan-node` (3 exports)

`NodeLanNetwork`, `NodeLanOptions`, `nodeLan`

#### `@syncmesh/postgres` (6 exports)

`PgliteClient`, `PgliteTransaction`, `PostgresClient`, `PostgresQuerier`, `pgliteDriver`, `postgresDriver`

#### `@syncmesh/react-native` (2 exports)

`foreground`, `hostOf`

#### `@syncmesh/relay-node` (5 exports)

`HIGH_WATER_BYTES`, `attachRelay`, `nodeRoomStore`, `startRelay`, `upgradeRequest`

#### `@syncmesh/sqlite-bun` (3 exports)

`DefaultStoreOptions`, `bunSqliteDriver`, `defaultStore`

#### `@syncmesh/sqlite-expo` (7 exports)

`DefaultStoreOptions`, `ExpoDatabase`, `SqlTrace`, `defaultStore`, `expoSqliteDriver`, `expoSqliteDriverOver`, `traceStatements`

#### `@syncmesh/sqlite-node` (3 exports)

`DefaultStoreOptions`, `defaultStore`, `nodeSqliteDriver`

#### `@syncmesh/sqlite-wasm` (20 exports)

`NoSuchDatabase`, `OpfsDenied`, `OpfsPoolHeld`, `OpfsUnavailable`, `PoolFailure`, `RemoteSqlite`, `SqliteStatementFailed`, `SqliteWasmUnavailable`, `SqliteWorkerUnavailable`, `WasmSqliteDriver`, `WasmSqliteFailure`, `WasmSqliteOptions`, `WasmStorage`, `WhenPoolHeld`, `WirePort`, `connectSqlite`, `originHasOpfs`, `serveSqlite`, `threadHasSyncAccessHandles`, `wasmSqliteDriver`

#### `@syncmesh/ble` (47 exports)

`ATT_MAX_ATTRIBUTE_LENGTH`, `ATT_OVERHEAD`, `Base64`, `BleAdvertisement`, `BleConnected`, `BleOptions`, `BleRadio`, `BleSighting`, `BleSubscribers`, `BleValueChanged`, `BleVerdict`, `BleWriteRequested`, `DEFAULT_MAX_ASSEMBLIES`, `DEFAULT_MAX_MESSAGE_BYTES`, `DEFAULT_MTU`, `DEFAULT_TTL_MS`, `DiscoveryOptions`, `FragmentError`, `FrameTooLarge`, `GROUP_TAG_BYTES`, `HEADER_BYTES`, `HINT_CHARS`, `LimitTooSmall`, `LinkOptions`, `MINIMUM_PAYLOAD`, `NotBase64`, `ReassemblyOptions`, `RnBleManager`, `SendFailed`, `Sighting`, `advertisement`, `base64ToBytes`, `bleLink`, `bleRadioFrom`, `bleTransport`, `bytesToBase64`, `discovery`, `fragment`, `groupFrom`, `groupTag`, `hintFrom`, `peerHint`, `notifyLimit`, `reassembler`, `shouldDial`, `subscriberLimit`, `writeLimit`

#### `@syncmesh/cdc` (45 exports)

`ApplyDeps`, `BackfillDeps`, `CDC_TABLE`, `CaptureError`, `CaptureOptions`, `CaptureReport`, `CdcRules`, `ChangeMapping`, `ChangeMappings`, `ChangeMessage`, `ChangeSource`, `ChangeStream`, `EventRefused`, `HeldRows`, `InvalidWatermark`, `ManualChangeSource`, `ManualOptions`, `ManualTx`, `PlanDeps`, `PlannedEvent`, `RowUnplaceable`, `RowUnreadable`, `RunningCapture`, `SchemaDrift`, `SourceFailed`, `SourceRow`, `TableRead`, `TruncateRefused`, `Watermark`, `applyPlan`, `cdcAllow`, `compareWatermark`, `heldRows`, `manualChangeSource`, `meshCells`, `meshKey`, `parseWatermark`, `partitionOf`, `planTransaction`, `runBackfill`, `startCapture`, `storedWatermark`, `watermarkCells`, `watermarkKey`, `writeWatermark`

#### `@syncmesh/client` (103 exports)

`AccountWriteError`, `AccountsConfig`, `AccountsDeps`, `Auth`, `AuthStatus`, `Blobs`, `Booted`, `Checkpoint`, `DeliveredOptions`, `DeviceKeyUnavailable`, `DeviceRevoked`, `DraftSaveOptions`, `DraftStoreOptions`, `Drafts`, `ForcedMedium`, `Forcing`, `ForcingDeps`, `GrantsRestored`, `Handle`, `HandleCounts`, `HistoryOptions`, `Inspect`, `IssueRequest`, `Knock`, `LOCAL_ONLY`, `Mesh`, `MeshAccounts`, `MeshGrants`, `MeshHealth`, `MeshOpenError`, `MeshOptions`, `MeshSchema`, `MeshSchemaEntry`, `MeshShaping`, `MeshStatus`, `MeshSweep`, `MeshTelemetry`, `NoDefaultStore`, `NoGrantHeld`, `NoSuchCapability`, `NoSuchTransport`, `OnOptions`, `OperationsView`, `Peer`, `PeerEdge`, `PeerGraph`, `Peers`, `ReadCoverage`, `ReadCoverageDeps`, `ReadCoverageView`, `ReceivedOptions`, `RecoveryIssue`, `RecoveryView`, `Revision`, `RevisionView`, `RunningTransports`, `Session`, `SessionAsk`, `SessionProvider`, `SourceStatus`, `StaleOptions`, `StandingOf`, `Status`, `StoreSweep`, `SweepCandidate`, `SweepDeps`, `SweepOver`, `SweepReason`, `SweepRefusal`, `SweepReport`, `SyncState`, `Teardown`, `Topic`, `Topics`, `TransportAddFailed`, `TxReceipt`, `ValueOf`, `createAuth`, `createDrafts`, `createForcing`, `createHandleTally`, `createMesh`, `createMeshGrants`, `createPeers`, `createReadCoverage`, `createStatus`, `createSweep`, `deviceIdentity`, `deviceIncarnation`, `draftsDdl`, `keyRingFor`, `openAccounts`, `openMeshEngine`, `openOperations`, `openRecovery`, `operationRefs`, `rememberGrants`, `rowHistory`, `runTransports`, `standInFor`, `sweepFor`, `transportContextFor`, `wireOperations`

#### `@syncmesh/devtools` (98 exports)

`BUCKETS`, `BUCKET_MS`, `COLOR`, `CORNERS`, `ChannelOptions`, `Channels`, `ControlRefused`, `ControlsMesh`, `Corner`, `DEFAULT_PANEL_STATE`, `DEFAULT_STORAGE_KEY`, `DevtoolsAck`, `DevtoolsAuthor`, `DevtoolsChannel`, `DevtoolsControls`, `DevtoolsDispute`, `DevtoolsEndingTally`, `DevtoolsGrant`, `DevtoolsGrants`, `DevtoolsIdentity`, `DevtoolsLinkEvent`, `DevtoolsLinks`, `DevtoolsLogRows`, `DevtoolsMedium`, `DevtoolsOverview`, `DevtoolsParked`, `DevtoolsPeer`, `DevtoolsRoute`, `DevtoolsSchema`, `DevtoolsSource`, `DevtoolsSql`, `DevtoolsStorage`, `DevtoolsStore`, `DevtoolsSync`, `DevtoolsTab`, `DevtoolsTabProps`, `DevtoolsTable`, `DevtoolsWrite`, `DevtoolsWrites`, `Dock`, `DuplicateTabId`, `FONT`, `FORCEABLE`, `FrameBlame`, `FrameBucket`, `FrameReading`, `Frames`, `InspectRefused`, `InspectServed`, `LINK_HISTORY`, `LinkRing`, `MAX_SIZE_RATIO`, `MIN_SIZE`, `MediumWatch`, `MeshSourceOptions`, `Opened`, `PanelState`, `PanelStateFailure`, `QueryFailed`, `QueryRefused`, `RADIUS`, `RemoteControlsMesh`, `RemoteSourceMesh`, `SEVERITY_COLOR`, `SEVERITY_TINT`, `SNAPSHOTS`, `SPACE`, `STALLED_MS`, `Severity`, `Snapshot`, `SnapshotName`, `SqlRow`, `SqlValue`, `StoreDialect`, `StoreReader`, `TEXT`, `TabRegistry`, `WritesReader`, `Z_LAYER`, `clampSize`, `createChannels`, `createFrames`, `createInspectorHost`, `createLinkRing`, `createMeshControls`, `createMeshSource`, `createRemoteControls`, `createRemoteSource`, `createStoreReader`, `createTabRegistry`, `createWritesReader`, `droppedIn`, `inspectFailures`, `readPanelState`, `refusalFor`, `sizeFromPointer`, `watchMediums`, `writePanelState`

#### `@syncmesh/docs` (0 exports)



#### `@syncmesh/drizzle` (39 exports)

`CommitHub`, `Live`, `LiveChange`, `LiveListener`, `LiveQuery`, `LiveSnapshot`, `LiveSource`, `LiveWindow`, `MeshDb`, `MeshDrizzleOptions`, `MeshHandle`, `Patched`, `PostgresMeshDb`, `ProxyMethod`, `ProxyResult`, `ProxySink`, `ROW_SYNC_TABLE`, `ReadOnlyDb`, `ReadScope`, `Runnable`, `Span`, `SqliteMeshDb`, `SyncState`, `WriteNaming`, `columns`, `compareCells`, `createLive`, `identityOf`, `meshDrizzle`, `operationOf`, `patchWindow`, `readOnly`, `readPredicate`, `readScope`, `replaceEqualDeep`, `scopeReads`, `syncOf`, `tablesOf`, `windowOf`

#### `@syncmesh/engine` (187 exports)

`AccountLink`, `Ack`, `Ahead`, `AtomicStores`, `Author`, `Boot`, `CannotRevert`, `ChunkDeps`, `ClockAhead`, `CompactError`, `CompactOptions`, `Compaction`, `CompactionRefused`, `Correction`, `CorrectionRow`, `Coverage`, `CoverageTracker`, `Cursors`, `DEFAULT_RECENT`, `Dispute`, `Durations`, `EMPTY_COVERAGE`, `EVERYTHING`, `EmptyMutation`, `Engine`, `EngineError`, `EngineOptions`, `EventHeader`, `EventStore`, `FeedApi`, `FeedState`, `FeedTracker`, `FoldBatch`, `FoldDeps`, `FoldPath`, `FoldSource`, `GrantDeviceMismatch`, `GrantStale`, `Hub`, `Inspector`, `InspectorOptions`, `Installed`, `Interest`, `Link`, `LinkOffline`, `LinkOptions`, `LinkRefused`, `LinkRow`, `LinkRung`, `ListenerFailure`, `LocalOnly`, `MutateError`, `MutateOptions`, `NoGrant`, `OwnFloor`, `OwnPosition`, `Parked`, `PartitionNotGranted`, `PolicyDenied`, `PolicySource`, `Principal`, `ProbeEvent`, `QuarantineEvicted`, `QuarantineOptions`, `QuarantineReason`, `QuarantineStore`, `Quarantined`, `RESERVED_AUTHOR_CLASS`, `RESERVED_TABLE_NAMES`, `ReadOnlyPartition`, `ReceiveReport`, `RecentEvents`, `RepairApi`, `RepairRow`, `ReservedAuthorClass`, `RevertError`, `Revocation`, `RevocationRow`, `RowLookup`, `RowWrite`, `SchemaViolation`, `SeqScope`, `Snapshot`, `SnapshotOptions`, `SnapshotRow`, `StateCorrupt`, `StateLookup`, `StateStore`, `StoreFailure`, `StoredEvent`, `StrandedWrites`, `SuiteCase`, `SuiteFailure`, `SyncDoc`, `SyncMessage`, `SyncState`, `TableDigests`, `TelemetryEvent`, `TelemetryListener`, `TelemetryStats`, `Tx`, `UnknownChangeKind`, `UnknownHandling`, `UnknownTable`, `UnreadableEvent`, `Unsubscribe`, `ValidationError`, `Validator`, `ValidatorOptions`, `ValidatorSchema`, `WriteKeys`, `WrongPartition`, `adoptOwnPosition`, `allRows`, `can`, `check`, `checkColumns`, `chunkSince`, `correct`, `corrections`, `coversCursors`, `createEngine`, `createFeedPath`, `createFoldPath`, `createHub`, `createInspector`, `createLink`, `createMemoryEventStore`, `createMemoryStateStore`, `createOwnFloor`, `createQuarantine`, `createValidator`, `disputes`, `divergentRows`, `divergentTables`, `equal`, `foldable`, `generateSyncMessage`, `graceMillis`, `headerOf`, `heldAhead`, `initialSyncState`, `installSnapshot`, `interestFrom`, `interestKey`, `interestText`, `isStranded`, `isUnknown`, `linkDevice`, `linkKey`, `linkedAuthor`, `links`, `matchesInterest`, `mergeAhead`, `narrows`, `openEngine`, `ownPositionWarning`, `partitionsIn`, `policyContext`, `quarantineReason`, `receiveChunk`, `receiveSyncMessage`, `recentHeaders`, `refoldable`, `retryQuarantined`, `retryRefused`, `revocationKey`, `revocations`, `revokeDevice`, `revokedAt`, `rowDigest`, `rowDigests`, `rowsFor`, `rowsIn`, `sameAhead`, `setPolicy`, `snapshotOf`, `spreadable`, `strandedWrites`, `tableDigests`, `timed`, `trackCoverage`, `trackFeeds`, `unfoldableKind`, `unlinkDevice`, `withRetry`, `writeKeysOf`

#### `@syncmesh/kernel` (67 exports)

`AccountId`, `Brand`, `Cell`, `CellValue`, `Change`, `ColumnName`, `DEFAULT_MAX_DRIFT`, `EventId`, `FoldableChange`, `Hlc`, `HlcClock`, `HlcClockOptions`, `InvalidAccountId`, `InvalidEventId`, `InvalidPartitionKey`, `InvalidPeerId`, `InvalidSeqNum`, `JsonObject`, `JsonValue`, `KeyedRecord`, `Logical`, `MergeSpec`, `Ordering`, `PARTITION_KEY`, `PEER_ID_HEX`, `ParsedEventId`, `PartitionKey`, `PeerId`, `Procedure`, `ProtocolVersion`, `Row`, `RowKey`, `RowRecord`, `SeqNum`, `Stamp`, `State`, `Strategy`, `StrategyName`, `SyncEvent`, `TableName`, `TableState`, `applyChange`, `canonicalJson`, `compareHlc`, `compareStamp`, `compareValue`, `counterValue`, `createHlcClock`, `emptyState`, `eventId`, `getRecord`, `hlcOf`, `isJsonArray`, `isVisible`, `jsonObject`, `kindOf`, `mergeRecord`, `parseAccountId`, `parseEventId`, `parsePartitionKey`, `parsePeerId`, `parseSeqNum`, `readRow`, `readRows`, `readRowsIn`, `stampOf`, `strategies`

#### `@syncmesh/orpc` (92 exports)

`Api`, `ApiMesh`, `AuthorityCall`, `AuthorityContext`, `AuthorityDef`, `AuthorityHandlers`, `AuthorityLink`, `AuthorityQueued`, `AuthorityUnreachable`, `CallError`, `Caller`, `CallerContext`, `CanCall`, `Client`, `ClientOptions`, `ContractJson`, `ContractJsonOptions`, `ContractLeaf`, `Custody`, `DeclaredErrors`, `HandlerOptions`, `HandlerRun`, `HttpLinkOptions`, `IdempotencyStore`, `InlineCustody`, `InputChain`, `InputInvalid`, `LeafKind`, `MeshContext`, `MutationDef`, `MutationRun`, `NoBodyBound`, `NothingWritten`, `OutputChain`, `PostgresStorage`, `ProcDef`, `ProcedureBuilder`, `ProcedureDef`, `ProcedureHandler`, `QueryCall`, `QueryDef`, `QueryMethod`, `QueryRoute`, `QueryRun`, `QueuedLink`, `QueuedLinkOptions`, `QueuedRequest`, `REQUEST_ID_HEADER`, `ReadAnswer`, `RouteMeta`, `RoutedChain`, `Router`, `SchemaNotSynchronous`, `Server`, `ServerFetch`, `ServerOptions`, `Serving`, `SqliteStorage`, `Storage`, `StoredAnswer`, `Trust`, `Upgrading`, `Write`, `WriteLedger`, `WriteMethod`, `WriteResult`, `WriteRoute`, `contractJson`, `createClient`, `createHandler`, `createServer`, `createWrite`, `findProcedure`, `httpLink`, `isDef`, `jobs`, `kindMeta`, `leaves`, `memoryIdempotency`, `mutation`, `openApi`, `postgres`, `procedure`, `query`, `queuedLink`, `readLeafKind`, `readRoute`, `routeMeta`, `sqlite`, `toContract`, `watch`, `withMesh`

#### `@syncmesh/policy` (35 exports)

`AllowBlock`, `CompareOp`, `MalformedPolicy`, `NO_ROLES`, `Operation`, `PolicyContext`, `PolicyDoc`, `PolicyGrant`, `PolicyNode`, `RoleSet`, `ScalarKind`, `all`, `allow`, `any`, `claimAt`, `claimEquals`, `claimHas`, `claimIncludes`, `deny`, `evaluate`, `gt`, `gte`, `isIn`, `lt`, `lte`, `ne`, `not`, `owner`, `parsePolicyDoc`, `patchOnly`, `resolveAllow`, `role`, `roleAtLeast`, `rowIs`, `scalarKindOf`

#### `@syncmesh/react` (31 exports)

`Answered`, `CanCall`, `Diagnosable`, `LinksSource`, `LiveCall`, `LiveDiff`, `LiveResult`, `OperationRecord`, `OperationRef`, `PeersSource`, `PresenceTopic`, `ProviderProps`, `QueryOptions`, `QueryResult`, `Reading`, `RoutesSource`, `SessionSource`, `Source`, `StatusSource`, `SyncmeshReact`, `syncmeshReact`, `useCan`, `useLinkEvents`, `useLiveQuery`, `useOperation`, `usePeers`, `usePresence`, `useQuery`, `useRoutes`, `useSession`, `useStatus`

#### `@syncmesh/relay` (102 exports)

`Budget`, `BunSocket`, `BunWebSocketHandlers`, `CHALLENGE_BYTES`, `Client`, `ConnectionOptions`, `Conversation`, `DEFAULT_LIMITS`, `DEFAULT_MAX_BLOB_BYTES`, `DEFAULT_SWEEP`, `DURABLE_RETENTION`, `Fanout`, `FanoutLink`, `GrantCache`, `HANDSHAKE_VERSION`, `HeldRoom`, `LinkOffer`, `LinkRefused`, `LinkSession`, `NONCE_BYTES`, `OpenedRoom`, `PostgresFanoutOptions`, `PostgresListener`, `RELAY_PROTOCOL_VERSIONS`, `RateLimit`, `RelayConnection`, `RelayDial`, `RelayFrame`, `RelayHost`, `RelayHostOptions`, `RelayLimits`, `RelayPosture`, `RelayRetention`, `RelayRoom`, `RelayRoomOptions`, `RelaySocket`, `RelayTelemetry`, `RelayTransportOptions`, `RoomAccess`, `RoomState`, `RoomStore`, `RoomTable`, `RoomTableOptions`, `RoomTuning`, `RunningRelay`, `SecureLink`, `SecureLinkOptions`, `SendOutcome`, `Sender`, `SocketData`, `SocketSession`, `StartRelayOptions`, `TrafficClass`, `ackFrame`, `asksUpgrade`, `belowFloor`, `blobFrame`, `blobGetFrame`, `blobMissingFrame`, `blobPutFrame`, `bunRoomStore`, `bunWebSocket`, `cappedBlobStore`, `challengeFrame`, `createBudget`, `createConnection`, `createGate`, `createGrantCache`, `createRelayHost`, `createRoomAccess`, `createRoomTable`, `createSender`, `decodeRelayFrame`, `describeRoom`, `durableRoomStore`, `errorFrame`, `helloFrame`, `hostTuning`, `isHello`, `joinCore`, `joinFrame`, `kaFrame`, `memoryFanout`, `newChallenge`, `openRelayRoom`, `pageFrame`, `postgresFanout`, `postureGate`, `proveJoin`, `relayEpoch`, `relayIdentity`, `relayTransport`, `relayedFrame`, `requestRoom`, `secureLink`, `selectVersion`, `speaksHandshake`, `startRelay`, `trimLog`, `upgradeRoom`, `verifyJoinProof`, `webSocketDial`

#### `@syncmesh/result` (24 exports)

`AnyTaggedError`, `Defined`, `Err`, `ForeignTagged`, `InferErr`, `InferOk`, `Ok`, `Panic`, `Result`, `RevivableTagged`, `TaggedCatalog`, `TaggedError`, `TaggedErrorClass`, `TaggedErrorInstance`, `UnhandledException`, `createTaggedCatalog`, `isPanic`, `isTaggedError`, `matchError`, `matchErrorPartial`, `omitUndefined`, `panic`, `serializeTagged`, `unreachable`

#### `@syncmesh/schema` (91 exports)

`AllowFn`, `AnyColumn`, `AppValue`, `COLUMN_IDENTIFIER`, `CheckFailed`, `Column`, `ColumnCheckFailed`, `ColumnDef`, `ColumnError`, `ColumnKind`, `Columns`, `ColumnsFromDrizzle`, `ColumnsMap`, `Combinators`, `DrizzleColumnLike`, `DrizzleEntry`, `DrizzleTableInKind`, `DrizzleTableLike`, `DrizzleTableOptions`, `DrizzleTableReserved`, `DrizzleWarning`, `FromDrizzleOptions`, `InsertRow`, `InvalidName`, `InvalidTableDefinition`, `KindMismatch`, `Manifest`, `NullConstraintViolation`, `Output`, `Partition`, `PresenceBlock`, `PresenceEntry`, `PresenceMap`, `PresenceTopic`, `PrimaryKey`, `RESERVED`, `ReservedPartition`, `RoleSet`, `RolesOf`, `Row`, `RowError`, `Schema`, `SchemaEntry`, `StandardIssue`, `StandardResult`, `StandardSchemaV1`, `TABLE_IDENTIFIER`, `Table`, `TableEntry`, `TablesOf`, `UUID_CANONICAL`, `UnknownColumn`, `Value`, `WireRow`, `cdcTable`, `checkRow`, `checkValue`, `columnFromDef`, `combinators`, `correctionsTable`, `drizzleTable`, `flat`, `fromDrizzle`, `fromWirePatch`, `fromWireRow`, `fromWireValue`, `global`, `isPartition`, `ladder`, `linksTable`, `local`, `parseColumnName`, `parseTableName`, `partition`, `policyTable`, `reservedTable`, `reservedTableName`, `reservedTables`, `revocationsTable`, `rowKeyText`, `scalarText`, `sourceName`, `strategyOf`, `syncSchema`, `syncedTables`, `t`, `table`, `toWireRow`, `toWireValue`, `user`, `withNulls`

#### `@syncmesh/storage` (107 exports)

`ATTACHED_LOG`, `AsyncSqliteBinding`, `BlobCorrupt`, `BlobError`, `BlobHash`, `BlobNotFound`, `BlobStore`, `BlobTimeout`, `BoundSqlValue`, `BudgetReport`, `CaptureOptions`, `CompileOptions`, `Compiled`, `DetachRefused`, `GrantStore`, `LOG_TABLES`, `LocalStorageEventStoreOptions`, `LocalStorageLike`, `LogCorrupt`, `MalformedRecord`, `OpenStoresOptions`, `OpenedLocalLog`, `OperationOutcome`, `OperationRow`, `OperationStore`, `PostgresDriver`, `PrincipalStatement`, `Projection`, `ProjectionOptions`, `ROW_SYNC_NOUN`, `ReceiptRow`, `RlsOptions`, `RowSync`, `STATE_TABLES`, `ScopedStoreSet`, `ScopedStores`, `ScopedStoresOptions`, `SqlDialect`, `SqlDriver`, `SqlEventStoreOptions`, `SqlRow`, `SqlStateStoreOptions`, `SqlValue`, `SqliteBinding`, `SqliteDriver`, `SqliteStateStoreOptions`, `StorageBudget`, `StoreLock`, `StoreLocked`, `StoreScope`, `Stores`, `TxReceipt`, `VouchRow`, `Write`, `WriteError`, `WriteLabel`, `WriteOptions`, `WriterDeps`, `ackedTableName`, `acquireStoreLock`, `asyncSqliteDriver`, `attachLog`, `bindSqlite`, `captureChanges`, `captureDdl`, `columnScalarKind`, `compileRead`, `createWriter`, `decodeRecord`, `detachScope`, `encodeRecord`, `hashOf`, `inTransaction`, `installCapture`, `installRls`, `localStorageEventStore`, `lockPathFor`, `logTable`, `memoryBlobStore`, `memoryGrantStore`, `onConnection`, `openStores`, `operationOfSql`, `operationStore`, `principalSettings`, `rlsDdl`, `rowSyncDdlFor`, `rowSyncTable`, `rowSyncTableName`, `schemaNameFor`, `scopedStores`, `sqlBlobStore`, `sqlEventStore`, `sqlGrantStore`, `sqlStateStore`, `sqliteDriver`, `sqliteEventStore`, `sqliteStateStore`, `statePathFor`, `stateTable`, `storeFilesFor`, `storeNameFor`, `sweepBudget`, `syncOfSql`, `tableDdl`, `tablesProjection`, `verifyBlob`

#### `@syncmesh/tanstack-db` (3 exports)

`MeshQuery`, `SyncmeshCollectionOptions`, `syncmeshCollection`

#### `@syncmesh/temporal` (3 exports)

`Temporal`, `addToInstant`, `durationMs`

#### `@syncmesh/transport` (144 exports)

`Admission`, `AdmissionAsk`, `AdmissionHandler`, `AdmissionOptions`, `AdmissionStage`, `Backoff`, `BackoffOptions`, `Bridge`, `BridgeError`, `BridgeOptions`, `ByteStream`, `Custody`, `CustodyDeps`, `DEFAULT_KEEPALIVE_MS`, `DEFAULT_MAX_FRAME_BYTES`, `DEFAULT_MAX_PENDING`, `DEFAULT_TTL_MS`, `Destination`, `DiscoveryOptions`, `Divergence`, `DownloadBlobOptions`, `Frame`, `FrameClass`, `FrameHandlers`, `FrameLink`, `FrameTransportOptions`, `FramingOptions`, `GateOptions`, `HELLO`, `HELLO_BYTES`, `HandshakeFailed`, `Hello`, `JoinDeps`, `JoinExchange`, `KIND`, `LENGTH_BYTES`, `LinkEvent`, `LinkEventKind`, `LinkFact`, `Liveness`, `LivenessOptions`, `LoopbackControl`, `LoopbackPair`, `MalformedFrame`, `Neighbour`, `ORDINARY_LINK`, `Outbox`, `PeerSession`, `PeerSessions`, `PresenceEntry`, `PresenceStore`, `PresenceStoreOptions`, `PresenceTouch`, `Route`, `RouteAd`, `RouteAdWire`, `RouteCandidate`, `RouteExchange`, `RouteExchangeDeps`, `RouteMessage`, `RoutePolicy`, `RouteProfile`, `RouteTable`, `RouteTableOptions`, `SEALED`, `SEAL_OVERHEAD`, `SILENCE_FACTOR`, `SNAP`, `SendFailed`, `SessionKeys`, `SessionLink`, `SessionOptions`, `Sighting`, `SnapshotFrame`, `SnapshotInstalled`, `Transport`, `TransportBlobs`, `TransportCondition`, `TransportContext`, `TransportKind`, `TransportVisibility`, `Unsendable`, `Unsubscribe`, `UpgradeOptions`, `Upgraded`, `Upgrader`, `UpgraderDeps`, `VisibilityLost`, `VisibilityTimeout`, `VisibilityToken`, `admit`, `answerDigest`, `asPeer`, `bridgeFramedLink`, `controlFrames`, `createAdmissionGate`, `createBackoff`, `createCustody`, `createDiscovery`, `createDispatch`, `createFrameTransport`, `createHoldback`, `createJoinExchange`, `createLiveness`, `createOutbox`, `createPeerSessions`, `createPresenceStore`, `createRouteExchange`, `createRouteTable`, `createUpgrader`, `cursorPairs`, `cursorsFrame`, `custodyFor`, `decodeCursorPairs`, `decodeFrame`, `digestFrame`, `ephemeralSecret`, `eventFrame`, `framed`, `grantFrame`, `grantRequestFrame`, `linkTransport`, `loopbackPair`, `malformedFrame`, `oneSeatPerPeer`, `pickRoutes`, `presenceFrame`, `readHello`, `receiptFrame`, `reportingUpgrader`, `routesFrame`, `scoreNeighbour`, `scoreRoute`, `seal`, `sealNonce`, `secureLink`, `sessionKeys`, `shouldDial`, `snapAckFrame`, `snapChunkFrame`, `snapManifestFrame`, `snapRequestFrame`, `unseal`, `writeHello`

#### `@syncmesh/transports` (56 exports)

`Announcement`, `BleOptions`, `BleRadio`, `BoundFabric`, `BoundLan`, `CannotListen`, `DEFAULT_ANNOUNCE_EVERY_MS`, `DEFAULT_GROUP`, `DEFAULT_MAX_LINKS`, `FabricOptions`, `LAN_BANDWIDTH_BPS`, `LanAddress`, `LanNetwork`, `LanOptions`, `LanStream`, `LanUnavailable`, `LanUnsupported`, `MAX_ROOM_BYTES`, `NativeStreamFailed`, `P2P_BANDWIDTH_BPS`, `P2pFabric`, `P2pOptions`, `P2pPathFailed`, `P2pPeer`, `P2pProtocol`, `P2pUnsupported`, `Path`, `PathIo`, `RnLanAnnouncement`, `RnLanClosed`, `RnLanConnection`, `RnLanData`, `RnLanManager`, `RnLanOptions`, `RnLanSubscription`, `RnP2pClosed`, `RnP2pData`, `RnP2pFound`, `RnP2pLost`, `RnP2pManager`, `RnP2pPath`, `RnP2pSubscription`, `WebSocketOptions`, `announcement`, `announces`, `awdl`, `bleTransport`, `claimedBy`, `fabricFrom`, `lan`, `lanFrom`, `pathOver`, `readAnnouncement`, `serviceName`, `webSocket`, `wifiAware`

#### `@syncmesh/wire` (131 exports)

`AccountCore`, `BadCheckpointSignature`, `BadGrantSignature`, `BadLinkSignature`, `BadReceiptSignature`, `BadSignature`, `BrokenFeed`, `CONTENT_KEY_BYTES`, `CborKey`, `CborValue`, `CheckpointCertificate`, `CheckpointError`, `CheckpointMismatch`, `CheckpointRequest`, `CheckpointRow`, `ContentKey`, `CustodyReceipt`, `Entropy`, `EventCrypto`, `FIRST_EPOCH`, `FeedCertificate`, `FeedChunk`, `FeedHead`, `GENESIS`, `Grant`, `GrantError`, `GrantExpired`, `GrantOrigin`, `GrantRegistry`, `GrantRegistryOptions`, `GrantRequest`, `Identity`, `InvalidHex`, `InvalidSeed`, `KeyEpoch`, `KeyRing`, `LinkError`, `MalformedCbor`, `MalformedCheckpoint`, `MalformedEnvelope`, `MalformedEvent`, `MalformedGrant`, `MalformedJson`, `MalformedLink`, `MalformedPresence`, `MalformedReceipt`, `MalformedRecord`, `MalformedRow`, `MalformedSnapshot`, `NoSecureRandomness`, `Presence`, `ReceiptError`, `ReceiptRequest`, `SEED_LENGTH`, `SealFailed`, `SignedEvent`, `Signer`, `UnreadableJson`, `VerifiedEvent`, `VerifiedPresence`, `WireError`, `WireMedia`, `WrappedKey`, `advanceFeed`, `bytesEqual`, `bytesToHex`, `cellFromCbor`, `cellToCbor`, `certificateHolds`, `certifyFeed`, `checkpointHash`, `chunkFrom`, `compareKeys`, `createGrantRegistry`, `createIdentity`, `createKeyRing`, `decodeAndVerify`, `decodeAndVerifyPresence`, `decodeCbor`, `decodeEventCore`, `decodePresenceCore`, `decodeRecord`, `decodeSnapshotRows`, `deserialize`, `encodeAccountCore`, `encodeCbor`, `encodeCheckpoint`, `encodeEventCore`, `encodeGrant`, `encodePresenceCore`, `encodeReceipt`, `encodeRecord`, `encodeSnapshotRows`, `epochOf`, `feedCertificateCore`, `feedHeadOf`, `fromJson`, `hexToBytes`, `isBoolean`, `isNumber`, `isRelayable`, `isSafeNonNegative`, `isString`, `issueCheckpoint`, `issueGrant`, `issueReceipt`, `negotiate`, `newContentKey`, `openPayload`, `randomBytes`, `readGrantOrigin`, `relayEnvelope`, `rowFromCbor`, `rowToCbor`, `sealPayload`, `serialize`, `signEvent`, `signLink`, `signPresence`, `splitEnvelope`, `supplyEntropy`, `supplySigner`, `toJson`, `unwrapKey`, `verify`, `verifyCheckpoint`, `verifyChunk`, `verifyGrant`, `verifyLink`, `verifyReceipt`, `wrapKey`


#### ★ Additions and changes by package

| Package | ★ |
|---|---|
| `wire` | `Grant` v2 (`partition`, `issuer`, `mayIssue`, `chain`), `verifyGrantChain`; `Checkpoint` v1 (chain, delta cursors, `heads`, `refused`, per-table `state`, `relations` root, `up`, `self`); relation proofs beside the core; event-core keys 8–11; `refusal` / `evidence` / `verdict-req` codecs; signed authority-call request and response |
| `policy` | `cell` with `side`, `only` / `except`, `columns`, `is`, the `at` token, `deny(because?)`; role objects compiled to rules; relation and access definitions; the authority's own events skip rules; renamed: `AllowBlock` → `PermissionBlock`, `resolveAllow` → `resolvePermission`; `compileWrite` (RLS `WITH CHECK`); `policyPredicate` with bound parameters (§8.6) |
| `schema` | partition `claims` (Standard Schema); table `relations` (`one` / `many`, Drizzle-shaped) and `access`, `accounts`; `allow` → `permissions`, `AllowFn` → `PermissionFn`; `old.x` / `next.x` / `claims.x` column and claim values (`equals`, `oneOf`, `atMost`, `atLeast`, `lessThan`, `greaterThan`, `isNull`, `has`, `includes`); stable columns derived from `update`'s entries, `operations`, `replicate`, `retain`, `.default()`, `lease`, `partition().of()`; merge-safety checks; presence `columns` (was `of`) and `ttl: Temporal.Duration` (was `ttlMs`) |
| `kernel` | `counter`, `set`, `text` strategies; `increment(n)`; `RowKey` scoped by partition |
| `engine` | rungs `basis`, `lease`, `equivocation`, `MissingDependency`; base / above layers; checkpoint application (advance, recompute, settle, compact); the server replay; persisted parked and peer-refused events; the relation index with checkpoint versions, check / expand, the sparse Merkle tree and proof checks; per-device subsets and move-outs |
| `storage` | `base_rows`, `events_by_row`, persisted parked events, grants `(device, partition)`, blobs `(partition, hash)`; single-transaction writer; Postgres roles; optional RLS through `pgPolicy`, failing closed |
| `drizzle` | capture by transaction (no regex); no UNIQUE or FK on device projections; `deps` capture; `createReadPolicy`, `PolicyDialect`, `UnfilteredSql` (§8.6) |
| `transport` | salted partition intersection; frames 7–10; `cursors.from` bound to the link; per-partition outbox routing |
| `relay` | full ladder on ingest; verified grant cache `(device, partition)`; grant-filtered catch-up and fan-out; forward-to-authority for parked and refused events; per-peer and per-IP budgets; HMAC'd fleet frames |
| `client` | `$access.check` / `who`; `$operations.list` / `onOverruled`; `OperationRef.settled()`; `$grants.refresh`; `$blobs(instance)`; per-account pending writes; custody purge |
| `orpc` | procedure chains `.client` / `.server` / `.handler` with `id()` / `now`; `ServerOptions.caller` / `checkpointEvery`; `Server.$policy` / `$checkpoint`; removed: `.authority()`, `handlers`, `AuthorityHandlers`, `watchdogs`; leaf `.retry`; signed routed authority calls; idempotency key `(principal, request id, input hash)` recording failures |
| `react` | `useOverruled` |
| `auth` (new) | `betterAuth`, `jwtSession`, `createGrantExchange`, `mergeStatements` |
| `vite` (new) | `syncmesh()`: the build plugin that strips `.server` from device bundles and `.client` from the server, with import protection |
| `testing` (new) | `testMesh`, mock authority, `convergence`, `rejectionSuite` |

**Dropped from v1** after review: `Write.settled` (kept D27), `syncState()` (shipped `syncOf`, renamed `rowSync`
stays), `isReady` / `idle`, `$blobs.get` (`fetch` stays), `$presence.channel`, the
partition-level authority name, `unchanged()`, `t.set()`, `t.text$crdt()`, `routes`,
`$verdicts.refuse`, `verifyJwt` (use `jose`), `CanCall.final`, the public `dependsOn`, the
`_verdicts` table (now inside checkpoints), the custody-vouch clause for revocation, and peer-final
verdicts.

---

## Part VI — Why, and how sure

### 25. Decision ledger

| Decision | From (code) | Against (code) |
|---|---|---|
| authority judges every event; peers advise | J2 fates, Z server mutators | v1 peer-final; D/S silent |
| verdicts inside a signed, chained checkpoint | P checkpoint gate, J2 `FateUpdate`, Z results-as-data | L/P/T/X block; relay could withhold a separate table |
| base + above, recompute from the base | J2 settled vs. ahead, P `ps_oplog` vs. `ps_data`, TU base pages | L inversion; CR destroys losers |
| `basis` + `lease` in authority-up time | C `maxObservedTimestamp`, E handles | S/J1 author time; v1 vouch clause |
| one `procedure()` chain: prefix = contract, terminals = implementation, split at build time | `main`'s unified `procedure()` (3ccde96); TanStack Start compiler (`createServerFn`, `createMiddleware().client().server()`) | five scattered seats (handlers, judge, watchdogs, hooks, settle) |
| server replays the handler; server result wins | Z server mutators, R push endpoint | per-table `judge` + read-set OCC |
| rules read only deterministic inputs | CR merge-safety at table creation | v1 divergence by fold order |
| idempotent everything, failures recorded | Z error rows, TU cursor in the same transaction | C records successes only; I/T/FS/CD no ids |
| typed error classes decide retry | FS code table | CD/Q/TU message or SQL-class matching |
| refusal ≠ superseded | LB `ignored` | — |
| `onOverruled` persisted, exactly once | J2 `onMutationError`; FS shows the cost of in-memory promises | LB logs only; FS in-memory |
| per-partition grants, constrained delegation | J1 invite keys (fixed), S grants | S one grant per device; v1 unconstrained delegation |
| sender-side partition read enforcement | D permission hash, P buckets | S whole room; L/TB broadcast |
| Better Auth as a JWT/session source only | J2, BA `jwt()` | J1 key escrow |
| salted partition intersection before grants | — (fixes a contradiction) | v1 grants-first leak |
| every link authenticated | `main` `proveJoin`, BLE handshake | A/Y last-join-wins |
| custody purge on revocation | FS purge on denied read | — |
| per-account pending queue | FS | — |
| refused never enters digests or snapshots | TB counter-example | TB |
| leader per identity in the browser | L, `main` `serveMesh` | I per-tab, Q no failover |
| role objects as shorthand inside the full rule language | J2 `anyOf` / `allOf` over every policy kind; I CEL composing `auth`, `data`, `data.ref` | role-keyed only (lost "members but not admins" and one condition for every role) |
| claims declared on the partition, typed | J2 identity claims overwrite provider claims; T `$role` from JWT claims | untyped `JsonObject` |
| columns and claims as typed values (`old.creatorId.equals(account)`, `claims.plan.equals("pro")`) | Drizzle column objects; J2 `whereOld` / `whereNew` | column names as strings (`claim("department").eq("department")` read as nonsense) |
| the authority's own events skip `permissions` | I `admin?`; J2 `SYSTEM` | an `authority()` builder and a reserved role key |
| `permissions` (was `allow`) | T `permissions` | `allow` holding `deny(…)` |
| relations asked from the object, edges where they live, checked at the basis | J2 `Inherits` / `exists`; I `data.ref`; Zanzibar (outside the dossiers) | every relation flattened into claims |
| `relations` Drizzle-shaped on `drizzleTable` (`one` / `many` / `through`), `access` separate | Drizzle 1.0 `defineRelations`; SpiceDB relations vs permissions | stringly `column("projectId", "project")` / `rows(t, { object, subject })`; Drizzle's `defineRelations` (bundles the query builder, whole-schema type) |
| facts proven by the writer, not replicated to readers | grants (shipped); Certificate Transparency inclusion proofs (§30.3 #8) | member lists on every device |
| row subsets: server move-outs, senders check the receiver | Z / E move-outs; J2 Core ships only the authorized closure | whole-partition-only reads |
| server reads through the caller's view of each table | Drizzle subqueries and views; I filters inside its own SQL | Postgres RLS as the main read guard |

### 26. Our code: what `main` still needs

On `main` (`638eed6`):

- **Fixed:** clock drift (N3); relay join identity (P2 first half); tombstones keep content (N8).
- **Mitigated:** snapshot certificates exist (N1).
- **Still open:**
  - relay checks only signatures (P1);
  - whole-room catch-up (P2 second half);
  - unsigned grant cache (P3);
  - patch-first rules (P4); the issues app's `member.update` `owner("id")` is exploitable;
  - nothing stops an update changing ownership columns (P5);
  - no rules means allow (P6);
  - one grant per device (P7);
  - silent refusals (P8);
  - rows committed before the event (P9);
  - RLS open for writes and failing open (P11);
  - revocation judged by author time (N4);
  - PK cell not bound to the row key (N5);
  - unauthenticated acks (N7);
  - unvalidated presence (N9);
  - undetected equivocation (N10);
  - receiver-clock expiry (N11);
  - capture by regex.
- **Re-run the repro:** the `begin` race (P10) and duplicate ids (N6); that code changed on `main`.

### 27. The challenge: every finding and where it's fixed

**Security review (14 findings + 9 contradictions)**

| # | Finding | Fixed in |
|---|---|---|
| 1 | a delegate impersonates any account | §7.4 (a)–(f) |
| 2 | a revoked delegate backdates new grants | §7.4: revoking voids the whole chain |
| 3 | colluder receipt bypasses revocation | §13.6: vouch clause deleted; basis + lease |
| 4 | peer verdicts diverge | §8.3: rules read only deterministic inputs; the server judges all |
| 5 | relay withholds refusals | §13.1: refusals inside the signed checkpoint |
| 6 | equivocation as a weapon | §13.5: first covered wins; `prev` chain; `heads`; author revoked |
| 7 | author-chosen `deps` | §13.4: receivers derive from write sets; the authority lists cascades |
| 8 | relay as a read sink; sealed ladder | §3 relay grants; §11.5 per-partition routing; §12 sealed rungs 0–12 |
| 9 | grace by author clock | §8.5, §13.6: policy at basis; grace replaced by lease |
| 10 | blob hash reuse | §19: blobs keyed `(partition, hash)` |
| 11 | grant squatting, replay, demotion | §7.3: root supersedes, revocation row on re-issue, future-dated parked |
| 12 | routed authority calls unauthenticated | §9.4: signed request and response; idempotency key with input hash |
| 13 | cross-partition row squatting | §6: row identity `(partition, table, key)` |
| 14 | long-offline resurrection | §13.3 / §21 `Stale`, horizon = `retain` |
| C1–C9 | grants-first, seq gaps, author-only rows, two meanings of grace, refusing accepted events, offline expiry, checkpoint signer, single digest, unstated rules | §7.3, §15 (per-partition seq), §8.6, §8.5, §13.1, §13.6, §13.1 (authority key only), §13.1 (per-table digests), §7.4 / §17 |

**Correctness review (14 findings)**

| # | Finding | Fixed in |
|---|---|---|
| 1 | peer verdicts diverge | §4 |
| 2 | refusal after acceptance or compaction | §13.1, §13.2 step 5 |
| 3 | recompute has no base; counters | §13.2, §13.3 |
| 4 | cascade unsound ×3 | §12 rung 13, §13.2 step 3, §13.4 |
| 5 | non-final refusal strands events | §12: forward toward the authority, store bytes |
| 6 | outage: mass refusal, halt, blowup | §13.6 (frozen lease clock), §13.7 (stand-in, local base) |
| 7 | inverted clock bounds | §12 rung 6 |
| 8 | fleet, failover, restore | §13.7 |
| 9 | partition move, first arrival | §6 row identity |
| 10 | provisional leaks | §13.4 the server replays handler reads; §16 no device UNIQUE/FK |
| 11 | schema parking vs. verdicts | §6 evolution: covered events never re-evaluated |
| 12 | Loro text can't be retracted | §13.3 |
| 13 | performance | §13.1 delta + Merkle; §13.2 batched recompute |
| 14 | equivocation evidence dropped at the relay | §13.5 `evidence` frame |

**API review (15 violations, ★ verdicts, 13 type issues)**

| Item | Resolution |
|---|---|
| D27 reversed, `Write` reshaped | kept; `settled()` on `OperationRef` |
| `syncState` / new vocabulary | shipped helper renamed `rowSync` (naming skill) + shipped `SyncState` + `"refused"` |
| `isReady` / `idle` | removed again |
| `syncmeshReact` / `useCan` shape | shipped shapes |
| `$blobs.get`, `$presence.channel` | shipped verbs; `$blobs(instance)` justified by security #10 |
| storage, trust, error names | shipped |
| unified `procedure()` | leads §9 |
| HTTP router (`routes`) | grant exchange is a server-only procedure chain (`createGrantExchange`) |
| naming (`*Of`, two list calls) | one `$operations.list` descriptor |
| §4.1 contradictions | example rewritten |
| ★ drops | listed after §24 |
| types 1–13 | §23: mapped `syncSchema`, `RoleSet<R>`, `RoutedChain`, `errors` keeps `E`, `principal \| undefined`, typed `Judge` / `$correct` / `retry`, declared ops, `Temporal` `retain` |

**Missing engines.** Six read: cr-sqlite, TinyBase, PouchDB/CouchDB, Liveblocks, Firestore,
Turso/SQLSync. They contributed: per-event (not per-batch) validation, refused never digested,
`superseded` vs. refused, the typed retry table, the per-account queue, custody purge, cheap base
restore, merge-safety at construction.

### 28. Still open (honest list)

1. **The lease is a policy knob, not a proof.** A revoked device can still write for up to `lease`
   of authority-up time if its basis predates the revocation. Only a server in every path removes
   that, and that is not a mesh.
2. **Sealed partitions can't be judged by relays** (rungs 13–16 need plaintext). Only devices and
   the authority judge them.
3. **Handlers must be deterministic** (`id()` and `now` from the context) or the server's replay
   reports `corrected` for every write. A lint rule catches `crypto.randomUUID()` and `Temporal.Now`
   inside `.handler`; it can't catch every source of non-determinism (iteration order of an
   unordered query, for example).
4. **Loro text refusal** rebuilds from the base and cascades dependent deltas. That is correct but
   can discard a co-author's later typing; for most apps a `.server` correction will be the kinder tool.
5. **Checkpoint cadence vs. battery.** 5 s while there are writes is a guess; it needs the chaos
   harness and real devices.
6. **Nothing here is proven by running code yet.** The next step is §29 step 0 (bench in CI + load harness), then step 1 plus the §22
   counterexample tests, before anything else is built on top.
7. **Input leak and handler versioning.** The procedure input on the event (§15 key 11) replicates
   to every peer, and the replay judges old clients' writes with the authority's current code.
   Fixes: §30.3 #7 (commitments; input only toward the authority) and #9 (procedure version).
8. **Side effects in `.server`.** An email or a charge can run and then roll back, or run twice on
   retry. It needs `after(() => …)` through a transactional outbox, keyed for idempotency.
9. **Issuer and authority key rotation.** Only sealed content keys rotate today. It needs a signed
   handover that offline peers can verify.
10. **Erasure (GDPR).** Blocked while data sits inside signatures; §30.3 #7 unblocks it
    (redactable bodies), plus per-user keys for content that peers already hold.
11. **API gaps.**
    - Middleware: `.use(mw)` with client and server halves, like TanStack's `createMiddleware`.
    - Server dependencies: `createServer({ context })`, typed into `.server`.
    - Live updates for server-only queries: streaming or invalidation.
    - `.client` semantics.
    - Per-user rate limits.
12. **Flows not written end to end.** Second-device onboarding over QR while offline; a data
    migration that renames or splits a column.
13. **A member holding several roles in a flat role set.** Better Auth allows `"admin,member"`; a
    grant carries one role. A ladder takes the most senior (`RoleSet.senior`). A flat set needs a
    grant that can carry several roles, which `Grant` (§7.3) doesn't have yet.
14. **Relations and proofs are designed, not measured.** The proof wire format is a sketch; the cost
    of keeping relation history for `lease` and of per-device subsets on the server (the visible set
    per device, recomputed as edges change) needs the load harness from §29 step 0.

### 29. Build order

0. **Measure first.** Fix the three failing scale-bench paths (`applyChange`, `encodeCbor`,
   `mergeCells`) and wire the bench into CI. Add an **authority load harness** for ingest events/s,
   fan-out latency and join time, held to the §30.1 targets. Every later step must keep it passing.
1. **Rules core.** `permissions` (renamed from `allow`), `old.x` / `next.x` / `claims.x` values, `only` / `except` / `columns` with derived stable columns (decided), role objects, declared claims, `at`, the authority skipping rules, PK binding, default deny, `because`,
   the deterministic-rule construction checks, the read policy for server reads (§8.6). Fixes P4–P6 and
   P11; the issues app's rules are migrated.
2. **One write transaction, serialized per partition.** Capture by transaction; sign, append and
   project inside it; per-partition serialization instead of the per-driver queue; group commit on
   ingest; only changed cursors persisted. Fixes P9 and the regex; §30.3 #2 and #4.
3. **Relay.** Ladder on ingest, verified grant cache, grant-filtered catch-up (keyset-paged in SQL),
   forward-to-authority, `NOTIFY` as a wake-up only. Fixes P1–P3; §30.3 #5.
4. **Grants v2 and `@syncmesh/auth`.** Per partition, delegation constraints, Better Auth
   exchange, pushed membership grants.
5. **The event core v2 and the checkpoint chain, designed together.**
   - **Core:** commitments `H(changes)` and `H(input)`, a procedure version, `prev`, `basis`.
   - **Checkpoints:** incremental LtHash digests, the relation root, one Merkle root per tick, the base layer,
     recompute, compaction, equivocation, the native signer on the server, and feed-chain joins.

   Retrofitting any of this later is a wire break. Fixes P8, N4, N10, N11; §30.3 #3, #6, #7, #8, #9.
6. **Subsets, relations and proofs.** Per-device subsets with move-outs and sender checks (§8.6,
   §30.3 #1), windowed history; `relations` / `access` on `drizzleTable`, the relation index with checkpoint versions, `is(...)` and `$access`
   (§8.7); the sparse Merkle tree and proofs (§8.8).
7. **Operations surface.** `list`, `onOverruled`, `settled()`, `retry`, per-account queue.
8. **Procedure chains + `@syncmesh/vite`.** `.client` / `.server` (and `.guard`, decision D1) /
   `.handler`, deterministic `id()` / `now`, the replay (skipped when no reads were captured),
   `.unique()`; migrate the issues app off `.authority()` + `handlers`.
9. **Merge kinds.** `counter`, `set`, `text`.
10. **`@syncmesh/testing`**, built alongside steps 0–6, with every §27 counterexample as a test
    first.

### 30. Scale: targets, measured ceilings, fixes

**The model holds at scale; today's code and three design choices don't.** Every citation below
was checked against `main` (`638eed6`). The targets are a **proposal**; the repo states none.

#### 30.1 Targets (proposed)

| Dimension | Target |
|---|---|
| accepted writes per authority Postgres primary | 5–10k/s sustained |
| connected devices per relay node | 50k |
| write on a device → visible on a peer, same region | p99 < 250 ms |
| partition size | 1M rows / 1 GB |
| distinct authors per partition | 10k |
| a new phone joining a 1M-row partition | < 60 s, from a certified snapshot |

#### 30.2 Measured ceilings on `main`

| Ceiling | Evidence |
|---|---|
| join ≈ 761 events/s, cut off past 20 min, 1.87 GB log per device | `research/rfcs/0019-join-and-backfill.md:23-26` |
| ~7 ms per Ed25519 verify on Hermes. The native hook exists (`wire/src/identity.ts:57`) but only React Native installs it (`adapters/react-native/src/crypto.ts:111`); the server doesn't | `wire/src/signing.ts` |
| `applyChange` is quadratic in state (it copies the table and state per change); `encodeCbor` takes 3,125 µs at 256 KiB; `mergeCells` grows with columns. **Three of four scale paths fail, and the bench isn't in CI** | `bench/README.md:30-39` |

#### 30.3 Problems and fixes, worst first

| # | Problem (on `main`) | Fix |
|---|---|---|
| 1 | **A partition is held whole, with no subsets inside it.** Big tenants can't fit on phones, and "a nurse sees only her ward" is impossible. An event has a single partition (`kernel/src/event.ts:27`, enforced by `WrongPartition`), so finer partitions lose cross-partition writes | **per-device subsets inside a partition** (§8.6): the server keeps each device's visible set (PowerSync-style parameters) and sends move-outs; between peers, a sender sends a row only if the receiver may read it; every holder still gets every core, bodies only for readable rows (needs #7). Devices hold a **window** of history (the last N days); older data is paged from the server or relays. This is the biggest gap against Zero, Electric and PowerSync |
| 2 | **Every commit upserts every author's cursor** (`storage/src/state-store.ts` `commit` loops `coverage.synced` and `coverage.local`). 10k authors means 10k upserts per write. Cursors are one entry per author on every frame (`engine/src/sync.ts:12`) | persist only changed cursors. Toward an authority or relay, the cursor is "checkpoint `n` + what's above it" (O(1), like Zero's cookie or Electric's offset). The per-author vector stays only between mesh peers |
| 3 | **Digests rescan all state.** `tableDigests` rehashes every row (`engine/src/digest.ts:58-66`) on every cursor exchange (`transport/src/bridge.ts:254`), and peers send cursors after every remote fold (`bridge.ts:306`). `checkpointHash` sha256s the sorted whole state (`wire/src/checkpoint.ts:80-85`). The digest is 8-byte truncated hashes summed mod 2⁶⁴, which is forgeable with Wagner's k-sum attack once it certifies anything | **LtHash** (Meta's homomorphic set hash, used for WhatsApp app-state sync): add or subtract row hashes in the write's own transaction, so each digest costs O(changed rows). Per-table LtHash = `checkpoint.state`. LtHash can't produce inclusion proofs, so the relation index alone uses a sparse Merkle tree (`checkpoint.relations`, §8.8): O(log n) hashes per edge change |
| 4 | **The authority writes one transaction at a time, twice per write.** One promise queue per driver (`storage/src/sql.ts:27-48`). Rows commit before the event (`storage/src/writer.ts:196→225`, P9). Each row costs: a capture trigger insert, a log select and delete, a partition stamp, the event, the operation, the state, cursors × authors, row-sync, and the app row again. No batched ingest, although `appendBatch` is 2.7× faster | **serialize per partition** (the advisory-lock writer from §13.7), not per driver. READ COMMITTED inside a partition; SERIALIZABLE (or a real unique index) **only for checks that cross partitions**, such as a global `.unique()`. **Group commit**: one transaction per ingest batch per partition. **Skip the replay** when capture recorded no reads: it reduces to an effects-equality check |
| 5 | **Fleet fan-out uses Postgres `NOTIFY`**: an 8000-byte payload cap with a bare-wake fallback (`relay/src/postgres-fanout.ts:37-42`), a global lock at commit, best effort. Catch-up loads everything above the cursor into memory (`relay/src/catchup.ts:105`) | `NOTIFY` as a wake-up only; instances read the events table by partition offset (Electric). Keyset-paged catch-up in SQL. A NATS / Redis Streams fan-out adapter for 10+ nodes |
| 6 | **The join path verifies every event's signature in JavaScript** | install the native signer **on the server by default**; make feed chains the default join path (the `prev` chain from §7.1 means one signature per run, hashes for the rest); a joining device installs a certified snapshot and never replays the log |
| 7 | **Data sits inside the signature** (`wire/src/envelope.ts` `signEvent` signs the whole core). GDPR erasure is impossible, the input from §15 key 11 would replicate to every peer, and every event doubles in size | **commitments**: the core carries `H(changes)` and `H(input)`; bodies travel alongside it. Bodies the base already holds can be dropped or redacted and the chain still verifies. **The input body goes only toward the authority** (closes the input leak) |
| 8 | **One signed checkpoint per partition per tick.** 100k active partitions at 5 s is 20k signatures/s, each over an O(state) hash today | sign **one root per tick** over a Merkle tree of all partitions' heads (as Certificate Transparency does); each partition gets an inclusion proof |
| 9 | **Replay has no version handling.** A week-offline phone's write is judged by today's handler: `corrected`, or `UnknownProcedure` if the procedure was removed | a **procedure version** (build hash) in the core; the authority keeps old handler versions for a deprecation window, or accepts old-version events by their effects without replaying. The doc states plainly that replay uses the authority's current code |
| 10 | **Smaller items** | live queries re-run joins, aggregates and windows in full (fine to about 10k rows per table; past that, incremental view maintenance via `@syncmesh/tanstack-db`). Kernel fixes: `applyChange`, `encodeCbor`, `mergeCells`. Partitions as shard keys, with a stated cross-partition pattern (same-shard multi-event transaction, or a saga). Schema evolution beyond additive (lenses, or an authority migration + re-base at a new epoch). Scheduled jobs reuse the advisory-lock lease so one instance runs each. OpenTelemetry metrics: checkpoint lag, park depth, replay latency, refusal rate |

#### 30.4 The simple path ★

Most teams' clients talk only to their own server. They get a profile where basis, lease, custody
and sealing never appear in the API, and devices synced through the authority don't pay mesh costs.
On that profile:
- the cursor is the checkpoint offset (30.3 #2);
- the authority's own events are verified once per checkpoint, not one by one;
- peer-to-peer transports are simply absent.

The mesh is opt-in, and turning it on adds its concepts, not a different API.

### 31. Open decisions (yours)

| # | Decision | Options | Notes |
|---|---|---|---|
| D1 | **`.server` meaning two things** | (a) as now: before `.handler` it's a guard, as the last step it's the body. (b) a separate `.guard(fn)` for the pre-check; `.server(fn)` only ever means the body | (b) makes each line readable without looking ahead; nothing else changes |
| D2 | **Two ways to correct a row** | a `.server`-only procedure with `because("…")` (current, §9.9) vs. also a `server.$correct(table, key, patch)` shortcut | the file currently has only the procedure form; confirm |
| D3 | **Curated entry points** | ~40 names across `syncmesh`, `syncmesh/server`, `syncmesh/react`; the other ~1,500 exports go under `/internal` or adapter packages | today: 1,542 exports (engine 187, transport 144, wire 131, relay 102, …) |
| D4 | **Scope from a `${kind}Id` field** | as now, plus a construction error when a procedure writes a partitioned table and has no scope field; or an explicit scope declaration on the prefix | renaming the field silently changes the scope today |
| D5 | **`principal` optional in every handler** | make it non-optional when the procedure requires a session | — |
