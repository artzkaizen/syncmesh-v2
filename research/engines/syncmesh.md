# syncmesh — engine dossier (from source)

| | |
|---|---|
| Engine | syncmesh (v2) |
| Repo | https://github.com/artzkaizen/syncmesh-v2 (`origin`) |
| Commit | `b85a13c318f03b78361f28a835be355a62bb2f00` on branch `api-surface-d26`, **plus an uncommitted working tree** (many modified/renamed files, `examples/` → `apps/`). Everything below describes the working tree as it stood when this was written. |
| Clone root | `/Users/jeffersonchukwuka/Developer/playground/syncmesh/syncmesh-v2` (every `path:line` below is relative to it) |
| Version | every package is `0.0.0` (`packages/*/package.json`, `adapters/*/package.json`); nothing is published |
| Evidence rule | Code only. No `research/` (except the template), no `plan/`, no README/RFC/D-number text used as evidence. Comments in the code are quoted only where the code agrees with them; where a comment and the code disagree, the code wins and the disagreement is called out. Two behaviours were checked by running throwaway tests (deleted afterwards, working tree untouched): **R1** concurrent `engine.mutate` without `atomic`, **R2** two `db.transaction` calls on one handle in the same tick. |

Packages read: `packages/{kernel,wire,policy,schema,engine,storage,drizzle,transport,ble,relay,client,orpc,react,cdc,result,temporal}`, `adapters/{postgres,sqlite-bun,sqlite-node,cloudflare-do}`, `apps/{chat,hosting,rounds-web}` (as usage), `testing/{chaos,conformance,bench}`.

---

## 1. Topology and roles

**Shape.** Every participant runs the same `Engine` (`packages/engine/src/engine.ts:196`): an append-only log of signed events per author, folded into a CRDT-ish state (`packages/kernel/src/apply.ts:27`). There is no server-side engine with special code paths. Topology is a **mesh with optional relays**: devices sync peer-to-peer over framed links (BLE, loopback) through `bridgeFramedLink` (`packages/transport/src/bridge.ts:145`), and through a **relay room** over WebSocket (`packages/relay/src/room.ts:122`, client half `packages/relay/src/session.ts:45`).

**Processes that exist in code:**

| Process | Code | Role |
|---|---|---|
| Device mesh | `createMesh` `packages/client/src/mesh.ts:246`, `createApp` `packages/orpc/src/app.ts:68` | Engine + SQLite + Drizzle handles + transports. |
| Authority | same `createMesh`, given `issuerKey` (`mesh.ts:115-116`), usually Postgres + `rls: true` (`apps/chat/src/server/server.ts:75-95`) | Holds the issuer key (mints grants); is the configured `authority` peer that alone may write `global`, `visibility:"authority"` and reserved `_policy/_corrections/_revocations/_cdc` rows (`packages/engine/src/validate.ts:149-175`, `:249-260`). It is otherwise "a peer like any phone": its writes are validated by the same ladder (`apps/chat/src/server/server.ts:216-219`). |
| Relay room | `openRelayRoom` `packages/relay/src/room.ts:122`; hosts `startRelay` (Bun) `packages/relay/src/serve.ts:102`, `relayDurableHost` (Cloudflare DO) `adapters/cloudflare-do/src/host.ts:114`; fleet fan-out `memoryFanout`/`redisFanout` | **Store-and-forward of signed bytes.** Verifies the event signature, dedups by id, appends to its own log, fans out, pages catch-up (`packages/relay/src/ingest.ts:33-55`). Holds no keys, runs no schema, grant or policy check (see §7). |
| CDC bridge | `startCapture` `packages/cdc/src/capture.ts:66` | Runs on the authority's engine; turns an external DB's transactions into signed events. |
| HTTP procedure server | `createHandler` `packages/orpc/src/http.ts:63` | One `POST {path,input}` that runs the same procedures against a server-side mesh, for clients with no local DB (browser). |

**Who is authoritative.** Nobody in the classic sense. Convergence is by deterministic per-cell merge (§8); **validity** is decided independently by every receiver running the same validator ("ladder") against its own state (`validate.ts:100-137`). The configured `authority` peer is authoritative only for the tables the ladder reserves to it. The relay is explicitly *not* authoritative and *not* a filter. An "authority rejection" does not exist as a protocol message: the authority can only overwrite with `correct()` (`packages/engine/src/authority.ts:134-156`).

**Tenancy.** A partition instance is `kind:id` (`packages/kernel/src/partition.ts:13`). `scopedStores` (`packages/storage/src/open-stores.ts:125`) gives one database per top-level instance; a relay room is one log per URL path (`serve.ts:186-187`).

## 2. Data model and schema

**Declaration.** One manifest per app, a module constant, built with `defineSchema` + column builders `t.*` (`packages/schema/src/manifest.ts:161`, `packages/schema/src/column.ts:121-140`). As written in the apps:

```ts
export const notesSchema = () =>
  defineSchema({
    partitions: { org: {} },
    roles: { org: ["owner", "member"] },
    tables: {
      notes: {
        columns: { id: t.text().primaryKey(), body: t.text(), author: t.text() },
        partition: "org",
        allow: ({ role }) => ({ $default: role("member") }),
      },
    },
  });
```
(`apps/hosting/src/notes.ts:28-39`). Presence topics are declared beside tables: `presence: { typing: { partition: "room", of: { at: t.integer() }, ttlMs: 5_000 } }` (`apps/chat/src/domain/schema.ts:117-120`).

**Types.** `text | integer | float | boolean | timestamp | json | blob | uuid` (`column.ts:7-15`). Runtime acceptance (`packages/schema/src/check.ts:27-36`): integer = safe integer, float/timestamp = finite number, uuid = canonical lowercase 8-4-4-4-12 regex (never normalised), json = anything but bytes, blob = `Uint8Array`. `timestamp` is epoch-ms on the wire and `Temporal.Instant` to the app (`packages/schema/src/convert.ts:11-23`). `json(schema)` and `.check(schema)` accept any **synchronous** Standard Schema validator; an async one is a `CheckFailed` (`check.ts:69-75`). Modifiers: `.nullable()`, `.primaryKey()`, `.unique()`, `.check()` (`column.ts:77-82`). `unique` is stored in the def but **never enforced anywhere** (only `fromDrizzle` warns, `packages/schema/src/from-drizzle.ts:157`). Merge option `t.integer({ merge: "max" })` — `max/min` only on numeric columns (`packages/schema/src/table.ts:75-80`).

**Partition kinds.** A tree (`partitions: { workspace: { room: {} } }`), plus three reserved kinds `global` (authority-written), `user` (`user:<account>`), `local` (never leaves the device) (`manifest.ts:31-34`, `:158`). A table in a declared kind must have `allow` (`manifest.ts:246-247`); `global/user/local` tables cannot have one (`TableEntry` union, `manifest.ts:53-72`). Roles are per-kind ladders, senior first, inherited from the parent kind (`manifest.ts:277-289`).

**Reserved tables** installed into every schema (`packages/schema/src/reserved.ts:37-117`): `_policy` (rules as JSON + `grace`), `_corrections`, `_revocations`, `_links` (account→device claims), `_cdc` (watermarks).

**Ids.** The app generates the primary key; exactly one PK column, text/uuid/integer, non-null (`table.ts:61-66`, `:95-96`). The row key on the wire is a separate `RowKey` string carried in each change (`packages/kernel/src/change.ts:9-17`). The Drizzle capture derives it from `CAST(NEW.<pk> AS TEXT)` (`packages/storage/src/dialect-sqlite.ts:64-73`). **Nothing ever checks that an insert's PK cell equals the change's `RowKey`, or that an update leaves the PK cell alone** — `checkColumns`/`checkRow` only type-check present cells (`packages/engine/src/columns.ts:41-65`, `table.ts:163-193`); `rowKeyText` is used only by CDC (`packages/cdc/src/mapping.ts:52`). See §7 finding N5. Event ids are `${peerId}-${seq}` / `${peerId}-L${seq}` (`packages/kernel/src/event.ts:53-56`).

**Relationships.** None at the sync layer: no foreign keys, no relation descriptors. Joins are plain Drizzle SQL over the local tables (`apps/chat/src/domain/api.ts:47-63`).

**Schema evolution.** There is no migration system and no schema version on the wire. What the code does:
- **Unknown map keys in an event core** are ignored on decode (`packages/wire/src/event-codec.ts:75-80`), but the **original core bytes are kept** with the event so relaying stays byte-identical (`packages/wire/src/envelope.ts:111-114`, `packages/engine/src/store.ts:30`).
- **Unknown change kinds** decode to `{kind:"unknown", tag, data}` (`event-codec.ts:135-141`) and are parked `unknown-kind` (`packages/engine/src/admit.ts:34-46`).
- **Unknown tables** are refused `UnknownTable` and parked `unknown-table` (`validate.ts:116-118`, `packages/engine/src/quarantine.ts:49-53`). `engine.retryQuarantined()` re-offers them after an app upgrade (`quarantine.ts:224-233`).
- **Unknown columns** are dropped from the *check* but stored in the fold as received (`columns.ts:34-35`), so an older build keeps and relays the cell and reads ignore it.
- **N on N+1 (new column):** works at the fold level. **But** the SQL table side has no `ALTER`: app tables are created with `CREATE TABLE IF NOT EXISTS` only (`dialect-sqlite.ts:51`, `packages/storage/src/dialect-postgres.ts:57`), and the projection UPSERT names every schema column (`packages/storage/src/projection.ts:43-56`). A device upgraded to a schema with an added column over an existing database would fail every projection write; inside `atomic` that aborts the fold (`packages/engine/src/fold.ts:95-102`). **UNVERIFIED at runtime** (inferred from the DDL and projection code); the app is expected to migrate its own tables.
- A required (non-nullable) column added in N+1 makes N's inserts (which lack it) fail `checkRow` on N+1 receivers (`table.ts:174-190`) → parked `refused` forever. No default-value mechanism exists.

## 3. Identity and auth

**Device identity.** An Ed25519 keypair from a 32-byte seed; the public key hex *is* the `PeerId` (`packages/wire/src/identity.ts:23-32`, `packages/kernel/src/peer-id.ts:18`). Every event core is signed by its author (`envelope.ts:74-79`). How the seed is stored is the app's problem (`apps/chat/src/keystore.ts`, `apps/chat/src/server/keys.ts:26-47`).

**Grants (the capability).** A grant is an issuer-signed CBOR core `{v, account, device, role?, partitions[], issuedAt, expiresAt, claims}` (`packages/wire/src/grant.ts:14-24`, `:72-84`). Each mesh trusts **exactly one issuer key** (`createGrantRegistry({ issuer: issuer ?? identity.peerId, now })`, `packages/client/src/mesh.ts:263`). `verifyGrant` checks the signature against that issuer and expiry against the caller's clock (`grant.ts:87-112`). Grants travel as `grant` frames first in every session (`bridge.ts:291-293`, relay `join` sends `allWires()` right after `join`, `packages/relay/src/transport.ts:112-116`) and are kept in a per-device registry (`packages/wire/src/grant-registry.ts:41-89`) persisted in `_syncmesh_grants` (`packages/storage/src/grant-store.ts:44-79`, restored in `client/src/grants.ts:101-135`).

- **Who verifies, where, when:** every receiving engine, on every event, inside `checkAuthor` (`packages/engine/src/author.ts:33-65`) — not at connection time. **The relay never verifies grants** (`packages/relay/src/grant-cache.ts:32-41`).
- **One grant per device**: the registry is `Map<PeerId, {grant, wire}>`, newest `issuedAt` wins (`grant-registry.ts:42`, `:50-57`); the SQL store is keyed by device (`grant-store.ts:76`); the relay cache likewise (`grant-cache.ts:26-40`). A device has one account, one role and one partition list at a time; joining a room means re-issuing a wider grant (`apps/chat/src/server/server.ts:104-137`).
- **Refresh.** No automatic refresh. The issuer-side mesh exposes `grants.expiring(within)` and `grants.renew(device, validFor)` (`client/src/grants.ts:211-249`); renewal refuses revoked devices (`:230-239`). A device asks with `mesh.requestGrant(invite?)`, which sends a `grant-request` frame on every link (`client/src/transports.ts:169-173`); the issuer's `onGrantRequest` callback decides (`apps/chat/src/server/server.ts:93`). Expired grants read as absent to `grantFor` at the receiver's clock (`grant-registry.ts:62-68`).
- **Ungranted mode.** No `issuer` configured ⇒ `grantFor: null` (`packages/client/src/boot.ts:96`) ⇒ grant, revocation, grace and **policy** rungs are skipped (`author.ts:39-40`, `validate.ts:270`).
- **Accounts/links (D21 in comments).** `_links` rows carry an account-key-signed `{account, device, op, partition, at}` core (`packages/wire/src/account.ts:22-34`, `:72-100`); read only in ungranted mode with `accounts: true` (`author.ts:39-40`, `packages/engine/src/accounts.ts:303-311`).
- **Session-level auth.** BLE: each side signs an ephemeral X25519 key with its Ed25519 identity; XChaCha20-Poly1305 per direction (`packages/ble/src/handshake.ts:84-141`). This authenticates the *key*, not membership — no grant is required to complete a BLE link. Relay: the `join` frame's `peerId` is **self-asserted with no proof** (`packages/relay/src/connection.ts:75-126`); the only gate is an optional HTTP-upgrade hook `posture.verifyJoin(request, room)` defaulting to allow (`packages/relay/src/posture.ts:49-57`).
- **Better Auth / Clerk / JWT.** No integration in code. The HTTP path takes a `Caller`/`Principal` the app resolves however it likes; the chat demo trusts request headers:
  ```ts
  const principalOf = (request: Request) => {
    const account = request.headers.get("x-account");
    if (account === null) throw new Error("no x-account header: who is calling?");
    return { account, role: request.headers.get("x-role") ?? "member", claims: {} };
  };
  ```
  (`apps/chat/src/server/server.ts:237-241`) — any caller can claim `x-role: owner`. `rounds-web` passes a fixed `api` with no `as` at all, so every browser call acts as the station device (`apps/rounds-web/src/server/mesh.ts:66`). `withMesh(mesh)` is an oRPC base that maps a `Caller` context to `mesh.on(caller.partition, { as })` (`packages/orpc/src/index.ts:72-93`); the caller still has to be authenticated by the app.

## 4. Permissions

**Language.** A closed JSON AST (`packages/policy/src/ast.ts:4-30`): `allow, deny, role, owner(column), claimHas(claim,column), claimEquals, claimIncludes(claim,value), rowIs({..}), compare(column, ne|lt|lte|gt|gte, value), isIn, patchOnly(columns), any, all, not`. Rules per operation in an `AllowBlock { $default, read?, write?, insert?, update?, delete?, [custom]? }`, resolved `block[op] ?? (write for writes) ?? $default` (`ast.ts:51-53`). Declared typed per table via combinators (`packages/schema/src/bind.ts:23-69`); `can(module, action)` is `claimIncludes("permissions.<module>", action)` (`bind.ts:58`). Example: `allow: ({ role, owner, any }) => ({ $default: role("moderator"), read: role("member"), insert: any(owner("account"), role("moderator")) })` (`apps/chat/src/domain/schema.ts:166-170`).

**Deploy by sync.** The authority can publish a per-instance `_policy` row (`setPolicy`, `authority.ts:83-108`); every validator prefers the synced doc over the bundled manifest (`validate.ts:129`, `packages/engine/src/rules.ts:57-73`). An unparsable doc silently falls back to the bundle (`rules.ts:69-70`).

**Evaluation model.** Per change, per row, pure (`packages/policy/src/evaluate.ts:69-72`). Context = `{ grant: {account, role?, claims}, roles: ladder, row?, patch? }` (`evaluate.ts:6-20`). **`cell(ctx, column)` reads the patch first, then the stored row** (`evaluate.ts:75-80`): on an update, a predicate is satisfied by what the write *sets*, not by what the row *is* (§7 P4). `role` uses ladder index, unknown role = false (`evaluate.ts:86-95`). Scalars compare strictly; bytes/arrays/objects never match (`evaluate.ts:149-150`).

**Enforcement points.**
1. **Writes, on every peer**, at `admit` for received events and at the probe before a local write is numbered (`admit.ts:150-157`, `packages/engine/src/writes.ts:100-101`).
2. **Writes, server-side "act as"**, in `createWriter.actorDenies` via `can()` before COMMIT (`packages/storage/src/writer.ts:93-110`) — this check is *local to the server*; the event it produces is authored by the server device and judged at other peers against the **server's** grant, not the caller's.
3. **Reads**: only on a server/handle with a principal: compiled to SQL in `mesh.read(table)` subqueries (`packages/storage/src/read-filter.ts:63-154`, `packages/drizzle/src/read.ts:43-58`) and, on Postgres with `rls: true`, as RLS `SELECT` policies (`packages/storage/src/rls.ts:198-226`). On SQLite a plain `mesh.db.select().from(table)` is **not** filtered (RLS is Postgres-only, `client/src/boot.ts:108-116`).
4. **Not enforced at the sync layer at all**: there is no read policy on what a peer or relay *sends*. `engine.eventsSince` filters only by the requester's own `Interest` (`packages/engine/src/interest.ts:198-206`); the relay's catch-up likewise (`packages/relay/src/catchup.ts:93-96`); a framed-link peer answers `snap-req` with its whole state (`packages/transport/src/join.ts:74-94`). Comments claiming the interest is applied "after the read policy" (`packages/relay/src/transport.ts:35-37`, `interest.ts:12-14`) do not match any code.

**Read/write asymmetry.** Writes are judged on every peer; reads are judged only where a server acts for a caller. A device that holds a partition holds all of it.

**Default.** Mixed, and not deny:
- Table with **no rules** (bundled `allow` absent and no `_policy` doc) ⇒ **writes allowed** (`if (author === undefined || rules === undefined) return Result.ok(undefined)`, `validate.ts:270`). This covers every `user` table and any table whose kind check passed.
- **No issuer** ⇒ policy never runs (`author` is `undefined`).
- `can()` disagrees: with no rules it answers `true` only for `read` or `user`/`local` kinds (`packages/engine/src/can.ts:45-46`), so a UI can show "denied" for a write the validator admits.
- Reserved, `global` and `visibility:"authority"` tables default to **deny** except for the authority (`validate.ts:149-175`, `:249-260`).

**Context variables.** Grant `account`, `role`, `claims` (dotted paths, `evaluate.ts:98-109`); the kind's role ladder; the stored row; the patch. No clock, no device id, no partition variable inside a rule. Grace (`_policy.grace`) and revocation are separate rungs (`author.ts:55-65`).

**Building blocks.** `any/all/not` composition; `cdcAllow({read, writer})` (`packages/cdc/src/rules.ts:40-44`); `PolicyDoc` parse/serialise (`packages/policy/src/doc.ts:21-30`). No named/reusable rule references.

## 5. Reads and lookups

**API.** Drizzle, over the device's own SQL tables (SQLite on devices, Postgres on an authority), through a proxy driver (`packages/drizzle/src/index.ts:57-75`). Procedures are declared with `query`:

```ts
export const timeline = {
  read: query.handler(({ mesh }) => {
    const m = mesh.read(message);
    const r = mesh.read(redaction);
    return mesh.db.select({ id: m.id, sender: m.sender, body: m.body, redactedBy: r.by })
      .from(m).leftJoin(r, eq(r.redacts, m.id)).orderBy(asc(m.sentAt));
  }),
};
```
(`apps/chat/src/domain/api.ts:46-63`, abridged). A `query` handler returns the **un-run** Drizzle query (`packages/orpc/src/api.ts:53-57`); `api.timeline.read(input)` returns an inert `QueryCall` with `run()`, `live()`, `settled()` (`api.ts:36-51`, `:283-290`). Lookup by id / unique key / joins / ordering / pagination are whatever SQL Drizzle emits; nothing is syncmesh-specific. `mesh.read(table)` is a subquery aliased to the table with the caller's compiled `read` rule and the instance pin `"_partition" = ?` (`read.ts:43-58`, `packages/drizzle/src/sqlite.ts:28-31`).

Engine-level reads (no SQL): `engine.state()`, `engine.rowsIn(table, partition)` (`engine.ts:308-309`), kernel `readRow/readRows/readRowsIn` (`packages/kernel/src/state.ts:24-49`), `mesh.history(table, key)` scans the whole log (`client/src/mesh.ts:308-325`).

**Live queries.** `createLive(engine)` (`packages/drizzle/src/live.ts:80-189`): walks the query's SQL chunk tree for table names (`live.ts:35-45`); subscribes to `engine.onFoldBatch`; on any batch whose `writeTables` intersects, re-runs the **whole query** (`live.ts:144-150`). Granularity: table. Runs are coalesced (one in flight, one queued, `live.ts:118-142`). Diffing: `replaceEqualDeep(previous, fresh)` keeps references of unchanged rows and the whole array if nothing changed (`packages/drizzle/src/equal.ts:24-56`); listeners fire only on change. Identical queries share one subscription by a chunk-tree identity key, refcounted (`live.ts:59-72`, `:164-187`). First delivery: `ready` resolves after the first run; `snapshot()` is `{status:"pending", data:[]}` until then (`live.ts:87`, `:136-142`). A failed re-run keeps the last good rows and sets `status:"error"` (`live.ts:93-99`). React: `useLiveQuery(call)` over `useSyncExternalStore` (`packages/react/src/use-live-query.ts:57-119`); `isSettled` comes from `mesh.settled()`, which waits for every transport's `caughtUp()` nearest-first (`client/src/transports.ts:162-168`).

**Partial replication.** Three mechanisms, all request-side narrowing, none of them authorization:
- **Store per scope** — one database per top-level instance (`open-stores.ts:125-163`).
- **Interest** `{ partitions?, tables?, where?: PolicyNode }` applied at the *sender* (`interest.ts:15-22`, `:118-133`, `:198-206`); deletes and unknown changes always match; updates match if the patch matches or touches a predicate column (`interest.ts:101-107`). The relay takes the interest per socket in `join` and applies it to catch-up and live fan-out (`connection.ts:72-74`, `catchup.ts:93-96`). Coverage handed back for a filtered catch-up carries the interest text as `scope` so a later widening re-pages from zero (`catchup.ts:25-33`, `packages/relay/src/transport.ts:106-110`, `interest.ts:160-192`).
- **Snapshots** with an interest (`packages/engine/src/snapshot.ts:51-66`).

Otherwise a device holds a full replica of every partition it syncs.

## 6. Writes

**API (app surface).** `mutation` procedures; the handler runs Drizzle statements inside one transaction which becomes **one event**:

```ts
send: mutation
  .input(z.object({ sender: z.string().min(1), body: z.string().min(1), replyTo: z.string().nullish() }))
  .handler(async ({ input, mesh }) => {
    const id = crypto.randomUUID();
    await mesh.db.insert(message).values({ ...input, id, replyTo: input.replyTo ?? null, sentAt: Date.now(), edits: null });
    return { id };
  }),
```
(`apps/chat/src/domain/api.ts:65-79`). Calling `api.timeline.send(input)` returns `Promise<Result<{ eventId, data }, Error>>` (`packages/orpc/src/api.ts:22-27`, `:292-311`).

**Mechanics.** `meshApi.write` → `open.db.transaction(...)` (`api.ts:301-305`) → Drizzle proxy `begin` opens a capture via `createWriter` (`packages/drizzle/src/proxy.ts:72-99`) → `captureChanges` arms SQL triggers that log before/after images into `_syncmesh_changes`, runs the app's statements, folds the log into one net change per row, runs the validator (`check`) and COMMITs (`packages/storage/src/capture.ts:165-211`) → **then**, outside that transaction, `engine.mutate(label, tx => replay(changes))` (`writer.ts:149-155`). A bare write statement outside `db.transaction` is its own capture/event (`proxy.ts:152-165`).

Lower level: `engine.mutate(procedure, (tx) => { tx.insert(table, key, row); tx.update(...); tx.delete(...) }, { partition?, local? })` → `Promise<Result<SyncEvent, MutateError>>` (`engine.ts:76-80`, `packages/engine/src/tx.ts:3-18`).

**Optimistic application.** There is no pending layer. `mutate` validates a probe, ticks the HLC, reads `lastSeq`, appends the (unsigned) event, folds it into state and persists rows — atomically when `atomic` is configured — then notifies listeners and emits `onOutbound` (`writes.ts:92-134`). The local write is simply *true* locally; signing happens per link when the event leaves (`packages/transport/src/bridge.ts:124-132`, `packages/relay/src/session.ts:206-209`).

**Transactions/batching.** One event = many changes, one HLC stamp, one partition (`buildEvent`, `packages/engine/src/build-event.ts:12-33`). Two writes to the same row in one capture collapse to the net effect (`capture.ts:107-136`). Mixing `local` and synced tables in one transaction is refused (`writer.ts:111-124` + `LocalOnly`). Per-statement capture means `db.insert(a); db.insert(b)` without a transaction is two events.

**Ids.** Row keys are app-generated (the PK). Event sequence numbers are per-author contiguous, two namespaces (`synced`, `local`) (`writes.ts:104-115`).

**Return value.** `Result<WriteResult<T>>` with `eventId` (mutation), `Result<SyncEvent>` (engine). Write status afterwards is per row via `api.$sync.at(table, key)` → `"local" | "delivered" | "remote"` (`packages/client/src/sync-state.ts:14-21`, `:114-123`) and `mesh.delivered({event})` (resolves when any peer's acked cursor covers it — delivery, not acceptance, `packages/client/src/delivered.ts:55-81`). There is no `"rejected"` state (`sync-state.ts:9-12`).

**Undo.** `mesh.revert(eventId)` writes a compensating event for one of the last `undoDepth` writes (`packages/engine/src/undo.ts:75-97`).

## 7. Backend ingest, rejection and rollback

This section is the core. "Backend" here means *every* receiver (device, authority), plus the relay, because there is no privileged ingest path.

### 7.1 How a write is received (all ingest paths)

| Path | Transport / frame | Entry point |
|---|---|---|
| A. Peer ↔ peer framed link (BLE, loopback, any `linkTransport`) | CBOR `[3, [core, sig]]` (`event` frame, `packages/transport/src/frame.ts:73`) | `bridge.receiveEvent` `bridge.ts:165-182` |
| B. Device → relay | Relay socket, session frame `event` inside the relay protocol (`packages/relay/src/frames.ts:52-54`) | `ingestEvent` → `absorbEvent` `packages/relay/src/ingest.ts:33-85` |
| C. Relay → device | `page` (catch-up, ≤2000 events) / `relayed` (live) / session `event` | `wireSession.fold` `packages/relay/src/session.ts:74-94`, `:177-204` |
| D. Local write | in-process | `engine.mutate` `writes.ts:92`; SQL path `createWriter` `writer.ts:125` |
| E. HTTP | `POST {path, input}` JSON | `createHandler` `packages/orpc/src/http.ts:63-104` → D |
| F. State, not events | `snap-manifest`/`snap-chunk` frames; `repairRows`; `adoptCoverage` from a relay page's `scoped` | `join.ts:96-131`, `packages/engine/src/digest.ts:153-164`, `session.ts:105-119` |
| G. Feed chunk | engine API only (`receiveChunk`), **not wired into any transport** (only `testing/bench/src/join.ts` calls it) | `packages/engine/src/feed.ts:128-156` |
| H. CDC | external change stream | `startCapture` → `applyPlan` → `engine.mutate` per partition (`packages/cdc/src/apply.ts:43-78`) |
| I. In-process link | direct call | `createLink` `packages/engine/src/link.ts:36-109` (no signatures at all) |

### 7.2 Exact validation order

**Relay (path B) — the whole of it:**
```ts
const verified = decodeAndVerify(wire);           // CBOR [core,sig], decode core, Ed25519 over core bytes
if (verified.isErr()) return Result.err(verified.error);
const held = await room.store.has(id);            // dedup by "<peer>-<seq>"
if (held.value) return Result.ok({ id, receivers: 0 });
const stored = await room.store.append(entry);    // append
room.appended(entry);
const relayed = relayedFrame(wire, room.offset());
return Result.ok({ id, relayed, receivers: room.toInterested(relayed, entry.event, entry.event.peerId) });
```
(`ingest.ts:37-54`). No grant, no schema, no partition, no policy, no HLC bound, no sequence-continuity check. A bad signature or store failure is a non-fatal `error` frame (`ingest.ts:70-73`). Frame size (8 MiB) and token-bucket rate (event: burst 4096, 1/ms) are checked first (`connection.ts:153-171`, `packages/relay/src/limits.ts:37-43`). The ack is sent for duplicates too (`ingest.ts:83`); the client ignores `ack` frames entirely (`session.ts:177-204` has no `ack` branch).

**Device receive (paths A, C):**
1. Transport: `decodeAndVerify` — signature over the received core bytes, signer = `event.peerId` (`packages/wire/src/envelope.ts:81-92`). Failure → `errors.emit`, dropped (`bridge.ts:166-170`); relay client drops silently (`session.ts:80`).
2. Holdback (gap rule): buffer per author until contiguous with what the engine *holds* (`coverage` + `holding()`); own events and already-held seqs dropped; >512 buffered ⇒ buffer cleared and resync/rejoin (`packages/transport/src/holdback.ts:17-39`, `bridge.ts:171-175`).
3. `engine.receiveBatch` = `withRetry(receiveBatch)` (`engine.ts:300`) → `admit` per entry (`admit.ts:127-148`):
   1. skip own events and in-batch duplicates (`:135`);
   2. skip if `store.has(event.id)` (`:137`);
   3. `unfoldable` — unknown change kind ⇒ `UnknownChangeKind` (`:34-46`, `:138`);
   4. `validate.validate(event, overlay)` (`:150-157`) — the **ladder** (`validate.ts:105-134`):
      ```ts
      const verdict = checkAuthor(event, before, options);        // grant → device → revoked → grace
      for (const change of event.changes) {
        if (RESERVED_TABLE_NAMES.has(table)) { checkReserved(...); continue; } // author class + columns
        const entry = entries.get(table);  if (!entry) return UnknownTable;
        checkPartition(table, entry, event, author, authority);   // kind/shape/confinement
        const held = before.partition(change.table, change.key);
        if (held !== undefined && held !== event.partition) return WrongPartition;
        checkColumns(entry.table, change);                        // schema
        const rules = syncedRules(entry.table.name, event.partition, before.row) ?? entry.allow;
        checkPolicy(entry, rules, change, author, before.row, schema);
      }
      ```
      `checkAuthor` (`author.ts:33-65`): `grantFor === null` ⇒ ungranted (only `_links` if `accounts`); else `NoGrant` → `GrantDeviceMismatch` → `GrantRevoked` (against grant `issuedAt` **and the event's own HLC**, `author.ts:122-141`) → authority exempt from grace (`:62`) → `GrantStale` (against the event's own HLC, `:82-101`). `checkPartition` (`validate.ts:141-188`): `visibility:"authority"`/`global` ⇒ author must equal `authority`; `local` ⇒ `event.local`; `user` ⇒ `user:<grant.account>`; declared kind ⇒ prefix match; then `checkConfined` ⇒ the grant's `partitions` must list it (`:197-213`). `checkPolicy` (`:262-290`) evaluates `resolveAllow(rules, change.kind)` over `{row: before(table,key), patch}`.
      The `before` lookup is an **overlay** that layers earlier admitted events of the same batch over device state, so an update can be judged against an insert arriving in the same page (`admit.ts:65-112`).
   5. failure ⇒ `park` into the quarantine with the verdict (`admit.ts:139-143`, `:164-185`); success ⇒ `overlay.took(event)`.
4. `clock.receive(event.hlc)` for each admitted event (`writes.ts:139`) — **no drift bound** (see N3).
5. `atomically`: `appendBatch(fresh)`, `fold`, `persist` (rows + coverage + projection into the app's SQL tables) (`writes.ts:140-151`); `notify` after.
6. If anything folded and something is parked, re-offer only `refused`-bucket parked events once (`quarantine.ts:210-222`, `:269-296`).

**Local write (path D):** probe validation of `{peerId, changes, partition, local}` with no HLC (reads as "now") → same ladder (`writes.ts:100-101`), then append/fold. SQL path: the ladder runs **twice** — once inside the capture transaction before COMMIT against `engine.state()` (`writer.ts:128-138`), once again in `engine.mutate` after COMMIT (`writes.ts:100`); plus `actorDenies` via `can()` when the handle acts as a principal (`writer.ts:93-110`).

**HTTP (path E):** `createHandler` resolves `api(request)` (throw ⇒ 401), parses JSON (⇒ 400), finds the procedure (⇒ 404), runs it; thrown error ⇒ 500; `Result.err` ⇒ 422 `{error: message}`; ok ⇒ 200 `{data}` (`http.ts:66-103`). Input schemas are Standard Schema, synchronous only (`api.ts:128-145`).

**State paths (F):** `installSnapshot` merges every row with `mergeRecord` and adopts the sender's coverage — **no ladder, no signature** (`snapshot.ts:86-115`); `repairRows` the same without coverage (`digest.ts:153-164`); `adoptCoverage` raises cursors from a relay page (`session.ts:105-119`).

### 7.3 Can it reject? What triggers a rejection?

Yes, at every engine, as a `ValidationError` (`packages/engine/src/errors.ts:114-127`): `NoGrant`, `GrantDeviceMismatch`, `GrantRevoked`, `GrantStale`, `LinkRefused` (6 rungs, `accounts.ts:259-287`), `UnknownTable`, `UnknownChangeKind`, `PartitionNotGranted`, `WrongPartition`, `LocalOnly`, `ReadOnlyPartition`, `SchemaViolation` (wrapping `UnknownColumn`/`ColumnCheckFailed` → `NullConstraintViolation`/`KindMismatch`/`CheckFailed`), `PolicyDenied`. Locally also `EmptyMutation` and `StoreFailure` (`errors.ts:28`). The relay rejects only `bad-event` (signature/decode), `store`, `rate`, `frame-too-large`, `malformed`, `join-first`, `version`, `retention`, `blob-corrupt` (`connection.ts`, `ingest.ts:71`, `catchup.ts:81-90`).

### 7.4 What the author sees

- **Local refusal** (probe fails on the author's own device): `Result.err(ValidationError)` from `mutate`; through Drizzle it is a thrown error whose `cause` chain carries the tagged error (`proxy.ts:107-108`, `taggedCause` `packages/drizzle/src/index.ts:81-93`); through `meshApi` a `Result.err(Error)` (`api.ts:301-307`); through `withMesh` `PolicyDenied` becomes oRPC `FORBIDDEN` (`orpc/src/index.ts:87-91`); through `createHandler` HTTP 422 or 500.
- **Remote refusal** (another peer quarantines the event): **nothing.** There is no refusal frame in either protocol (`packages/transport/src/frame-parts.ts:20-28`, relay `frames.ts:22-34`). The receiver parks the event and emits `onQuarantine` *locally* (`admit.ts:173-174`). The author's `$sync` stays `"local"` unless some other peer acked it; `delivered()` for that event — and, because cursors are contiguous, for **every later event by that author** — never resolves via that peer (`delivered.ts:68-72`, `packages/engine/src/coverage.ts:80-86`). The code comment admits this (`sync-state.ts:9-12`, `packages/react/src/use-sync-of.ts:23-25`).

### 7.5 Rollback / rebase of optimistic state

None. The author's state keeps the write (it was folded at `mutate`). Peers that refuse never fold it. The two diverge permanently. The only remedies in code are (a) the authority writing a `correct()` overwrite-with-reason event that every peer folds by LWW (`authority.ts:134-156`), shown via `mesh.corrections` (`packages/client/src/internal.ts:88-93`), and (b) the author calling `revert` (`undo.ts:75-97`). Neither is automatic. A digest exchange can *detect* the divergence (`bridge.ts:271-284`), but `onDivergence` is not wired by `createMesh`/`createFrameTransport` (no caller passes it; `packages/transport/src/transport.ts:205-236`), and `repairRows` would merge the refused value *in* without validation.

### 7.6 The queue after a rejection

- **Receiver's cursor** for that author pins at `seq-1` (coverage only advances on fold, `coverage.ts:80-86`; parked events are tracked separately, `quarantine.ts:171-188`).
- **Delivery continues**: holdback walks past parked seqs via `engine.holding()` (`holdback.ts:17-22`, `engine.ts:314`), so later events still fold.
- **Re-offer forever (P2P):** the cursors frame carries `engine.ahead()` — folded-past-gap only, **not** parked (`packages/transport/src/outbound.ts:97-103`, `engine.ts:313`) — so the author re-sends the refused event on every exchange; the receiver re-parks it (suppressing the duplicate `onQuarantine`, `admit.ts:168-174`).
- **Re-page forever (relay):** catch-up sends `allSince(theirs)` with no `ahead` at all (`catchup.ts:86`), so every join re-pages the refused event **and every later event by that author** (the "join/catch-up storm" the chat app logs about, `apps/chat/src/mesh.ts:105-113`).
- **Quarantine store**: in-memory only, 128 per reason, oldest evicted with `QuarantineEvicted` on `onError` (`quarantine.ts:127`, `:134-164`). Lost on restart; re-filled by the re-offers above.
- **Retry**: automatic for the `refused` bucket after any batch that folds something (`withRetry`, `quarantine.ts:269-296`); manual for all with `engine.retryQuarantined()` (`quarantine.ts:224-233`).
- **Author's queue**: there is no outbox separate from the log (`store.ts:32`); nothing blocks; the author keeps writing.

### 7.7 Idempotency and dedup

Event id = `${author}-${seq}` derived from the signed core (`event-codec.ts:112`). Every store's `append` is idempotent by id (`store.ts:34-37`, `:76-82`); `admit` skips `store.has(id)` (`admit.ts:137`); the relay skips `has(id)` and still acks (`ingest.ts:43-45`, `:83`). Consequences:
- **Equivocation is undetected**: an author that signs two different events with the same seq gets first-arrival-wins per peer, permanently divergent (no content comparison anywhere on the id path).
- **R1 (verified by running):** two concurrent `engine.mutate` calls on an engine **without `atomic`** both read the same `lastSeq` (`writes.ts:110`), build two different events with the same id, the second `append` is a no-op, both are folded locally and both are emitted on `onOutbound`. Observed: `ids a-1 a-1 outbound [a-1, a-1] stored 1`. `atomic` is set only when the mesh opened its own SQL stores (`client/src/boot.ts:150-154`); a mesh given `store:` (memory or explicit) has none.
- Mutation ids per procedure call do not exist; HTTP retries of a mutation create new events.

### 7.8 Writes made directly to the backend database

- Through a mesh handle on the same connection: captured by triggers and turned into events (`capture.ts`, `dialect-postgres.ts:61-84`).
- **Raw SQL on the connection outside a handle**: triggers are armed only inside `captureChanges` (`capture.ts:188`, the `_syncmesh_guard` row), so the write is *not* logged, becomes no event, and is overwritten by the next fold that touches the row via the projection UPSERT (`projection.ts:59-73`). The chat server proves the tables are ordinary Postgres with a raw read route (`apps/chat/src/server/server.ts:343-347`).
- **Another system's database**: `@syncmesh/cdc` (`startCapture`) — authority-only, one event per partition per source transaction, watermark in `_cdc` written after the events (`apply.ts:43-78`), backfill from a `TableRead`; truncates refused unless `truncateLimit` (`capture.ts:28`); `cdcAllow` makes the projection authority-writable only (`rules.ts:40-44`).
- **RLS is open for writes**: `CREATE POLICY "_syncmesh_insert" … WITH CHECK (TRUE)`, update and delete `USING (TRUE)` (`rls.ts:219-224`). Any role that can reach the tables can write them; only the mesh's own capture path judges writes.

### 7.9 Findings (prior audit re-verified, plus new)

All eleven prior findings hold. "Verified" means traced in code; R1/R2 were also run.

| # | Finding | Evidence | Impact |
|---|---|---|---|
| P1 | **Relay checks only the signature**; no grant, partition, schema, policy, HLC or seq check. | `relay/src/ingest.ts:33-55` | Any keypair can fill any room's log; every joiner downloads it and parks it (P8). Disk bounded only by retention (off by default, `relay/src/room.ts:64-68`) and rate limits. |
| P2 | **Join has no auth; catch-up gives the joiner the whole room.** `peerId` in `join` is self-asserted; access is only the optional HTTP `verifyJoin` (default allow) and `announce` (default true: any path opens a room). Catch-up = `store.allSince(theirs)` filtered only by the joiner's own interest. | `relay/src/connection.ts:75-126`, `relay/src/posture.ts:49-57`, `relay/src/serve.ts:185-197`, `relay/src/catchup.ts:86-100` | Anyone who can reach the relay reads every event of every room it can name. Joining as another `peerId` **closes that device's socket** ("superseded by a newer join", `connection.ts:107-109`) and broadcasts a forged `cursorsFrame(peer, theirs)` in its name (`:118`). |
| P3 | **Grant cache keeps forged grants.** `admit` uses `readGrantOrigin` (no signature check) and keys by the *unauthenticated* `device` field; a newer `issuedAt` replaces the entry; the bytes are forwarded live and on every joiner's first page. | `relay/src/grant-cache.ts:32-41`, `wire/src/grant.ts:137-156`, `relay/src/connection.ts:137-142`, `catchup.ts:56` | Worse than "keeps forged grants": a forged core naming a **victim's** device with a far-future `issuedAt` evicts the victim's real grant from the room. Receivers reject the forgery (`BadGrantSignature`), so later joiners never learn the victim's grant and park its whole history `NoGrant`. The doc comment at `grant.ts:128-136` ("buys a liar nothing but the eviction of its own cache entry") is wrong. |
| P4 | **Policy `cell()` reads the patch before the row.** | `policy/src/evaluate.ts:75-80`; used by `owner`, `claimHas`, `claimEquals`, `rowIs`, `compare`, `isIn` (`:33-57`) | On `update`, `owner("account")` passes if the patch sets `account` to the writer's account — any member can take any row whose update rule is `owner(...)`. `rowIs({status:"draft"})` as an update guard is satisfied by setting `status:"draft"`. Same in `can()` and server `actorDenies`. |
| P5 | **Immutables are not enforced.** No immutable-column concept exists in schema, policy or validator; only the row's partition is pinned (first-write-wins + `WrongPartition`). | `kernel/src/apply.ts:55`, `engine/src/validate.ts:121-126`; absence: no `immutable` anywhere in `packages/` | PK cells, `createdBy`/owner columns, `sentAt` etc. are rewritable by any update the rule admits; combined with P4 this is row takeover. See N5 for the PK case. |
| P6 | **No rules means allow** (and no issuer means no policy at all). | `engine/src/validate.ts:270`, `author.ts:39-40`, `client/src/boot.ts:96` | Every `user` table, any table whose `_policy` doc omits it *and* whose bundle omits `allow`, and every table in an issuer-less mesh accept any schema-valid write. In ungranted mode `user:` partitions only need the `user:` prefix (`validate.ts:178-181`), so anyone writes anyone's user rows. |
| P7 | **One grant per device** (one account, one role, one partition list, one issuer per mesh). | `wire/src/grant-registry.ts:42,50-57`; `storage/src/grant-store.ts:76`; `relay/src/grant-cache.ts:26`; `client/src/mesh.ts:263` | A device cannot be in two accounts or hold two roles in two instances; multi-org devices need one mesh per org. Adding a room re-mints the whole grant (`apps/chat/src/server/server.ts:104-120`); a re-issue that forgets a partition retroactively invalidates history (`PartitionNotGranted`). |
| P8 | **No refusal is ever reported to the author; the receiver's cursor pins below the refused event.** | `engine/src/admit.ts:118-143`, `coverage.ts:80-86`; no refusal frame (`transport/src/frame-parts.ts:20-28`); `client/src/sync-state.ts:9-12` | Silent divergence; `delivered()` for every later write of that author never resolves via that peer; P2P re-sends and relay re-pages forever (§7.6). |
| P9 | **The HTTP writer commits rows before the event exists/is signed.** `captureChanges` COMMITs (`capture.ts:186-205`); only then `engine.mutate` validates *again* and appends (`writer.ts:142-155`); signing happens later per link (`bridge.ts:124-132`). | as cited | If `mutate` fails (store failure, or the second validation sees a state that changed between the two — e.g. a revocation folded in between) the app tables hold rows with **no event**: no peer ever learns them, the next fold of those rows overwrites them, and the HTTP caller gets an error for a write that is visible in its own database. |
| P10 | **Proxy `begin` race.** `openTx` is one variable per handle; two `begin`s that both pass `await txTail` in the same tick overwrite each other; any statement on the handle while a tx is open is executed inside it. | `drizzle/src/proxy.ts:69-99`, `:143` | **R2, run:** two `h.db.transaction(...)` started together on one handle hang forever with zero events (`outcome: TIMEOUT after 3s events: 0`). Handles are cached per `(instance, principal)` (`client/src/handles.ts:58-60`) and `meshApi` reuses them per call (`orpc/src/api.ts:277`), so `Promise.all([api.a.create(…), api.b.create(…)])` — or concurrent HTTP calls for one principal on a server — can deadlock the connection. |
| P11 | **RLS is open for writes.** | `storage/src/rls.ts:219-224` | Postgres enforces reads only; anything outside the capture path writes freely (and invisibly, §7.8). |
| N1 | **Unsolicited snapshot install.** Any framed-link peer can send `snap-manifest` + `snap-chunk` without a request; `complete` merges every row and adopts the sender's coverage; no signature, no ladder. | `transport/src/join.ts:96-131`, `engine/src/snapshot.ts:86-115` | A BLE neighbour with any key can inject arbitrary rows (incl. `_policy`, `_revocations`) and advance the victim's cursors past real events, which are then never requested again. (Relay protocol does not carry snapshot frames: `connection.ts:144-150`.) |
| N2 | **No read authorization on any sync path.** A framed-link peer answers `snap-req` with its whole state and `cursors` with `eventsSince` of the whole log; BLE needs only a self-signed key to link. | `join.ts:74-94`, `bridge.ts:185-213`, `ble/src/handshake.ts:84-141` | Anyone in radio range reads every partition the device holds. |
| N3 | **HLC drift is unbounded.** `createMesh` builds `createHlcClock({ now })` with no `maxDrift`; `receive` adopts any later stamp; no rung checks HLC plausibility. | `client/src/boot.ts:142`, `kernel/src/hlc.ts:53-56`, `engine/src/writes.ts:139` | One granted member stamping year 3000 wins every LWW cell it touches forever and drags every receiver's clock (all their later writes are stamped from it). |
| N4 | **Revocation and grace are judged by the author's own HLC.** | `engine/src/author.ts:92`, `:133` | A revoked or stale device back-dates its stamp below the revocation `at` / grace cutoff and is admitted everywhere; the code comments accept "a stamp is the author's own word". |
| N5 | **PK cell is not bound to the row key.** Insert key `a` with cell `id:"b"`, or update patch `{id:"b"}`, passes validation; the projection UPSERTs using the **cell** value. | `engine/src/columns.ts:41-65`, `storage/src/projection.ts:59-73` | The SQL table diverges from engine state; a write to row `a` can overwrite row `b`'s SQL projection while engine state for `b` is untouched. |
| N6 | **Concurrent `mutate` without `atomic` mints duplicate ids (R1, run).** | `engine/src/writes.ts:106-123`, `engine/src/store.ts:76-79` | Lost write on restart and on every peer; same id with two contents leaves the device (self-equivocation). |
| N7 | **Acks are unauthenticated.** `cursors` frames carry a self-asserted `from`; bridges and the relay client feed them straight into `engine.acknowledge`; the relay passes them through. | `transport/src/bridge.ts:190`, `relay/src/session.ts:169`, `relay/src/connection.ts:148-149` | Forged acks satisfy `delivered()`/`$sync="delivered"` and raise the compaction floor (`engine/src/compaction.ts:68-85`), letting a device compact events no real peer holds. |
| N8 | **Tombstones keep full cell values and travel in snapshots.** `delete` sets only `deleteStamp`; `mergeRecord` keeps prior cells; snapshots ship tombstoned records. | `kernel/src/apply.ts:34-36`, `:53-62`; `engine/src/snapshot.ts:61-62` | Deleted content reaches new joiners; a concurrent later update resurrects the whole old row, not just the patch. |
| N9 | **Presence is unvalidated on receive.** The shape check runs only on `set`; `receive` verifies the signature and admits; no grant/partition check; `expires` is sender-chosen. | `client/src/presence.ts:132-134` vs `:175-178`; relay `connection.ts:129-135` | Any keypair can publish arbitrary values to any topic/instance on the relay, kept until its own `expires`. |
| N10 | **Equivocation is not detected** (same id, different signed content). | `engine/src/admit.ts:137`, `relay/src/ingest.ts:43-45` | Permanent first-arrival-wins divergence. Feed-chain certificates could detect it but are not wired (`engine/src/feed.ts`, only `testing/bench`). |
| N11 | **Grant expiry is judged at the receiver's clock.** | `wire/src/grant-registry.ts:62-68` | A device that stops renewing makes its *entire past history* unverifiable (`NoGrant`) for anyone joining after expiry. |
| N12 | **SQLite reads are unfiltered unless `mesh.read()` is used**; `createHandler` without a per-request principal is unauthenticated. | `client/src/boot.ts:108-116`, `drizzle/src/read.ts:43-58`, `apps/rounds-web/src/server/mesh.ts:66` | A handler written with `mesh.db.select().from(t)` leaks every row on a SQLite server. |
| N13 | **`can()` and the validator disagree** when a table has no rules. | `engine/src/can.ts:45-46` vs `validate.ts:270` | UI denies writes the mesh would accept. |
| N14 | **Schema add-column has no table migration** (see §2). | `storage/src/dialect-sqlite.ts:51`, `projection.ts:43-56` | **UNVERIFIED at runtime.** |
| N15 | **Declared-but-unimplemented surfaces**: `visibility:"authority"` only restricts writers (no relay read filtering exists); `Transport.visibility`/`VisibilityToken` is implemented by no transport; relay `ack` frames are decoded and ignored by the client; `requestSnapshot`, `onDivergence`/`repairRows`, feed chunks are not wired into `createMesh`. | `engine/src/validate.ts:149-161`; `transport/src/transport.ts:82-94,179`; `relay/src/session.ts:177-204`; `transport/src/transport.ts:205-236` | Gaps between comments and behaviour. |

## 8. Conflict resolution and merge

**Granularity: cell.** A row record is `{ cells: Map<column, {value, stamp}>, writeStamp?, deleteStamp?, partition? }` (`packages/kernel/src/record.ts:41-52`). `applyChange` stamps every cell of an insert/update with the event's stamp `{hlc, peer}` and joins it into the current record (`apply.ts:27-43`). **Insert and update merge identically** (column by column); an insert does not reset unmentioned columns.

**Strategies** (`packages/kernel/src/strategy.ts:16`, `:84-88`): `lww` (default; higher `(hlc, peerId)` wins, `stamp.ts:12-16`), `max`, `min` (by value, tie → lww), numeric columns only (`table.ts:75-80`). All three pick one whole cell — no value is ever synthesised. Comments mentioning `counter` and `set` cells (`apply.ts:84-86`, `convert.ts:8`, `table.ts:44`) describe strategies that **do not exist** in `strategies`.

**Row existence.** `isVisible = writeStamp && (!deleteStamp || writeStamp > deleteStamp)` (`record.ts:55-60`). Delete vs concurrent update: whichever stamp is later wins the row; a later update resurrects the row with **all** prior cells (N8). Partition: first seen wins (`apply.ts:55`).

**Properties.** Every join is max-based ⇒ commutative/associative/idempotent; replays and repairs merge the same way (`mergeRecord`, `apply.ts:46-70`). Snapshots and repairs use `mergeRecord` too.

**Server re-execution / rebase.** None. Procedures are not re-run anywhere; the event carries resulting values, not intent. "Procedure" is only a label string (`event.ts:18`).

**Counters, lists, text.** Not supported. A counter must be modelled as rows (e.g. one row per increment) or as `max`. No sequence CRDT, no text CRDT.

## 9. Sync protocol

**Encodings.** Canonical CBOR (`packages/wire/src/cbor.ts:102`). Event envelope `[core, sig]` (`envelope.ts:74-79`); core map keys `{0:v, 1:peerId bytes, 2:seq, 3:[ms, logical], 5:procedure, 6:partition?, 7:changes}`, change `{0:kind, 1:table, 2:key, 3:data}`, kinds insert 0 / update 1 / delete 2, 3–5 reserved (`event-codec.ts:22-37`). Frozen by vectors in `testing/conformance/wire-vectors.json`, `grant-vectors.json`, `account-vectors.json` (`testing/conformance/src/harness.ts:15`).

**Session frames** (framed links, also tunnelled through the relay) — `[tag, …]`, tag doubles as send priority (`frame-parts.ts:20-28`, `packages/transport/src/outbox.ts:50-92`):

| Tag | Frame | Content |
|---|---|---|
| 0 | `grant` | issuer-signed grant wire |
| 1 | `grant-request` | `peerId`, `invite?` |
| 2 | `cursors` | `from`, `[[peer, seq]]`, `ahead?` |
| 3 | `event` | `[core, sig]` |
| 4 | `presence` | signed presence wire |
| 5 | `digest` | `scope`, cursors, `{table: bigint}`, ahead |
| 6 | `snapshot` | sub-kinds `snap-req`, `snap-manifest`, `snap-chunk`, `snap-ack` |

**Relay frames** (tags 8–18): `join{versions, peerId, cursors, interest?}`, `hello{version, keepaliveMs, epoch, cursors, floor}`, `error{code,message}`, `ka`, `ack{id, offset}`, `page{grants[], events[], more, offset, scoped?}`, `relayed{wire, offset}`, `blob-put/get/blob/blob-missing` (`packages/relay/src/frames.ts:22-34`, `:52-90`). Version negotiation picks the highest common version (`frames.ts:44-50`); only `1` exists.

**Cursors.** Per author, the highest contiguous seq (`packages/engine/src/sync.ts:12`), plus advisory `ahead` lists (`sync.ts:19`). Tracked in `trackCoverage` (`coverage.ts:54-108`) in two scopes (`synced`, `local`) and optionally a `scope` (interest text) that qualifies what the numbers mean (`sync.ts:54-67`). Persisted with state (`state_cursors`, `state_scope`, `dialect-sqlite.ts:109-133`).

**Session flow (framed link).** On attach: send every held grant, then cursors (`bridge.ts:291-293`). On receiving cursors: record ack, send every stored event above their cursors not in their `ahead`, send a digest, and send our cursors back if they are ahead of us (`bridge.ts:185-213`). Live: every `onOutbound` event is signed and offered (`bridge.ts:259-261`); every remote fold re-announces cursors (`:263-265`). Lost frames recover by the next cursor exchange; holdback overflow forces `resync` (`bridge.ts:171-175`). An in-process pure state machine for the same exchange exists (`generateSyncMessage`/`receiveSyncMessage`, `sync.ts:120-168`) and is used by `createLink` (`link.ts:66-96`).

**Relay flow.** Client sends `join` with its contiguous cursors (or empty if its interest widened), then all grants (`relay/src/transport.ts:112-116`). Relay replies `hello` (its contiguous cursors + retention floor), current presence, then `page`s of `allSince(theirs)` (2000/page, grants on the first, the last page carries `more:false` and, for a filtered run, a `scoped` coverage) (`connection.ts:105-120`, `catchup.ts:43-61`). A joiner below the floor is refused `retention` (`connection.ts:101-104`). After the last page the client pushes everything it holds above the relay's `hello` cursors — including other authors' events it carries (`session.ts:145-160`, `:189-195`) — and thereafter forwards each outbound event and each remote fold's tail (`:206-223`).

**Catch-up vs live.** Same `event` wire either way; catch-up is `page`, live is `relayed`. Both pass through holdback.

**Gaps and resumption.** Gap rule in holdback (`holdback.ts`); a relay restart over a new log changes `epoch` (persisted in `_relay_meta`, `serve.ts:74-84`) — the client does not compare epochs (no `visibility` implementation).

**Compaction / GC.** Device: `engine.compact({ now, keepAtLeast?, forgetPeersAfter?, sizes? })` deletes events at or below the minimum acked cursor across live peers, clamped to what the state store has persisted, older than `keepAtLeast` (`compaction.ts:104-132`); refused without a state store (`:110-116`). A peer below the floor must rejoin from state. Relay: `retention` (age / blob bytes) trims its log and advertises `floor` (`packages/relay/src/retention.ts`, `room.ts:161-175`). Nothing in `createMesh` schedules compaction.

**State instead of history.** The `snapshot` exchange (manifest + 500-row pages encoded with peer/column dictionaries, `packages/wire/src/snapshot-codec.ts:22-36`, `join.ts:65-162`) — any peer answers it, but no code in `client`/`relay` *asks* for one (`requestSnapshot` has no caller).

**Partial-sync protocol.** Interest in `join` (relay) or `BridgeOptions.interest` (framed link; `createFrameTransport` never sets it, `transport.ts:205-236`). Scoped coverage on the last page is adopted only if its `scope` equals the client's interest text (`session.ts:105-106`).

## 10. Storage

**Server and client use the same stores**; only the SQL dialect differs.

| Store | Contents | Code |
|---|---|---|
| Event log | `events(peer, seq, local, hlc_ms, hlc_logical, partition, core BLOB, sig BLOB)` PK `(peer, seq, local)`; Postgres `_syncmesh_events` | `storage/src/dialect-sqlite.ts:90-127`, `dialect-postgres.ts:106-122`, `storage/src/event-store.ts` |
| State sidecar | `state_rows(tbl, key, record BLOB)` — full `RowRecord` with stamps, CBOR (`wire/src/record-codec.ts:28-40`); `state_cursors`, `state_scope`, `compaction` | same files |
| App tables | one SQL table per synced table, schema columns + `_partition`; written by the fold's projection (values only) | `storage/src/projection.ts:35-78`, `capture.ts:26-29` |
| Change capture | `_syncmesh_changes` log + guard + per-table triggers | `dialect-sqlite.ts:56-73`, `dialect-postgres.ts:61-84` |
| Grants | `_syncmesh_grants(device PK, wire)` | `storage/src/grant-store.ts:44-79` |
| Blobs | `_syncmesh_blobs(hash PK, bytes)`, content-addressed, verified on put and fetch | `storage/src/blob.ts:144` |
| Browser log | `localStorageEventStore` — log only, in `localStorage`; an undecodable log is cleared and opened empty, returning `corrupt` and `numberingLost` flags for the app to act on (it does not block writes, so a device that lost its numbering re-issues ids its peers hold unless the app stops it) | `storage/src/local-storage.ts:14-43` |
| Memory | `createMemoryEventStore`, `createMemoryStateStore` | `engine/src/store.ts:70-139`, `engine/src/state-store.ts:68-93` |

**Log vs state.** The log is the truth; state is a cache. `openEngine` loads persisted state + cursors and refolds only the log tail above them; a corrupt state store is rebuilt from the log unless the log is compacted, in which case boot fails `StateCorrupt` (`engine/src/boot.ts:34-86`). With `openStores`, append + fold + state commit + projection run in one SQL transaction (`open-stores.ts:66`, `engine.ts:212-213`). Drivers: `bunSqliteDriver`, `nodeSqliteDriver` (WAL, `synchronous=NORMAL`), `postgresDriver` (postgres.js), `pgliteDriver`, `doSqliteDriver` (Durable Object SQL) (`adapters/*/src/index.ts`). Default store: one SQLite file per identity under `.syncmesh` (`client/src/boot.ts:70-89`); no browser default (`NoDefaultStore`).

The quarantine, feed heads/certificates, acks, presence and the relay's grant cache are **memory-only** (`quarantine.ts:140`, `feed.ts:66-85`, `engine.ts:224`, `relay/src/rooms.ts:74-75`).

## 11. Offline and durability

- **Offline writes**: always local first (append + fold), no network in the write path (`writes.ts:92-134`). Sent when a link exists: on session open via cursor exchange or the relay push after catch-up.
- **Offline reads**: local SQL; no network.
- **Restart**: `openEngine` replays from persisted state + log tail and advances the HLC past the highest stored stamp before any write (`boot.ts:46-47`). `syncOf` recovers the unacked tail from the log (`sync-state.ts:89-101`). Grants are restored from `_syncmesh_grants` (`client/src/mesh.ts:276-279`). Parked events and acks are lost (memory).
- **Shutdown**: `mesh.stop()` flushes every transport's receive queue before closing (`client/src/mesh.ts:388-396`, `client/src/flush.ts:58-81`).
- **Durability of a local write**: durable once `mutate` resolves (inside the SQL transaction when `atomic`). The HTTP path is not atomic across the app-table commit and the log append (P9).
- **Multi-tab**: no coordination code (no leader election, BroadcastChannel or SharedWorker). Two tabs with the same identity would be the same author numbering independently — the same duplicate-id hazard as R1. **UNVERIFIED** beyond the absence of code. Presence groups a person's tabs by account only for display (`transport/src/presence.ts:72-80`).

## 12. Transports

| Transport | Code | Notes |
|---|---|---|
| Relay (WebSocket) | `relayTransport({ dial: webSocketDial(url) })` `relay/src/transport.ts:50-220`, `relay/src/dial.ts` | Reconnect with exponential backoff 500 ms → 30 s, jittered (`:147-181`); liveness deadline 2.5× server keepalive (15 s default) re-armed on every frame (`:87-91`); `whenReady` force-resolves after 1 s (`:189-197`); `version` refusal is permanent (`:134-136`). |
| BLE | `bleTransport` `ble/src/transport.ts:156` over a `BleRadio` (`bleRadioFrom(react-native-ble-plx manager)`, `ble/src/rn-ble.ts`) | Signed X25519 handshake + XChaCha20-Poly1305 (`handshake.ts`), fragmentation with 8-byte headers and 128 KiB cap (`fragment.ts:17-26`), advertising hints + dial rule (`advert.ts`, `dial.ts`), per-peer backoff (`transport.ts:190`), max 6 links (`transport.ts:53`), route profile 24 kbps. |
| Framed link base | `createFrameTransport`, `linkTransport`, `loopbackPair` `transport/src/transport.ts:196-276`, `transport/src/link.ts` | Any medium that can move whole frames gets the full bridge. |
| HTTP | `httpLink(url)` for `authority` procedures; `createHandler` server | Not sync — RPC only (`orpc/src/http.ts:125-143`). |
| Durable Object relay | `relayDurableHost(ctx)` | Hibernation: on wake it rebuilds every socket by replaying each socket's stored `join` + grant frames (`adapters/cloudflare-do/src/host.ts:154-166`), which re-pages catch-up for every socket. |
| Fleet fan-out | `memoryFanout`, `redisFanout` | Relay instances gossip relayed frames (`relay/src/fan-in.ts`, `redis-fanout.ts`). |

**Routing.** `pickRoutes` scores transports per message class (direct/relayed, bandwidth, power); broadcast events go on **every** routable link, addressed frames on the best (`client/src/transports.ts:123-153`). Link admission keeps radios within `maxLinks` by `behind`/`shared partitions` (`client/src/admission.ts:71-87`). No WebRTC, LAN or SSE transport exists.

## 13. Presence, ephemeral state and blobs/files

**Presence** (`client/src/presence.ts:100-191`, `transport/src/presence.ts`, `wire/src/presence-codec.ts`): per `(topic, instance, peer)` last value, signed `{peerId, topic, partition, session, count, value, expires}`; `count` monotonic per random session id; heartbeat at ttl/3; `clear()`/`stop()` publish `null`. Never logged or folded. The relay keeps last-value-per-peer and greets joiners with it (`connection.ts:114-115`). API: `mesh.presence("board:b1").cursor.set({x,y})`, `.peers()`, `.subscribe()`; React `usePresence` (`react/src/use-presence.ts:19-33`). Receive-side gaps: N9.

**Blobs** (`client/src/blobs.ts:44-79`): `mesh.blobs.put(bytes)` stores under its SHA hash locally and pushes to every blob-capable transport (only the relay implements `putBlob/fetchBlob`, via `blob-put/blob-get`); `fetch(hash)` local cache then transports, verified against the hash on arrival. The row stores the hash. The relay stores blobs per room with an optional byte cap (`relay/src/blob-cap.ts`); any joined socket can get any hash (hash = capability). No chunking, resumable upload, or ACL.

## 14. Errors, observability and devtools

**Error model.** `better-result` `Result` everywhere, errors as `TaggedError` classes with `_tag` and `message` (`packages/result/src/index.ts:1-21`); panics for definition-time misuse (`table.ts:84-96`, `manifest.ts:172-173`). Main unions: `MutateError`, `ValidationError`, `EngineError` (`errors.ts:28-37`), `MeshOpenError` (`client/src/boot.ts:24`), `BridgeError` (`transport/src/outbound.ts:26-29`), `CaptureError` (cdc), `GrantError`, `LinkError`, `WireError`.

**Hooks.** `engine.onError` (listener failures, state commit failures, quarantine evictions, `unknownHandling:"fail"`), `engine.onQuarantine`, `engine.onFoldBatch`, `engine.onOutbound`, `engine.onAcknowledge` (`engine.ts:144-158`); `MeshOptions.onBridgeError`, `onFlushError`, `onExchange` (cursor-exchange trace), `onGrantRequest` (`client/src/mesh.ts:88-100`); `BridgeOptions.onDivergence`, `onSnapshot`.

**Telemetry.** One seam: `engine.mutate`/`engine.fold` durations and sizes (`engine/src/telemetry.ts:6-16`); `mesh.*` transport start/settle, presence send, blob put/fetch (`:23-54`); `relay.*` join/catchup/event/blob — deliberately anonymous (no peer ids) (`:56-60`, `relay/src/telemetry.ts`). `mesh.onTelemetry(listener)` (`client/src/mesh.ts:222-223`).

**Devtools.** None shipped as a package. `mesh.internal` exposes reserved tables (`_policy` per instance, corrections, revocations, links) read-only (`client/src/internal.ts:40-97`); `engine.quarantine()` lists parked events with verdicts; `engine.digest()` fingerprints. The chat app ships its own log-shipping and `log-check`/`driver-check` screens (`apps/chat/app/*.tsx`, `apps/chat/src/log.ts`).

## 15. Testing

Shipped test utilities (subpath exports):

| Export | What |
|---|---|
| `@syncmesh/kernel/test-fixtures` | deterministic `seed(n)`, `PEER_A/B/C`, brand helpers `table/key/column/row` |
| `@syncmesh/wire/wire-tests` | `grownCore`, `fromALaterBuild`, `FUTURE_KEY/VALUE` — forward-compat fixtures |
| `@syncmesh/storage/driver-tests` | `driverTests(openDriver)`, `storeTests`, `captureTests` — a conformance suite any `SqlDriver` must pass (log, state, capture, projection, compaction, blobs, read-filter vs `can()`), `DriverTestFailure`, fixtures `JOBS`, `COUNTERS`, `RULES`, `PRINCIPALS` |
| `@syncmesh/transport/transport-tests` | `transportTests(connect)` — three-peer chain contract for any transport; `suitePeers` |
| `@syncmesh/transport/test-fixtures` | `peer(n, account)` (engine + real validator + seeded registry), `ISSUER`, `mintFor`, `ACME/GLOBEX`, `schema`, `T0` |
| `@syncmesh/ble/testing` | `virtualAir(mtu, options)` — in-memory BLE radios with loss/partition knobs |
| `@syncmesh/engine` | `check`, `equal`, `SuiteFailure`; `createMemoryEventStore`, `createMemoryStateStore`; `createLink(a, b)` (two engines in-process with `setOnline`, `catchUp`, `flush`) |
| `@syncmesh/transport` | `loopbackPair()` (async delivery, offline switch, injectable loss) |
| time control | every clock is injected: `createHlcClock({ now })`, `MeshOptions.now`, `LinkOptions.now`, relay `now`, `CompactOptions.now`; no fake-timer utility |
| `testing/chaos` | `bun run src/run.ts --seed --devices --ticks`: real relay + real BLE over `virtualAir`, random fault plan, append-only ledger, convergence oracle (`testing/chaos/src/run.ts`, `world.ts`, `analyze.ts`) |
| `testing/conformance` | wire/grant/account test vectors + `checkVector(codec, v)` for ports (`testing/conformance/src/harness.ts:15`) |
| `testing/bench` | storage and join benchmarks (the only user of feed chunks) |

No hosted test server, no network fault proxy beyond `loopbackPair`/`virtualAir`.

## 16. Public API catalog

Complete exported surface of every package entry point and subpath export declared in each `package.json` `exports` map, following every re-export (911 symbols). Generated from source with the TypeScript 5.9 checker over each `src/index.ts` (or subpath entry), resolving the `@syncmesh/source` condition, so signatures are the declared ones in the working tree, not the possibly stale `dist/*.d.ts`. `Result$1` is printed as `Result`; signatures over 200 characters are cut with `...` (the `source` column points at the declaration). **Purpose**: the first sentence of the declaration's own JSDoc where one exists (descriptive only; behaviour is in §1–15); *italic* entries had no JSDoc and are classified from the signature. Re-exports from `better-result` and `temporal-polyfill` point into `node_modules`. `testing/chaos` and `testing/bench` declare no exports (scripts only) and are omitted; `@syncmesh/conformance` has no `exports` map and is listed by its `src/index.ts`.

Per-entry counts: result 17 · temporal 4 · kernel 64 · kernel/test-fixtures 8 · wire 81 · wire/wire-tests 4 · policy 33 · schema 79 · engine 166 · storage 72 · storage/driver-tests 13 · drizzle 12 · transport 68 · transport/test-fixtures 8 · transport/transport-tests 5 · ble 59 · ble/testing 2 · relay 63 · relay/client 4 · client 39 · orpc 28 · react 10 · cdc 45 · postgres 6 · sqlite-bun 3 · sqlite-node 3 · cloudflare-do 9 · conformance 6.

| package | export | kind | signature | purpose | source |
|---|---|---|---|---|---|
| `@syncmesh/result` | `unreachable` | function | `(value: never, what?: string): never` | Asserts a 'switch' over a union is exhaustive; panics if reached at runtime. | `packages/result/src/index.ts:37` |
| `@syncmesh/result` | `Result` | type | `type Result<T$1, E$1> = Result$2<T$1, E$1>;` | Utilities for creating and handling Result types. | `node_modules/better-result/dist/index.d.mts` |
| `@syncmesh/result` | `Ok` | class | `class Ok` | Successful result variant. | `node_modules/better-result/dist/index.d.mts` |
| `@syncmesh/result` | `Err` | class | `class Err` | Error result variant. | `node_modules/better-result/dist/index.d.mts` |
| `@syncmesh/result` | `TaggedError` | const | `{ <Tag extends string>(tag: Tag): TaggedErrorClass<Tag>; is: (value: unknown) => value is AnyTaggedError; }` | Factory for tagged error classes. | `node_modules/better-result/dist/index.d.mts` |
| `@syncmesh/result` | `Panic` | class | `class Panic extends Error` | Unrecoverable error — user code threw inside Result operations. | `node_modules/better-result/dist/index.d.mts` |
| `@syncmesh/result` | `UnhandledException` | class | `class UnhandledException extends UnhandledException_base<{ message: string; cause: unknown; }>` | Wraps exceptions caught by Result.try/tryPromise. | `node_modules/better-result/dist/index.d.mts` |
| `@syncmesh/result` | `panic` | const | `(message: string, cause?: unknown): never` | Throw an unrecoverable Panic. | `node_modules/better-result/dist/index.d.mts` |
| `@syncmesh/result` | `isPanic` | const | `(value: unknown): value is Panic` | Type guard for Panic instances. | `node_modules/better-result/dist/index.d.mts` |
| `@syncmesh/result` | `isTaggedError` | const | `(value: unknown): value is AnyTaggedError` | Type guard for tagged error instances. | `node_modules/better-result/dist/index.d.mts` |
| `@syncmesh/result` | `matchError` | const | `<H extends MatchHandlers<TaggedErrorLike>>(handlers: H): <E$1 extends TaggedErrorLike & { _tag: keyof H; }>(err: E$1) => MatchReturn<H> \| <E$1 extends TaggedErrorLike, R>(handlers: MatchHandlersWit...` | Exhaustive pattern match on tagged error union. | `node_modules/better-result/dist/index.d.mts` |
| `@syncmesh/result` | `matchErrorPartial` | function | `<const H extends AnnotatedMatchHandlers>(handlers: H & ValidateAnnotatedMatchHandlers<H>, onUnhandled: <T$1 = never, E$1 = unknown>(error: E$1) => Err<T$1, E$1>): <E$1 extends TaggedErrorLike>(erro...` | Partially matches tagged errors, returning unhandled errors unchanged by default. | `node_modules/better-result/dist/index.d.mts` |
| `@syncmesh/result` | `AnyTaggedError` | type | `type AnyTaggedError = TaggedErrorLike & { toJSON(): object; };` | Any TaggedError instance. | `node_modules/better-result/dist/index.d.mts` |
| `@syncmesh/result` | `InferErr` | type | `type InferErr<R> = R extends Err<unknown, infer E> ? E : never;` | Infer the Err value type from a Result. | `node_modules/better-result/dist/index.d.mts` |
| `@syncmesh/result` | `InferOk` | type | `type InferOk<R> = R extends Ok<infer T, unknown> ? T : never;` | Infer the Ok value type from a Result. | `node_modules/better-result/dist/index.d.mts` |
| `@syncmesh/result` | `TaggedErrorClass` | type | `type TaggedErrorClass<Tag extends string> = { new <Props extends TaggedErrorProps = {}>(...args: keyof Props extends never ? [args?: {}] : [args: TaggedErrorPropsWithoutReservedNames<Props>]): Tagg...` | Class type produced by TaggedError factory | `node_modules/better-result/dist/index.d.mts` |
| `@syncmesh/result` | `TaggedErrorInstance` | type | `type TaggedErrorInstance<Tag extends string, Props> = TaggedErrorMethods & { readonly _tag: Tag; toJSON(): object; } & Readonly<Props>;` | Instance type produced by TaggedError factory | `node_modules/better-result/dist/index.d.mts` |
| `@syncmesh/temporal` | `addToInstant` | function | `(instant: Instant, duration: Duration): Instant` | 'instant + duration', reading days and weeks as UTC calendar days — an Instant alone refuses them. | `packages/temporal/src/index.ts:14` |
| `@syncmesh/temporal` | `durationMs` | function | `(duration: Duration): number` | A duration in milliseconds, days and weeks included — 'Duration.total' refuses those on its own, because a calendar unit is not... | `packages/temporal/src/index.ts:36` |
| `@syncmesh/temporal` | `Temporal` | namespace | `namespace` | _Namespace re-export._ | `node_modules/temporal-spec/index.d.ts` |
| `@syncmesh/temporal` | `TemporalNamespace` | namespace | `namespace` | _Namespace re-export._ | `node_modules/temporal-spec/index.d.ts` |
| `@syncmesh/kernel` | `Brand` | type | `type Brand<T, Tag extends string> = T & { readonly __brand: Tag };` | _Type alias (see signature)._ | `packages/kernel/src/primitives.ts:1` |
| `@syncmesh/kernel` | `Ordering` | type | `type Ordering = -1 \| 0 \| 1;` | _Type alias (see signature)._ | `packages/kernel/src/primitives.ts:3` |
| `@syncmesh/kernel` | `Hlc` | type | `type Hlc = readonly [physical: Temporal.Instant, logical: Logical];` | A hybrid logical clock stamp: a wall-clock instant, then a per-millisecond counter. | `packages/kernel/src/hlc.ts:6` |
| `@syncmesh/kernel` | `Logical` | type | `type Logical = Brand<number, "Logical">;` | Tie-breaker between stamps that share an instant. | `packages/kernel/src/hlc.ts:9` |
| `@syncmesh/kernel` | `HlcClock` | interface | `interface HlcClock` | _Interface; fields at source._ | `packages/kernel/src/hlc.ts:11` |
| `@syncmesh/kernel` | `HlcClockOptions` | interface | `interface HlcClockOptions` | _Interface; fields at source._ | `packages/kernel/src/hlc.ts:18` |
| `@syncmesh/kernel` | `createHlcClock` | function | `(options: HlcClockOptions): HlcClock` | Creates a clock whose stamps never go backwards, even when 'now()' does. | `packages/kernel/src/hlc.ts:39` |
| `@syncmesh/kernel` | `compareHlc` | function | `(a: Hlc, b: Hlc): Ordering` | _See signature._ | `packages/kernel/src/hlc.ts:74` |
| `@syncmesh/kernel` | `hlcOf` | function | `(ms: number, logical: number): Hlc` | A stamp from the two integers every stored form keeps it as — CBOR ints, SQL columns, a wire frame. | `packages/kernel/src/hlc.ts:69` |
| `@syncmesh/kernel` | `PeerId` | type | `type PeerId = Brand<string, "PeerId">;` | A device identity: its Ed25519 public key as 64 lowercase hex characters. | `packages/kernel/src/peer-id.ts:6` |
| `@syncmesh/kernel` | `InvalidPeerId` | class | `class InvalidPeerId extends TaggedError("InvalidPeerId")<{ input: string; message: string; }>` | _Tagged error value `InvalidPeerId`._ | `packages/kernel/src/peer-id.ts:8` |
| `@syncmesh/kernel` | `PEER_ID_HEX` | const | `RegExp` | Wire form of a {@link PeerId}: 64 lowercase hex characters. | `packages/kernel/src/peer-id.ts:18` |
| `@syncmesh/kernel` | `parsePeerId` | function | `(input: string): Result<PeerId, InvalidPeerId>` | Parses a peer id from its hex form. | `packages/kernel/src/peer-id.ts:32` |
| `@syncmesh/kernel` | `AccountId` | type | `type AccountId = Brand<string, "AccountId">;` | An account: its Ed25519 public key as 64 lowercase hex characters. | `packages/kernel/src/account-id.ts:16` |
| `@syncmesh/kernel` | `InvalidAccountId` | class | `class InvalidAccountId extends TaggedError("InvalidAccountId")<{ input: string; message: string; }>` | _Tagged error value `InvalidAccountId`._ | `packages/kernel/src/account-id.ts:18` |
| `@syncmesh/kernel` | `parseAccountId` | function | `(input: string): Result<AccountId, InvalidAccountId>` | Parses an account id from its hex form. | `packages/kernel/src/account-id.ts:32` |
| `@syncmesh/kernel` | `Stamp` | interface | `interface Stamp` | _Interface; fields at source._ | `packages/kernel/src/stamp.ts:6` |
| `@syncmesh/kernel` | `compareStamp` | function | `(a: Stamp, b: Stamp): Ordering` | Total order on stamps: by {@link Hlc}, then by peer id. | `packages/kernel/src/stamp.ts:12` |
| `@syncmesh/kernel` | `Cell` | interface | `interface Cell` | _Interface; fields at source._ | `packages/kernel/src/record.ts:41` |
| `@syncmesh/kernel` | `CellValue` | type | `type CellValue = JsonValue \| Uint8Array;` | What a cell can hold: JSON, or raw bytes for 'blob' columns. | `packages/kernel/src/record.ts:15` |
| `@syncmesh/kernel` | `ColumnName` | type | `type ColumnName = Brand<string, "ColumnName">;` | _Type alias (see signature)._ | `packages/kernel/src/record.ts:6` |
| `@syncmesh/kernel` | `JsonObject` | interface | `interface JsonObject` | _Interface; fields at source._ | `packages/kernel/src/record.ts:8` |
| `@syncmesh/kernel` | `JsonValue` | type | `type JsonValue = string \| number \| boolean \| null \| readonly JsonValue[] \| JsonObject;` | _Type alias (see signature)._ | `packages/kernel/src/record.ts:12` |
| `@syncmesh/kernel` | `RowRecord` | interface | `interface RowRecord` | _Interface; fields at source._ | `packages/kernel/src/record.ts:46` |
| `@syncmesh/kernel` | `canonicalJson` | function | `(value: JsonValue): string` | A JSON value as text with every object's keys sorted. | `packages/kernel/src/record.ts:67` |
| `@syncmesh/kernel` | `isJsonArray` | const | `(value: CellValue \| undefined): value is readonly JsonValue[]` | Narrows a JSON value to an array. | `packages/kernel/src/record.ts:22` |
| `@syncmesh/kernel` | `isVisible` | function | `(record: RowRecord): boolean` | Whether the row is live: written, and never deleted or written after its latest delete. | `packages/kernel/src/record.ts:55` |
| `@syncmesh/kernel` | `jsonObject` | const | `(value: CellValue \| undefined): JsonObject \| undefined` | The value as a JSON object, or 'undefined' for anything else. | `packages/kernel/src/record.ts:31` |
| `@syncmesh/kernel` | `Change` | type | `type Change = \| { readonly kind: "insert"; readonly table: TableName; readonly key: RowKey; readonly row: Row } \| { readonly kind: "update"; readonly table: TableName; readonly key: RowKey; readonl...` | _Type alias (see signature)._ | `packages/kernel/src/change.ts:9` |
| `@syncmesh/kernel` | `FoldableChange` | type | `type FoldableChange = Exclude<Change, { readonly kind: "unknown" }>;` | Everything this build knows how to fold: 'Change' minus the opaque variant (D22-A). | `packages/kernel/src/change.ts:46` |
| `@syncmesh/kernel` | `Row` | type | `type Row = ReadonlyMap<ColumnName, CellValue>;` | _Type alias (see signature)._ | `packages/kernel/src/change.ts:7` |
| `@syncmesh/kernel` | `RowKey` | type | `type RowKey = Brand<string, "RowKey">;` | _Type alias (see signature)._ | `packages/kernel/src/change.ts:5` |
| `@syncmesh/kernel` | `TableName` | type | `type TableName = Brand<string, "TableName">;` | _Type alias (see signature)._ | `packages/kernel/src/change.ts:4` |
| `@syncmesh/kernel` | `MergeSpec` | type | `type MergeSpec = ReadonlyMap<TableName, ReadonlyMap<ColumnName, StrategyName>>;` | _Type alias (see signature)._ | `packages/kernel/src/strategy.ts:18` |
| `@syncmesh/kernel` | `Strategy` | type | `type Strategy = (incoming: Cell, current: Cell) => Cell;` | _Type alias (see signature)._ | `packages/kernel/src/strategy.ts:8` |
| `@syncmesh/kernel` | `StrategyName` | type | `type StrategyName = "lww" \| "max" \| "min";` | How a column merges when two devices wrote it while apart (D25). | `packages/kernel/src/strategy.ts:16` |
| `@syncmesh/kernel` | `compareValue` | function | `(a: CellValue, b: CellValue): Ordering` | Total order on cell values: 'null' < booleans < numbers < strings < bytes < JSON containers, each by its natural order, contain... | `packages/kernel/src/strategy.ts:55` |
| `@syncmesh/kernel` | `strategies` | const | `{ lww: Strategy; max: Strategy; min: Strategy; }` | 'lww' picks the newer stamp; 'max' and 'min' pick by value and fall back to the stamp on an exact tie. | `packages/kernel/src/strategy.ts:84` |
| `@syncmesh/kernel` | `KeyedRecord` | interface | `interface KeyedRecord` | One entry of a {@link State}, addressed — what a snapshot ships and a repair carries. | `packages/kernel/src/state.ts:11` |
| `@syncmesh/kernel` | `State` | type | `type State = ReadonlyMap<TableName, TableState>;` | _Type alias (see signature)._ | `packages/kernel/src/state.ts:8` |
| `@syncmesh/kernel` | `TableState` | type | `type TableState = ReadonlyMap<RowKey, RowRecord>;` | _Type alias (see signature)._ | `packages/kernel/src/state.ts:6` |
| `@syncmesh/kernel` | `emptyState` | const | `(): State` | _Constant / helper (see signature)._ | `packages/kernel/src/state.ts:17` |
| `@syncmesh/kernel` | `getRecord` | function | `(state: State, table: TableName, key: RowKey): RowRecord \| undefined` | _See signature._ | `packages/kernel/src/state.ts:19` |
| `@syncmesh/kernel` | `readRow` | function | `(state: State, table: TableName, key: RowKey): Row \| undefined` | The row's current values, or 'undefined' when it is absent or deleted. | `packages/kernel/src/state.ts:24` |
| `@syncmesh/kernel` | `applyChange` | function | `(state: State, change: FoldableChange, stamp: Stamp, merge?: MergeSpec \| undefined, partition?: PartitionKey \| undefined): State` | Folds one change into the state and returns the new state; the input is untouched. | `packages/kernel/src/apply.ts:27` |
| `@syncmesh/kernel` | `mergeRecord` | function | `(state: State, table: TableName, key: RowKey, record: RowRecord, merge?: MergeSpec \| undefined): State` | Joins a whole record — a snapshot row — into the state; equivalent to folding its cells and stamps as changes. | `packages/kernel/src/apply.ts:46` |
| `@syncmesh/kernel` | `EventId` | type | `type EventId = Brand<string, "EventId">;` | _Type alias (see signature)._ | `packages/kernel/src/event.ts:16` |
| `@syncmesh/kernel` | `ParsedEventId` | interface | `interface ParsedEventId` | _Interface; fields at source._ | `packages/kernel/src/event.ts:60` |
| `@syncmesh/kernel` | `Procedure` | type | `type Procedure = Brand<string, "Procedure">;` | _Type alias (see signature)._ | `packages/kernel/src/event.ts:18` |
| `@syncmesh/kernel` | `ProtocolVersion` | type | `type ProtocolVersion = 1;` | _Type alias (see signature)._ | `packages/kernel/src/event.ts:12` |
| `@syncmesh/kernel` | `SeqNum` | type | `type SeqNum = Brand<number, "SeqNum">;` | _Type alias (see signature)._ | `packages/kernel/src/event.ts:14` |
| `@syncmesh/kernel` | `SyncEvent` | interface | `interface SyncEvent` | One local write as every peer will see it. | `packages/kernel/src/event.ts:21` |
| `@syncmesh/kernel` | `InvalidEventId` | class | `class InvalidEventId extends TaggedError("InvalidEventId")<{ input: string; message: string; }>` | _Tagged error value `InvalidEventId`._ | `packages/kernel/src/event.ts:39` |
| `@syncmesh/kernel` | `InvalidSeqNum` | class | `class InvalidSeqNum extends TaggedError("InvalidSeqNum")<{ input: number; message: string; }>` | _Tagged error value `InvalidSeqNum`._ | `packages/kernel/src/event.ts:34` |
| `@syncmesh/kernel` | `eventId` | function | `(peerId: PeerId, seqNum: SeqNum, local?: boolean): EventId` | '${peerId}-${seqNum}', or '${peerId}-L${seqNum}' for a local write — the two sequences never share an id. | `packages/kernel/src/event.ts:53` |
| `@syncmesh/kernel` | `parseEventId` | function | `(input: string): Result<ParsedEventId, InvalidEventId>` | _Validating parser; returns a `Result`._ | `packages/kernel/src/event.ts:66` |
| `@syncmesh/kernel` | `parseSeqNum` | function | `(input: number): Result<SeqNum, InvalidSeqNum>` | _Validating parser; returns a `Result`._ | `packages/kernel/src/event.ts:44` |
| `@syncmesh/kernel` | `stampOf` | const | `(event: SyncEvent): Stamp` | _Constant / helper (see signature)._ | `packages/kernel/src/event.ts:80` |
| `@syncmesh/kernel` | `PartitionKey` | type | `type PartitionKey = Brand<string, "PartitionKey">;` | 'kind:id' — the one form a partition instance takes, on events, on rows and in grants alike (D07). | `packages/kernel/src/partition.ts:6` |
| `@syncmesh/kernel` | `InvalidPartitionKey` | class | `class InvalidPartitionKey extends TaggedError("InvalidPartitionKey")<{ input: string; message: string; }>` | _Tagged error value `InvalidPartitionKey`._ | `packages/kernel/src/partition.ts:8` |
| `@syncmesh/kernel` | `PARTITION_KEY` | const | `RegExp` | _Constant / helper (see signature)._ | `packages/kernel/src/partition.ts:13` |
| `@syncmesh/kernel` | `parsePartitionKey` | function | `(input: string): Result<PartitionKey, InvalidPartitionKey>` | _Validating parser; returns a `Result`._ | `packages/kernel/src/partition.ts:15` |
| `@syncmesh/kernel` | `readRows` | function | `(state: State, table: TableName): ReadonlyMap<RowKey, Row>` | Every visible row of the table. | `packages/kernel/src/state.ts:31` |
| `@syncmesh/kernel` | `readRowsIn` | function | `(state: State, table: TableName, partition: PartitionKey): ReadonlyMap<RowKey, Row>` | Every visible row of the table that belongs to 'partition'. | `packages/kernel/src/state.ts:39` |
| `@syncmesh/kernel/test-fixtures` | `seed` | const | `(n: number): Uint8Array` | Thirty-two bytes an identity can be built from: distinct per 'n', and the same every run. | `packages/kernel/src/test-fixtures/index.ts:22` |
| `@syncmesh/kernel/test-fixtures` | `PEER_A` | const | `PeerId` | _Constant / helper (see signature)._ | `packages/kernel/src/test-fixtures/index.ts:24` |
| `@syncmesh/kernel/test-fixtures` | `PEER_B` | const | `PeerId` | _Constant / helper (see signature)._ | `packages/kernel/src/test-fixtures/index.ts:25` |
| `@syncmesh/kernel/test-fixtures` | `PEER_C` | const | `PeerId` | _Constant / helper (see signature)._ | `packages/kernel/src/test-fixtures/index.ts:26` |
| `@syncmesh/kernel/test-fixtures` | `table` | const | `(name: string): TableName` | _Constant / helper (see signature)._ | `packages/kernel/src/test-fixtures/index.ts:29` |
| `@syncmesh/kernel/test-fixtures` | `key` | const | `(value: string): RowKey` | _Constant / helper (see signature)._ | `packages/kernel/src/test-fixtures/index.ts:30` |
| `@syncmesh/kernel/test-fixtures` | `column` | const | `(name: string): ColumnName` | _Constant / helper (see signature)._ | `packages/kernel/src/test-fixtures/index.ts:31` |
| `@syncmesh/kernel/test-fixtures` | `row` | const | `(values: Readonly<Record<string, CellValue>>): Row` | _Constant / helper (see signature)._ | `packages/kernel/src/test-fixtures/index.ts:34` |
| `@syncmesh/wire` | `InvalidHex` | class | `class InvalidHex extends TaggedError("InvalidHex")<{ input: string; message: string }>` | _Tagged error value `InvalidHex`._ | `packages/wire/src/hex.ts:3` |
| `@syncmesh/wire` | `bytesEqual` | function | `(a: Uint8Array, b: Uint8Array): boolean` | _See signature._ | `packages/wire/src/hex.ts:24` |
| `@syncmesh/wire` | `bytesToHex` | function | `(bytes: Uint8Array): string` | _See signature._ | `packages/wire/src/hex.ts:18` |
| `@syncmesh/wire` | `hexToBytes` | function | `(hex: string): Result<Uint8Array, InvalidHex>` | _See signature._ | `packages/wire/src/hex.ts:7` |
| `@syncmesh/wire` | `CborKey` | type | `type CborKey = number \| string;` | _Type alias (see signature)._ | `packages/wire/src/cbor.ts:1` |
| `@syncmesh/wire` | `CborValue` | type | `type CborValue = \| number \| string \| boolean \| null \| Uint8Array \| readonly CborValue[] \| ReadonlyMap<CborKey, CborValue>;` | _Type alias (see signature)._ | `packages/wire/src/cbor.ts:3` |
| `@syncmesh/wire` | `compareKeys` | function | `(a: CborKey, b: CborKey): number` | Orders map keys the way the frozen vectors do: integers ascending, then strings by their UTF-8 bytes. | `packages/wire/src/cbor.ts:19` |
| `@syncmesh/wire` | `encodeCbor` | function | `(value: CborValue): Uint8Array` | Canonical CBOR: shortest heads, sorted keys, safe integers as integers, everything else f64. | `packages/wire/src/cbor.ts:102` |
| `@syncmesh/wire` | `MalformedCbor` | class | `class MalformedCbor extends TaggedError("MalformedCbor")<{ offset: number; message: string; }>` | _Tagged error value `MalformedCbor`._ | `packages/wire/src/cbor-decode.ts:5` |
| `@syncmesh/wire` | `decodeCbor` | function | `(bytes: Uint8Array): Result<CborValue, MalformedCbor>` | Reads one CBOR item; anything malformed, truncated, or trailing is a value, never a throw. | `packages/wire/src/cbor-decode.ts:119` |
| `@syncmesh/wire` | `isBoolean` | const | `(v: CborValue \| undefined): v is boolean` | _Runtime guard._ | `packages/wire/src/cbor-guards.ts:7` |
| `@syncmesh/wire` | `isNumber` | const | `(v: CborValue \| undefined): v is number` | _Runtime guard._ | `packages/wire/src/cbor-guards.ts:8` |
| `@syncmesh/wire` | `isSafeNonNegative` | const | `(v: CborValue \| undefined): v is number` | _Runtime guard._ | `packages/wire/src/cbor-guards.ts:5` |
| `@syncmesh/wire` | `isString` | const | `(v: CborValue \| undefined): v is string` | _Runtime guard._ | `packages/wire/src/cbor-guards.ts:4` |
| `@syncmesh/wire` | `MalformedRow` | class | `class MalformedRow extends TaggedError("MalformedRow")<{ message: string }>` | _Tagged error value `MalformedRow`._ | `packages/wire/src/row-codec.ts:9` |
| `@syncmesh/wire` | `cellFromCbor` | function | `(value: CborValue): Result<CellValue, MalformedRow>` | Bytes are accepted only at the top of a cell; nested, they are refused. | `packages/wire/src/row-codec.ts:40` |
| `@syncmesh/wire` | `cellToCbor` | const | `(v: CellValue): CborValue` | _Constant / helper (see signature)._ | `packages/wire/src/row-codec.ts:18` |
| `@syncmesh/wire` | `rowFromCbor` | function | `(value: CborValue \| undefined): Result<Row, MalformedRow>` | _See signature._ | `packages/wire/src/row-codec.ts:26` |
| `@syncmesh/wire` | `rowToCbor` | const | `(row: Row): CborValue` | A row as a CBOR map of column name to cell; the form event cores and persisted state share. | `packages/wire/src/row-codec.ts:14` |
| `@syncmesh/wire` | `MalformedRecord` | class | `class MalformedRecord extends TaggedError("MalformedRecord")<{ message: string }>` | _Tagged error value `MalformedRecord`._ | `packages/wire/src/record-codec.ts:14` |
| `@syncmesh/wire` | `decodeRecord` | function | `(bytes: Uint8Array): Result<RowRecord, MalformedRecord>` | _Codec._ | `packages/wire/src/record-codec.ts:42` |
| `@syncmesh/wire` | `encodeRecord` | function | `(record: RowRecord): Uint8Array` | '[cells[[column, value, stamp]], writeStamp \| null, deleteStamp \| null, partition \| null]', stamps as '[ms, logical, peer]'. | `packages/wire/src/record-codec.ts:28` |
| `@syncmesh/wire` | `MalformedSnapshot` | class | `class MalformedSnapshot extends TaggedError("MalformedSnapshot")<{ message: string }>` | A snapshot small enough to be worth sending (RFC-0019). | `packages/wire/src/snapshot-codec.ts:38` |
| `@syncmesh/wire` | `decodeSnapshotRows` | function | `(bytes: Uint8Array): Result<readonly KeyedRecord[], MalformedSnapshot>` | _Codec._ | `packages/wire/src/snapshot-codec.ts:112` |
| `@syncmesh/wire` | `encodeSnapshotRows` | function | `(rows: readonly KeyedRecord[]): Uint8Array` | '[version, peers, tables, partitions, rows]', where a row is '[tableIndex, key, writeStamp, deleteStamp, partitionIndex, cells]... | `packages/wire/src/snapshot-codec.ts:66` |
| `@syncmesh/wire` | `Identity` | interface | `interface Identity` | A device: its Ed25519 keypair. | `packages/wire/src/identity.ts:15` |
| `@syncmesh/wire` | `InvalidSeed` | class | `class InvalidSeed extends TaggedError("InvalidSeed")<{ length: number; message: string }>` | _Tagged error value `InvalidSeed`._ | `packages/wire/src/identity.ts:12` |
| `@syncmesh/wire` | `SEED_LENGTH` | const | `32` | _Constant / helper (see signature)._ | `packages/wire/src/identity.ts:21` |
| `@syncmesh/wire` | `createIdentity` | function | `(seed: Uint8Array): Result<Identity, InvalidSeed>` | _Factory._ | `packages/wire/src/identity.ts:23` |
| `@syncmesh/wire` | `verify` | function | `(bytes: Uint8Array, signature: Uint8Array, publicKey: Uint8Array): boolean` | Never throws: a malformed signature or key is simply not valid. | `packages/wire/src/identity.ts:35` |
| `@syncmesh/wire` | `MalformedEvent` | class | `class MalformedEvent extends TaggedError("MalformedEvent")<{ message: string }>` | _Tagged error value `MalformedEvent`._ | `packages/wire/src/event-codec.ts:19` |
| `@syncmesh/wire` | `decodeEventCore` | function | `(core: Uint8Array): Result<SyncEvent, MalformedCbor \| MalformedEvent>` | Decodes a core; refuses 'v ≠ 1'; ignores unknown keys. | `packages/wire/src/event-codec.ts:76` |
| `@syncmesh/wire` | `encodeEventCore` | function | `(event: SyncEvent): Uint8Array` | _Codec._ | `packages/wire/src/event-codec.ts:39` |
| `@syncmesh/wire` | `SignedEvent` | interface | `interface SignedEvent` | An event beside the core bytes a signature covers, where this build ever held them — what a log keeps for one event and what a ... | `packages/wire/src/envelope.ts:60` |
| `@syncmesh/wire` | `VerifiedEvent` | interface | `interface VerifiedEvent` | A {@link SignedEvent} that has been verified: both halves present, and the envelope they came in. | `packages/wire/src/envelope.ts:67` |
| `@syncmesh/wire` | `WireError` | type | `type WireError = MalformedCbor \| MalformedEnvelope \| MalformedEvent \| BadSignature;` | _Type alias (see signature)._ | `packages/wire/src/envelope.ts:15` |
| `@syncmesh/wire` | `BadSignature` | class | `class BadSignature extends TaggedError("BadSignature")<{ message: string }>` | _Tagged error value `BadSignature`._ | `packages/wire/src/envelope.ts:13` |
| `@syncmesh/wire` | `MalformedEnvelope` | class | `class MalformedEnvelope extends TaggedError("MalformedEnvelope")<{ message: string }>` | _Tagged error value `MalformedEnvelope`._ | `packages/wire/src/envelope.ts:11` |
| `@syncmesh/wire` | `decodeAndVerify` | function | `(wire: Uint8Array): Result<VerifiedEvent, WireError>` | '[core, sig]' → the event, only if the signature covers the received core bytes. | `packages/wire/src/envelope.ts:81` |
| `@syncmesh/wire` | `relayEnvelope` | function | `(entry: SignedEvent): Uint8Array \| undefined` | A held event as '[core, sig]' bytes to forward, or 'undefined' when no signature was ever held for it — nobody but the author c... | `packages/wire/src/envelope.ts:111` |
| `@syncmesh/wire` | `signEvent` | function | `(event: SyncEvent, identity: Identity): VerifiedEvent` | _See signature._ | `packages/wire/src/envelope.ts:74` |
| `@syncmesh/wire` | `splitEnvelope` | function | `(wire: Uint8Array): Result<{ readonly core: Uint8Array; readonly sig: Uint8Array; }, MalformedCbor \| MalformedEnvelope>` | The '[core, sig]' envelope, split but unjudged — the one shape every signed thing on this wire starts from: events, grants and ... | `packages/wire/src/envelope.ts:25` |
| `@syncmesh/wire` | `Presence` | interface | `interface Presence` | The ephemeral tier (D16): a cursor, a typing flag, who-is-here. | `packages/wire/src/presence-codec.ts:23` |
| `@syncmesh/wire` | `VerifiedPresence` | interface | `interface VerifiedPresence` | An ephemeral value together with the bytes it travels as; forward 'wire', never re-encode. | `packages/wire/src/presence-codec.ts:67` |
| `@syncmesh/wire` | `MalformedPresence` | class | `class MalformedPresence extends TaggedError("MalformedPresence")<{ message: string }>` | _Tagged error value `MalformedPresence`._ | `packages/wire/src/presence-codec.ts:16` |
| `@syncmesh/wire` | `decodeAndVerifyPresence` | function | `(wire: Uint8Array): Result<VerifiedPresence, MalformedCbor \| MalformedPresence>` | '[core, sig]' → the value, only if the signature covers the received core bytes. | `packages/wire/src/presence-codec.ts:80` |
| `@syncmesh/wire` | `decodePresenceCore` | function | `(core: Uint8Array): Result<Presence, MalformedCbor \| MalformedPresence>` | Decodes a core; refuses 'v ≠ 1'; ignores unknown keys. | `packages/wire/src/presence-codec.ts:97` |
| `@syncmesh/wire` | `encodePresenceCore` | function | `(presence: Presence): Uint8Array` | _Codec._ | `packages/wire/src/presence-codec.ts:51` |
| `@syncmesh/wire` | `signPresence` | function | `(presence: Presence, identity: Identity): VerifiedPresence` | _See signature._ | `packages/wire/src/presence-codec.ts:72` |
| `@syncmesh/wire` | `FeedCertificate` | interface | `interface FeedCertificate` | An author's signed claim about its own feed: "at seq n my chain is this". | `packages/wire/src/feed.ts:74` |
| `@syncmesh/wire` | `FeedChunk` | interface | `interface FeedChunk` | A run of one author's consecutive events, and the certificate that covers where it ends. | `packages/wire/src/feed.ts:95` |
| `@syncmesh/wire` | `FeedHead` | interface | `interface FeedHead` | The chain after an author's 'seq'th event; 'seq: 0' is where every feed begins. | `packages/wire/src/feed.ts:33` |
| `@syncmesh/wire` | `BrokenFeed` | class | `class BrokenFeed extends TaggedError("BrokenFeed")<{ peer: string; seq: number; message: string; }>` | One signature per run instead of per event (RFC-0019). | `packages/wire/src/feed.ts:26` |
| `@syncmesh/wire` | `GENESIS` | const | `FeedHead` | No events yet: the chain starts from a fixed, empty hash rather than from nothing. | `packages/wire/src/feed.ts:39` |
| `@syncmesh/wire` | `advanceFeed` | function | `(head: FeedHead, core: Uint8Array): FeedHead` | One more event on the chain. | `packages/wire/src/feed.ts:46` |
| `@syncmesh/wire` | `certificateHolds` | const | `(certificate: FeedCertificate): boolean` | Whether this certificate is really the named author's. | `packages/wire/src/feed.ts:87` |
| `@syncmesh/wire` | `certifyFeed` | const | `(identity: Identity, head: FeedHead): FeedCertificate` | _Constant / helper (see signature)._ | `packages/wire/src/feed.ts:80` |
| `@syncmesh/wire` | `chunkFrom` | function | `(identity: Identity, at: FeedHead, cores: readonly Uint8Array[]): FeedChunk` | Takes a run of the author's own events and the certificate for where it ends. | `packages/wire/src/feed.ts:109` |
| `@syncmesh/wire` | `feedHeadOf` | const | `(seq: number, hash: Uint8Array): Result<FeedHead, BrokenFeed>` | A head from its two stored halves, for a receiver that keeps chains across restarts. | `packages/wire/src/feed.ts:147` |
| `@syncmesh/wire` | `verifyChunk` | function | `(chunk: FeedChunk, at: FeedHead): Result<FeedHead, BrokenFeed>` | The run, verified as one. | `packages/wire/src/feed.ts:127` |
| `@syncmesh/wire` | `Grant` | interface | `interface Grant` | What a grant says: this device belongs to this account, with these rights, until then. | `packages/wire/src/grant.ts:14` |
| `@syncmesh/wire` | `GrantError` | type | `type GrantError = MalformedCbor \| MalformedGrant \| BadGrantSignature \| GrantExpired;` | _Type alias (see signature)._ | `packages/wire/src/grant.ts:45` |
| `@syncmesh/wire` | `GrantOrigin` | interface | `interface GrantOrigin` | Which device a grant is for and when it was minted — enough to order two of them. | `packages/wire/src/grant.ts:123` |
| `@syncmesh/wire` | `GrantRequest` | interface | `interface GrantRequest` | _Interface; fields at source._ | `packages/wire/src/grant.ts:47` |
| `@syncmesh/wire` | `BadGrantSignature` | class | `class BadGrantSignature extends TaggedError("BadGrantSignature")<{ message: string }>` | _Tagged error value `BadGrantSignature`._ | `packages/wire/src/grant.ts:39` |
| `@syncmesh/wire` | `GrantExpired` | class | `class GrantExpired extends TaggedError("GrantExpired")<{ expiresAt: Temporal.Instant; message: string; }>` | _Tagged error value `GrantExpired`._ | `packages/wire/src/grant.ts:40` |
| `@syncmesh/wire` | `MalformedGrant` | class | `class MalformedGrant extends TaggedError("MalformedGrant")<{ message: string }>` | _Tagged error value `MalformedGrant`._ | `packages/wire/src/grant.ts:38` |
| `@syncmesh/wire` | `encodeGrant` | function | `(grant: Grant): Uint8Array` | _Codec._ | `packages/wire/src/grant.ts:57` |
| `@syncmesh/wire` | `issueGrant` | function | `(issuer: Identity, request: GrantRequest): Uint8Array` | Mints a signed grant as wire bytes: '[core, sig]', the same envelope events use. | `packages/wire/src/grant.ts:72` |
| `@syncmesh/wire` | `readGrantOrigin` | function | `(wire: Uint8Array): Result<GrantOrigin, MalformedCbor \| MalformedGrant>` | Reads a grant's device and mint time *without* checking its signature, for a hop that routes grants but holds no issuer key — t... | `packages/wire/src/grant.ts:137` |
| `@syncmesh/wire` | `verifyGrant` | function | `(wire: Uint8Array, issuer: PeerId, now: Instant): Result<Grant, GrantError>` | Decodes and verifies against the received core bytes; expiry is judged against the caller's 'now'. | `packages/wire/src/grant.ts:87` |
| `@syncmesh/wire` | `AccountCore` | interface | `interface AccountCore` | What a link says: this account claims this device, in this instance, from then. | `packages/wire/src/account.ts:22` |
| `@syncmesh/wire` | `LinkError` | type | `type LinkError = MalformedCbor \| MalformedLink \| BadLinkSignature;` | _Type alias (see signature)._ | `packages/wire/src/account.ts:45` |
| `@syncmesh/wire` | `BadLinkSignature` | class | `class BadLinkSignature extends TaggedError("BadLinkSignature")<{ message: string }>` | _Tagged error value `BadLinkSignature`._ | `packages/wire/src/account.ts:43` |
| `@syncmesh/wire` | `MalformedLink` | class | `class MalformedLink extends TaggedError("MalformedLink")<{ message: string }>` | _Tagged error value `MalformedLink`._ | `packages/wire/src/account.ts:42` |
| `@syncmesh/wire` | `encodeAccountCore` | function | `(core: AccountCore): Uint8Array` | The signed bytes of a link core, canonical and with no optional keys — every link is six pairs. | `packages/wire/src/account.ts:48` |
| `@syncmesh/wire` | `signLink` | function | `(account: Identity, core: AccountCore): Uint8Array` | Signs a link core with the account's own key, as wire bytes '[core, sig]' — the same envelope events and grants use. | `packages/wire/src/account.ts:72` |
| `@syncmesh/wire` | `verifyLink` | function | `(wire: Uint8Array): Result<AccountCore, LinkError>` | Decodes a link and checks its signature against the received core bytes. | `packages/wire/src/account.ts:87` |
| `@syncmesh/wire` | `GrantRegistry` | interface | `interface GrantRegistry` | What an engine holds about other peers' grants, so it can answer "who is this author?" offline. | `packages/wire/src/grant-registry.ts:9` |
| `@syncmesh/wire` | `GrantRegistryOptions` | interface | `interface GrantRegistryOptions` | _Interface; fields at source._ | `packages/wire/src/grant-registry.ts:36` |
| `@syncmesh/wire` | `createGrantRegistry` | function | `(options: GrantRegistryOptions): GrantRegistry` | _Factory._ | `packages/wire/src/grant-registry.ts:41` |
| `@syncmesh/wire/wire-tests` | `grownCore` | function | `(core: Uint8Array): Uint8Array` | The bytes a core would have if one more field had been in the map when it was written. | `packages/wire/src/wire-tests/index.ts:26` |
| `@syncmesh/wire/wire-tests` | `fromALaterBuild` | function | `(event: SyncEvent, identity: Identity): { core: Uint8Array; sig: Uint8Array; wire: Uint8Array; }` | The signed halves of that event: the grown core, its signature, and the envelope carrying both. | `packages/wire/src/wire-tests/index.ts:33` |
| `@syncmesh/wire/wire-tests` | `FUTURE_KEY` | const | `9` | Not one of the event core's frozen keys (RFC-0002), so 'decodeEventCore' drops it in silence. | `packages/wire/src/wire-tests/index.ts:20` |
| `@syncmesh/wire/wire-tests` | `FUTURE_VALUE` | const | `"a later build"` | What the added field says; only its presence matters, but a readable value makes a diff legible. | `packages/wire/src/wire-tests/index.ts:23` |
| `@syncmesh/policy` | `AllowBlock` | interface | `interface AllowBlock` | Rules per operation. | `packages/policy/src/ast.ts:38` |
| `@syncmesh/policy` | `CompareOp` | type | `type CompareOp = "ne" \| "lt" \| "lte" \| "gt" \| "gte";` | How a column stands to a constant. | `packages/policy/src/ast.ts:33` |
| `@syncmesh/policy` | `Operation` | type | `type Operation = "read" \| "insert" \| "update" \| "delete" \| (string & {});` | _Type alias (see signature)._ | `packages/policy/src/ast.ts:35` |
| `@syncmesh/policy` | `PolicyNode` | type | `type PolicyNode = \| { readonly kind: "allow" } \| { readonly kind: "deny" } /** The grant's role is this one or more senior in the kind's ladder. */ \| { readonly kind: "role"; readonly role: string ...` | A rule as data: no closures, so every device evaluates the same one and it can sync as the '_policy' row (RFC-0008). | `packages/policy/src/ast.ts:4` |
| `@syncmesh/policy` | `all` | const | `(...of: readonly PolicyNode[]): PolicyNode` | _Constant / helper (see signature)._ | `packages/policy/src/ast.ts:99` |
| `@syncmesh/policy` | `allow` | const | `PolicyNode` | _Constant / helper (see signature)._ | `packages/policy/src/ast.ts:55` |
| `@syncmesh/policy` | `any` | const | `(...of: readonly PolicyNode[]): PolicyNode` | _Constant / helper (see signature)._ | `packages/policy/src/ast.ts:98` |
| `@syncmesh/policy` | `claimEquals` | const | `(claim: string, column: string): PolicyNode` | _Constant / helper (see signature)._ | `packages/policy/src/ast.ts:64` |
| `@syncmesh/policy` | `claimHas` | const | `(claim: string, column: string): PolicyNode` | _Constant / helper (see signature)._ | `packages/policy/src/ast.ts:59` |
| `@syncmesh/policy` | `claimIncludes` | const | `(claim: string, value: string): PolicyNode` | _Constant / helper (see signature)._ | `packages/policy/src/ast.ts:69` |
| `@syncmesh/policy` | `deny` | const | `PolicyNode` | _Constant / helper (see signature)._ | `packages/policy/src/ast.ts:56` |
| `@syncmesh/policy` | `gt` | const | `(column: string, value: CellValue): PolicyNode` | _Constant / helper (see signature)._ | `packages/policy/src/ast.ts:90` |
| `@syncmesh/policy` | `gte` | const | `(column: string, value: CellValue): PolicyNode` | _Constant / helper (see signature)._ | `packages/policy/src/ast.ts:91` |
| `@syncmesh/policy` | `isIn` | const | `(column: string, values: readonly CellValue[]): PolicyNode` | _Runtime guard._ | `packages/policy/src/ast.ts:92` |
| `@syncmesh/policy` | `lt` | const | `(column: string, value: CellValue): PolicyNode` | _Constant / helper (see signature)._ | `packages/policy/src/ast.ts:88` |
| `@syncmesh/policy` | `lte` | const | `(column: string, value: CellValue): PolicyNode` | _Constant / helper (see signature)._ | `packages/policy/src/ast.ts:89` |
| `@syncmesh/policy` | `ne` | const | `(column: string, value: CellValue): PolicyNode` | Not equal — and, like every comparison here, false between values of different kinds. | `packages/policy/src/ast.ts:87` |
| `@syncmesh/policy` | `not` | const | `(of: PolicyNode): PolicyNode` | _Constant / helper (see signature)._ | `packages/policy/src/ast.ts:100` |
| `@syncmesh/policy` | `owner` | const | `(column: string): PolicyNode` | _Constant / helper (see signature)._ | `packages/policy/src/ast.ts:58` |
| `@syncmesh/policy` | `patchOnly` | const | `(columns: readonly string[]): PolicyNode` | _Constant / helper (see signature)._ | `packages/policy/src/ast.ts:78` |
| `@syncmesh/policy` | `resolveAllow` | function | `(block: AllowBlock, op: Operation): PolicyNode` | 'block[op] ?? | `packages/policy/src/ast.ts:51` |
| `@syncmesh/policy` | `role` | const | `(name: string): PolicyNode` | _Constant / helper (see signature)._ | `packages/policy/src/ast.ts:57` |
| `@syncmesh/policy` | `rowIs` | const | `(where: Readonly<Record<string, CellValue>>): PolicyNode` | _Constant / helper (see signature)._ | `packages/policy/src/ast.ts:74` |
| `@syncmesh/policy` | `PolicyContext` | interface | `interface PolicyContext` | _Interface; fields at source._ | `packages/policy/src/evaluate.ts:12` |
| `@syncmesh/policy` | `PolicyGrant` | interface | `interface PolicyGrant` | What a rule may read about the caller: the signed grant's account, role and claims. | `packages/policy/src/evaluate.ts:6` |
| `@syncmesh/policy` | `ScalarKind` | type | `type ScalarKind = "string" \| "number" \| "boolean" \| "null";` | _Type alias (see signature)._ | `packages/policy/src/evaluate.ts:115` |
| `@syncmesh/policy` | `claimAt` | function | `(claims: Readonly<Record<string, JsonValue>>, path: string): JsonValue \| undefined` | The value under a dotted path in a grant's claims; 'undefined' when the path leaves the object. | `packages/policy/src/evaluate.ts:98` |
| `@syncmesh/policy` | `evaluate` | function | `(node: PolicyNode, ctx: PolicyContext): boolean` | Pure: two devices with the same node and context get the same verdict. | `packages/policy/src/evaluate.ts:69` |
| `@syncmesh/policy` | `roleAtLeast` | function | `(ladder: readonly string[], have: string \| undefined, wanted: string): boolean` | 'have' is 'wanted' or more senior on the ladder (senior first); an unknown role on either side is never enough. | `packages/policy/src/evaluate.ts:86` |
| `@syncmesh/policy` | `scalarKindOf` | const | `(v: string \| number \| boolean \| readonly JsonValue[] \| JsonObject \| Uint8Array \| null \| undefined): ScalarKind \| undefined` | The kind of a scalar a rule can compare, or 'undefined' for bytes, arrays and objects — never identities. | `packages/policy/src/evaluate.ts:118` |
| `@syncmesh/policy` | `PolicyDoc` | type | `type PolicyDoc = Readonly<Record<string, AllowBlock>>;` | One partition instance's rules: table name → its allow block. | `packages/policy/src/doc.ts:8` |
| `@syncmesh/policy` | `MalformedPolicy` | class | `class MalformedPolicy extends TaggedError("MalformedPolicy")<{ path: string; message: string; }>` | _Tagged error value `MalformedPolicy`._ | `packages/policy/src/doc.ts:10` |
| `@syncmesh/policy` | `parsePolicyDoc` | function | `(json: JsonValue): Result<Readonly<Record<string, AllowBlock>>, MalformedPolicy>` | Parses a synced policy row. | `packages/policy/src/doc.ts:21` |
| `@syncmesh/schema` | `StandardIssue` | interface | `interface StandardIssue` | _Interface; fields at source._ | `packages/schema/src/standard-schema.ts:17` |
| `@syncmesh/schema` | `StandardResult` | type | `type StandardResult<Output> = \| { readonly value: Output; readonly issues?: undefined } \| { readonly issues: readonly StandardIssue[] };` | _Type alias (see signature)._ | `packages/schema/src/standard-schema.ts:13` |
| `@syncmesh/schema` | `StandardSchemaV1` | interface | `interface StandardSchemaV1<Input = unknown, Output = Input>` | The Standard Schema contract, declared structurally so zod, valibot and arktype all satisfy it with no dependency. | `packages/schema/src/standard-schema.ts:4` |
| `@syncmesh/schema` | `Output` | type | `type Output<S> = S extends StandardSchemaV1<unknown, infer O> ? O : never;` | _Type alias (see signature)._ | `packages/schema/src/standard-schema.ts:22` |
| `@syncmesh/schema` | `AnyColumn` | interface | `interface AnyColumn` | What validation needs from a column: its data, whatever its value type. | `packages/schema/src/column.ts:62` |
| `@syncmesh/schema` | `Column` | interface | `interface Column<T, Nullable extends boolean = false, PrimaryKey extends boolean = false>` | A column: 'def' is plain data, the methods return new columns. | `packages/schema/src/column.ts:45` |
| `@syncmesh/schema` | `ColumnDef` | interface | `interface ColumnDef` | _Interface; fields at source._ | `packages/schema/src/column.ts:35` |
| `@syncmesh/schema` | `ColumnKind` | type | `type ColumnKind = \| "text" \| "integer" \| "float" \| "boolean" \| "timestamp" \| "json" \| "blob" \| "uuid";` | _Type alias (see signature)._ | `packages/schema/src/column.ts:7` |
| `@syncmesh/schema` | `Value` | type | `type Value<C> = C extends Column<infer T, infer N, boolean> ? (N extends true ? T \| null : T) : never;` | The app-facing value type of a column, 'null' included when nullable. | `packages/schema/src/column.ts:67` |
| `@syncmesh/schema` | `columnFromDef` | function | `<T extends AppValue, N extends boolean, P extends boolean>(def: ColumnDef): Column<T, N, P>` | Wraps a definition as a column; how 'fromDrizzle' builds columns from data. | `packages/schema/src/column.ts:71` |
| `@syncmesh/schema` | `strategyOf` | const | `(def: ColumnDef): StrategyName \| undefined` | What the fold merges the column by; absent is {@link StrategyName}'s own default. | `packages/schema/src/column.ts:28` |
| `@syncmesh/schema` | `t` | const | `{ text: (options?: ColumnOptions<string> \| undefined) => Column<string, false, false>; integer: (options?: ColumnOptions<number> \| undefined) => Column<number, false, false>; float: (options?: Colu...` | The column types, and the one option that changes how any of them merges. | `packages/schema/src/column.ts:121` |
| `@syncmesh/schema` | `ColumnError` | type | `type ColumnError = NullConstraintViolation \| KindMismatch \| CheckFailed;` | _Type alias (see signature)._ | `packages/schema/src/check.ts:22` |
| `@syncmesh/schema` | `CheckFailed` | class | `class CheckFailed extends TaggedError("CheckFailed")<{ issues: readonly StandardIssue[]; message: string; }>` | _Tagged error value `CheckFailed`._ | `packages/schema/src/check.ts:17` |
| `@syncmesh/schema` | `KindMismatch` | class | `class KindMismatch extends TaggedError("KindMismatch")<{ expected: ColumnKind; message: string; }>` | _Tagged error value `KindMismatch`._ | `packages/schema/src/check.ts:12` |
| `@syncmesh/schema` | `NullConstraintViolation` | class | `class NullConstraintViolation extends TaggedError("NullConstraintViolation")<{ message: string; }>` | _Tagged error value `NullConstraintViolation`._ | `packages/schema/src/check.ts:8` |
| `@syncmesh/schema` | `UUID_CANONICAL` | const | `RegExp` | _Constant / helper (see signature)._ | `packages/schema/src/check.ts:24` |
| `@syncmesh/schema` | `checkValue` | function | `(column: AnyColumn, value: CellValue \| undefined): Result<void, ColumnError>` | Validates one wire value against its column: nullability first, then the kind, then the schema. | `packages/schema/src/check.ts:50` |
| `@syncmesh/schema` | `scalarText` | const | `(value: CellValue \| undefined): string \| undefined` | The text of a scalar cell — a string itself, a finite number in decimal — or 'undefined' for anything else. | `packages/schema/src/check.ts:38` |
| `@syncmesh/schema` | `COLUMN_IDENTIFIER` | const | `RegExp` | Column names: camelCase, as the frozen vectors use ('updatedAt'). | `packages/schema/src/names.ts:10` |
| `@syncmesh/schema` | `TABLE_IDENTIFIER` | const | `RegExp` | Table names: lowercase letters, digits, underscores; a leading '_' is reserved for the manifest's own tables. | `packages/schema/src/names.ts:8` |
| `@syncmesh/schema` | `InvalidName` | class | `class InvalidName extends TaggedError("InvalidName")<{ input: string; message: string }>` | _Tagged error value `InvalidName`._ | `packages/schema/src/names.ts:5` |
| `@syncmesh/schema` | `parseColumnName` | function | `(input: string): Result<ColumnName, InvalidName>` | _Validating parser; returns a `Result`._ | `packages/schema/src/names.ts:33` |
| `@syncmesh/schema` | `parseTableName` | function | `(input: string): Result<TableName, InvalidName>` | _Validating parser; returns a `Result`._ | `packages/schema/src/names.ts:13` |
| `@syncmesh/schema` | `reservedTableName` | function | `(input: string): Result<TableName, InvalidName>` | The manifest's own tables ('_policy', '_corrections') — never available to 'table()'. | `packages/schema/src/names.ts:26` |
| `@syncmesh/schema` | `Columns` | type | `type Columns = Readonly<Record<string, AnyColumn>>;` | _Type alias (see signature)._ | `packages/schema/src/table.ts:10` |
| `@syncmesh/schema` | `InsertRow` | type | `type InsertRow<T extends Table> = { readonly [ K in keyof T["columns"] as IsOptionalOnInsert<T["columns"][K]> extends true ? never : K ]: Value<T["columns"][K]>; } & { readonly [ K in keyof T["colu...` | What 'insert' requires: a nullable column may be omitted and reads as 'null', a lattice column as empty. | `packages/schema/src/table.ts:45` |
| `@syncmesh/schema` | `PrimaryKey` | type | `type PrimaryKey<C extends Columns> = { [K in keyof C & string]: IsPrimaryKey<C[K]> extends false ? never : K; }[keyof C & string];` | _Type alias (see signature)._ | `packages/schema/src/table.ts:35` |
| `@syncmesh/schema` | `RowError` | type | `type RowError = UnknownColumn \| ColumnCheckFailed;` | _Type alias (see signature)._ | `packages/schema/src/table.ts:117` |
| `@syncmesh/schema` | `Row` | type | `type Row<T extends Table> = { readonly [K in keyof T["columns"]]: Value<T["columns"][K]>; };` | A full row as the app sees it. | `packages/schema/src/table.ts:40` |
| `@syncmesh/schema` | `Table` | interface | `interface Table<C extends Columns = Columns, PK extends keyof C & string = keyof C & string>` | _Interface; fields at source._ | `packages/schema/src/table.ts:12` |
| `@syncmesh/schema` | `WireRow` | type | `type WireRow = Readonly<Record<string, CellValue \| undefined>>;` | _Type alias (see signature)._ | `packages/schema/src/table.ts:119` |
| `@syncmesh/schema` | `ColumnCheckFailed` | class | `class ColumnCheckFailed extends TaggedError("ColumnCheckFailed")<{ column: string; cause: ColumnError; message: string; }>` | _Tagged error value `ColumnCheckFailed`._ | `packages/schema/src/table.ts:111` |
| `@syncmesh/schema` | `InvalidTableDefinition` | class | `class InvalidTableDefinition extends Error` | Zero or two primary keys, a reserved name, or an invalid identifier — thrown at module load. | `packages/schema/src/table.ts:56` |
| `@syncmesh/schema` | `UnknownColumn` | class | `class UnknownColumn extends TaggedError("UnknownColumn")<{ column: string; message: string; }>` | _Tagged error value `UnknownColumn`._ | `packages/schema/src/table.ts:106` |
| `@syncmesh/schema` | `checkRow` | function | `(t: Table<Readonly<Record<string, AnyColumn>>, string>, row: Readonly<Record<string, CellValue \| undefined>>, mode: "insert" \| "update"): Result<void, RowError>` | Validates wire-form values against the table. | `packages/schema/src/table.ts:163` |
| `@syncmesh/schema` | `rowKeyText` | function | `(t: Table<Readonly<Record<string, AnyColumn>>, string>, row: Readonly<Record<string, CellValue \| undefined>>): Result<string, RowError>` | The row key an insert writes under: the primary-key cell's text. | `packages/schema/src/table.ts:125` |
| `@syncmesh/schema` | `table` | function | `<const C extends Columns>(name: string, columns: C): Table<C, PrimaryKey<C>>` | _See signature._ | `packages/schema/src/table.ts:82` |
| `@syncmesh/schema` | `Manifest` | interface | `interface Manifest<P extends PartitionTree, R extends Roles<P>, C extends ColumnsMap, PC extends PresenceMap = Record<string, never>>` | 'C' — each table's columns — is inferred first, so every entry's 'allow' is typed to its own table. | `packages/schema/src/manifest.ts:110` |
| `@syncmesh/schema` | `PartitionKind` | type | `type PartitionKind<P extends PartitionTree> = Kinds<P> \| ReservedKind;` | A declared kind, or one of the three every app has: 'global' (server-written, everyone reads), 'user' (the account's devices), ... | `packages/schema/src/manifest.ts:34` |
| `@syncmesh/schema` | `PartitionTree` | interface | `interface PartitionTree` | Kinds as a tree: a key is a kind, nesting is nesting, a leaf is '{}'. | `packages/schema/src/manifest.ts:16` |
| `@syncmesh/schema` | `ReservedKind` | type | `type ReservedKind = "global" \| "user" \| "local";` | _Type alias (see signature)._ | `packages/schema/src/manifest.ts:31` |
| `@syncmesh/schema` | `RoleNames` | type | `type RoleNames<R extends Roles<PartitionTree>> = R[keyof R] extends \| readonly (infer X)[] \| undefined ? X & string : never;` | Every role named anywhere in the manifest's ladders. | `packages/schema/src/manifest.ts:41` |
| `@syncmesh/schema` | `Roles` | type | `type Roles<P extends PartitionTree> = { readonly [K in Kinds<P>]?: readonly string[]; };` | _Type alias (see signature)._ | `packages/schema/src/manifest.ts:36` |
| `@syncmesh/schema` | `Schema` | interface | `interface Schema<P extends PartitionTree, R extends Roles<P>, C extends ColumnsMap, PC extends PresenceMap = Record<string, never>>` | _Interface; fields at source._ | `packages/schema/src/manifest.ts:135` |
| `@syncmesh/schema` | `SchemaEntry` | interface | `interface SchemaEntry<P extends PartitionTree = PartitionTree>` | _Interface; fields at source._ | `packages/schema/src/manifest.ts:123` |
| `@syncmesh/schema` | `ColumnsMap` | type | `type ColumnsMap = Readonly<Record<string, Columns>>;` | _Type alias (see signature)._ | `packages/schema/src/manifest.ts:74` |
| `@syncmesh/schema` | `TableEntry` | type | `type TableEntry< P extends PartitionTree, R extends Roles<P> = Roles<P>, C extends Columns = Columns, > = \| { readonly columns: C; /** A declared kind needs 'allow'; omitted means 'global'. */ read...` | Every table is written the same way: its columns, where its rows live, and who may do what. | `packages/schema/src/manifest.ts:48` |
| `@syncmesh/schema` | `TablesOf` | type | `type TablesOf<C extends ColumnsMap> = { readonly [K in keyof C]: Table<C[K], PrimaryKey<C[K]>>; };` | _Type alias (see signature)._ | `packages/schema/src/manifest.ts:131` |
| `@syncmesh/schema` | `AllowFn` | type | `type AllowFn<C extends Columns, R extends string> = ( combinators: Combinators<C, R>, ) => AllowBlock;` | _Type alias (see signature)._ | `packages/schema/src/bind.ts:43` |
| `@syncmesh/schema` | `Combinators` | interface | `interface Combinators<C extends Columns, R extends string>` | The combinators handed to a table's 'allow', typed to that table's columns and its kind's roles. | `packages/schema/src/bind.ts:23` |
| `@syncmesh/schema` | `combinators` | function | `<C extends Columns, R extends string>(): Combinators<C, R>` | The combinators are the same functions for every table; the type parameters are what bind them. | `packages/schema/src/bind.ts:48` |
| `@syncmesh/schema` | `defineSchema` | function | `<const P extends PartitionTree, const R extends Roles<P>, const C extends ColumnsMap, const PC extends PresenceMap = Record<string, never>>(manifest: Manifest<P, R, C, PC>): Schema<P, R, C, PC>` | One manifest for the data model (D06-A). | `packages/schema/src/manifest.ts:161` |
| `@syncmesh/schema` | `PresenceBlock` | type | `type PresenceBlock<P extends PartitionTree, PC extends PresenceMap> = { readonly [K in keyof PC]: PresenceEntry<P, PC[K]>; };` | What a manifest declares under 'presence:' — one entry per topic. | `packages/schema/src/manifest.ts:93` |
| `@syncmesh/schema` | `PresenceEntry` | interface | `interface PresenceEntry<P extends PartitionTree, C extends Columns = Columns>` | A presence topic: a cursor, a typing flag, who-is-here. | `packages/schema/src/manifest.ts:81` |
| `@syncmesh/schema` | `PresenceMap` | type | `type PresenceMap = Readonly<Record<string, Columns>>;` | _Type alias (see signature)._ | `packages/schema/src/manifest.ts:90` |
| `@syncmesh/schema` | `PresenceTopic` | interface | `interface PresenceTopic` | A presence topic as the schema holds it: its shape, where it lives, how long it lasts. | `packages/schema/src/manifest.ts:102` |
| `@syncmesh/schema` | `RESERVED` | const | `{ readonly policy: TableName; readonly corrections: TableName; readonly revocations: TableName; readonly links: TableName; readonly cdc: TableName; }` | The reserved tables' branded names, taken from the tables themselves. | `packages/schema/src/reserved.ts:126` |
| `@syncmesh/schema` | `cdcTable` | const | `Table<{ readonly id: Column<string, false, true>; readonly watermark: Column<string, false, false>; }, "id">` | How far one change source has been read, as a single row per source (RFC-0021). | `packages/schema/src/reserved.ts:100` |
| `@syncmesh/schema` | `correctionsTable` | const | `Table<{ readonly id: Column<string, false, true>; readonly eventId: Column<string, false, false>; readonly table: Column<string, false, false>; readonly key: Column<string, false, false>; readonly ...` | An authority's overwrite together with its reason, as one signed row (RFC-0014 §4). | `packages/schema/src/reserved.ts:50` |
| `@syncmesh/schema` | `linksTable` | const | `Table<{ readonly id: Column<string, false, true>; readonly account: Column<string, false, false>; readonly kind: Column<number, false, false>; readonly at: Column<number, false, false>; readonly wi...` | An account's claim on one of its devices, as one signed row in the instance it holds in (D21). | `packages/schema/src/reserved.ts:80` |
| `@syncmesh/schema` | `policyTable` | const | `Table<{ readonly id: Column<string, false, true>; readonly rules: Column<JsonValue, false, false>; readonly version: Column<number, false, false>; readonly grace: Column<number, true, false>; }, "id">` | The synced policy row: the manifest's rules as data, so every peer runs the same ones (RFC-0008). | `packages/schema/src/reserved.ts:37` |
| `@syncmesh/schema` | `reservedTable` | function | `<const C extends Columns>(name: string, columns: C): Table<C, PrimaryKey<C>>` | A table the manifest installs under a '_' name; never reachable through 'table()'. | `packages/schema/src/reserved.ts:11` |
| `@syncmesh/schema` | `reservedTables` | const | `readonly [Table<{ readonly id: Column<string, false, true>; readonly rules: Column<JsonValue, false, false>; readonly version: Column<number, false, false>; readonly grace: Column<number, true, fal...` | _Constant / helper (see signature)._ | `packages/schema/src/reserved.ts:111` |
| `@syncmesh/schema` | `revocationsTable` | const | `Table<{ readonly id: Column<string, false, true>; readonly at: Column<number, false, false>; readonly reason: Column<string, false, false>; }, "id">` | A device's powers withdrawn, as one signed row in the instance it concerns (RFC-0016). | `packages/schema/src/reserved.ts:63` |
| `@syncmesh/schema` | `ColumnsFromDrizzle` | type | `type ColumnsFromDrizzle<D extends DrizzleTableLike> = { readonly [K in keyof D["_"]["columns"] & string]: Column< DrizzleValue<D["_"]["columns"][K]>, D["_"]["columns"][K]["_"]["isPrimaryKey"] exten...` | _Type alias (see signature)._ | `packages/schema/src/from-drizzle.ts:61` |
| `@syncmesh/schema` | `DrizzleColumnLike` | interface | `interface DrizzleColumnLike` | The parts of a Drizzle column syncmesh reads, declared structurally so drizzle-orm is not a dependency. | `packages/schema/src/from-drizzle.ts:19` |
| `@syncmesh/schema` | `DrizzleTableLike` | interface | `interface DrizzleTableLike` | _Interface; fields at source._ | `packages/schema/src/from-drizzle.ts:27` |
| `@syncmesh/schema` | `DrizzleWarning` | interface | `interface DrizzleWarning` | _Interface; fields at source._ | `packages/schema/src/from-drizzle.ts:56` |
| `@syncmesh/schema` | `FromDrizzleOptions` | interface | `interface FromDrizzleOptions<D extends DrizzleTableLike>` | _Interface; fields at source._ | `packages/schema/src/from-drizzle.ts:77` |
| `@syncmesh/schema` | `fromDrizzle` | function | `<const D extends DrizzleTableLike>(drizzle: D, options?: FromDrizzleOptions<D>): ColumnsFromDrizzle<D>` | One definition: a Drizzle table's columns with the frozen type mapping. | `packages/schema/src/from-drizzle.ts:180` |
| `@syncmesh/schema` | `sourceName` | function | `(columns: Readonly<Record<string, AnyColumn>>): string \| undefined` | The Drizzle table a set of columns was imported from, if any; the manifest refuses a mismatched key. | `packages/schema/src/from-drizzle.ts:174` |
| `@syncmesh/schema` | `AppValue` | type | `type AppValue = CellValue \| Temporal.Instant;` | The app-facing value of one column: 'timestamp', 'counter' and 'set' differ from their wire form. | `packages/schema/src/convert.ts:9` |
| `@syncmesh/schema` | `fromWirePatch` | function | `<T extends Table>(table: T, cells: Row): Partial<Row<T>>` | Wire cells → a partial app row: only the columns present, nothing filled in. | `packages/schema/src/convert.ts:55` |
| `@syncmesh/schema` | `fromWireRow` | function | `<T extends Table>(table: T, cells: Row): Row<T>` | Wire cells → the app's row. | `packages/schema/src/convert.ts:43` |
| `@syncmesh/schema` | `fromWireValue` | const | `(kind: ColumnKind, value: CellValue): AppValue` | The stored cell as the app reads it. | `packages/schema/src/convert.ts:19` |
| `@syncmesh/schema` | `toWireRow` | function | `<T extends Table>(table: T, row: Partial<Row<T>>): Row` | App values → wire cells for the columns present; 'undefined' values are left out. | `packages/schema/src/convert.ts:26` |
| `@syncmesh/schema` | `toWireValue` | const | `(value: AppValue): CellValue` | _Constant / helper (see signature)._ | `packages/schema/src/convert.ts:11` |
| `@syncmesh/schema` | `withNulls` | function | `<T extends Table>(table: T, cells: Row): Row` | The wire row an insert writes: the given cells plus explicit 'null's for omitted nullable columns. | `packages/schema/src/convert.ts:67` |
| `@syncmesh/engine` | `EventStore` | interface | `interface EventStore` | Durable, append-only home of events; the outbox is the log itself. | `packages/engine/src/store.ts:33` |
| `@syncmesh/engine` | `SeqScope` | type | `type SeqScope = "synced" \| "local";` | _Type alias (see signature)._ | `packages/engine/src/store.ts:16` |
| `@syncmesh/engine` | `StoredEvent` | type | `type StoredEvent = SignedEvent;` | What the log keeps for one event: the event, and the exact core bytes the author signed together with that signature, where thi... | `packages/engine/src/store.ts:30` |
| `@syncmesh/engine` | `StoreFailure` | class | `class StoreFailure extends TaggedError("StoreFailure")<{ message: string; cause?: unknown; }>` | _Tagged error value `StoreFailure`._ | `packages/engine/src/store.ts:11` |
| `@syncmesh/engine` | `createMemoryEventStore` | function | `(): EventStore` | _Factory._ | `packages/engine/src/store.ts:70` |
| `@syncmesh/engine` | `Tx` | interface | `interface Tx` | _Interface; fields at source._ | `packages/engine/src/tx.ts:3` |
| `@syncmesh/engine` | `Engine` | interface | `interface Engine` | _Interface; fields at source._ | `packages/engine/src/engine.ts:73` |
| `@syncmesh/engine` | `AtomicStores` | interface | `interface AtomicStores` | What a write touches inside 'atomic': the log, and the state store when there is one. | `packages/engine/src/engine.ts:191` |
| `@syncmesh/engine` | `EngineOptions` | interface | `interface EngineOptions` | _Interface; fields at source._ | `packages/engine/src/engine.ts:161` |
| `@syncmesh/engine` | `FoldBatch` | interface | `interface FoldBatch` | One notification per fold, however many events it covered. | `packages/engine/src/engine.ts:53` |
| `@syncmesh/engine` | `FoldSource` | type | `type FoldSource = "local" \| "remote" \| "boot" \| "repair" \| "snapshot";` | Where a batch came from; 'repair' carries no cursors (RFC-0014), 'snapshot' adopts them last (RFC-0019). | `packages/engine/src/engine.ts:50` |
| `@syncmesh/engine` | `MutateOptions` | interface | `interface MutateOptions` | _Interface; fields at source._ | `packages/engine/src/engine.ts:44` |
| `@syncmesh/engine` | `Quarantined` | interface | `interface Quarantined` | _Interface; fields at source._ | `packages/engine/src/engine.ts:68` |
| `@syncmesh/engine` | `ReceiveReport` | interface | `interface ReceiveReport` | _Interface; fields at source._ | `packages/engine/src/engine.ts:60` |
| `@syncmesh/engine` | `createEngine` | function | `(options: EngineOptions): Engine` | _Factory._ | `packages/engine/src/engine.ts:196` |
| `@syncmesh/engine` | `Parked` | interface | `interface Parked` | One parked event: what arrived, and the verdict this build reached about it. | `packages/engine/src/quarantine.ts:77` |
| `@syncmesh/engine` | `QuarantineOptions` | interface | `interface QuarantineOptions` | _Interface; fields at source._ | `packages/engine/src/quarantine.ts:109` |
| `@syncmesh/engine` | `QuarantineReason` | type | `type QuarantineReason = /** A table this build has no definition for — the shape a newer peer's new table arrives in. */ \| "unknown-table" /** * A change kind this build cannot apply; the kernel wo...` | Why a build could not take an event, in the three buckets a *later* build can act on (D13). | `packages/engine/src/quarantine.ts:17` |
| `@syncmesh/engine` | `QuarantineStore` | interface | `interface QuarantineStore` | _Interface; fields at source._ | `packages/engine/src/quarantine.ts:117` |
| `@syncmesh/engine` | `UnknownHandling` | type | `type UnknownHandling = /** Park it and report it on 'onQuarantine'. The default. */ \| "warn" /** Park it and stay quiet — for an app that has nothing to do about it until it updates. */ \| "ignore" ...` | What a mesh does about an event no build here can read (D13) — **per mesh, never per event**, because two peers choosing differ... | `packages/engine/src/quarantine.ts:40` |
| `@syncmesh/engine` | `QuarantineEvicted` | class | `class QuarantineEvicted extends TaggedError("QuarantineEvicted")<{ peer: PeerId; seqNum: SeqNum; reason: QuarantineReason; message: string; }>` | A parked event was dropped to keep the store bounded. | `packages/engine/src/quarantine.ts:89` |
| `@syncmesh/engine` | `UnreadableEvent` | class | `class UnreadableEvent extends TaggedError("UnreadableEvent")<{ peer: PeerId; seqNum: SeqNum; reason: QuarantineReason; message: string; }>` | 'unknownHandling: "fail"' and an event this build cannot read arrived. | `packages/engine/src/quarantine.ts:102` |
| `@syncmesh/engine` | `createQuarantine` | function | `(options: QuarantineOptions): QuarantineStore` | The parked events, in their own store rather than in the log: an event the ladder refused is not a fact this device holds, and ... | `packages/engine/src/quarantine.ts:134` |
| `@syncmesh/engine` | `isUnknown` | const | `(reason: QuarantineReason): boolean` | Whether a reason is one a later build could plausibly change its mind about. | `packages/engine/src/quarantine.ts:56` |
| `@syncmesh/engine` | `quarantineReason` | const | `(error: ValidationError): QuarantineReason` | Which bucket a verdict parks in. | `packages/engine/src/quarantine.ts:49` |
| `@syncmesh/engine` | `retryQuarantined` | function | `(parked: QuarantineStore, receive: (entries: readonly SignedEvent[]) => Promise<Result<ReceiveReport, StoreFailure>>): Promise<Result<ReceiveReport, StoreFailure>>` | _See signature._ | `packages/engine/src/quarantine.ts:224` |
| `@syncmesh/engine` | `retryRefused` | function | `(parked: QuarantineStore, receive: (entries: readonly SignedEvent[]) => Promise<Result<ReceiveReport, StoreFailure>>): Promise<Result<ReceiveReport, StoreFailure>>` | The parked events new state could plausibly clear, re-offered; the rest left where they are. | `packages/engine/src/quarantine.ts:210` |
| `@syncmesh/engine` | `withRetry` | function | `(receiveBatch: (entries: readonly SignedEvent[]) => Promise<Result<ReceiveReport, StoreFailure>>, parked: QuarantineStore): (entries: readonly SignedEvent[]) => Promise<Result<ReceiveReport, StoreF...` | A batch, then another look at what new state could have cleared. | `packages/engine/src/quarantine.ts:269` |
| `@syncmesh/engine` | `CoverageTracker` | interface | `interface CoverageTracker` | _Interface; fields at source._ | `packages/engine/src/coverage.ts:36` |
| `@syncmesh/engine` | `trackCoverage` | function | `(initial?: Coverage): CoverageTracker` | _See signature._ | `packages/engine/src/coverage.ts:54` |
| `@syncmesh/engine` | `FoldDeps` | interface | `interface FoldDeps` | _Interface; fields at source._ | `packages/engine/src/fold.ts:18` |
| `@syncmesh/engine` | `FoldPath` | interface | `interface FoldPath` | The three steps every source of rows shares — fold, persist, notify — and the state they move. | `packages/engine/src/fold.ts:39` |
| `@syncmesh/engine` | `createFoldPath` | function | `(deps: FoldDeps): FoldPath` | _Factory._ | `packages/engine/src/fold.ts:59` |
| `@syncmesh/engine` | `Boot` | interface | `interface Boot` | What 'createEngine' starts from: persisted state, what it covers, and the log tail above it. | `packages/engine/src/boot.ts:16` |
| `@syncmesh/engine` | `openEngine` | function | `(options: EngineOptions): Promise<Result<Engine, StoreFailure \| StateCorrupt>>` | Boots an engine over its stores: opens persisted state when there is one, folds only the log above its coverage, and moves the ... | `packages/engine/src/boot.ts:34` |
| `@syncmesh/engine` | `RowWrite` | interface | `interface RowWrite` | _Interface; fields at source._ | `packages/engine/src/state-store.ts:13` |
| `@syncmesh/engine` | `StateStore` | interface | `interface StateStore` | Materialised rows and the coverage they reflect, so boot opens state instead of refolding the log. | `packages/engine/src/state-store.ts:20` |
| `@syncmesh/engine` | `WriteKeys` | type | `type WriteKeys = ReadonlyMap<TableName, ReadonlySet<RowKey>>;` | _Type alias (see signature)._ | `packages/engine/src/state-store.ts:33` |
| `@syncmesh/engine` | `StateCorrupt` | class | `class StateCorrupt extends TaggedError("StateCorrupt")<{ message: string }>` | A persisted row failed to decode; the cache is rebuilt from the log. | `packages/engine/src/state-store.ts:11` |
| `@syncmesh/engine` | `allRows` | function | `(state: State): readonly RowWrite[]` | _See signature._ | `packages/engine/src/state-store.ts:61` |
| `@syncmesh/engine` | `createMemoryStateStore` | function | `(): StateStore` | _Factory._ | `packages/engine/src/state-store.ts:68` |
| `@syncmesh/engine` | `rowsFor` | function | `(state: State, keys: WriteKeys): readonly RowWrite[]` | The records currently held for 'keys'; a key with no record is skipped. | `packages/engine/src/state-store.ts:49` |
| `@syncmesh/engine` | `writeKeysOf` | function | `(events: readonly SyncEvent[]): WriteKeys` | Every (table, key) the events touch. | `packages/engine/src/state-store.ts:36` |
| `@syncmesh/engine` | `Ack` | interface | `interface Ack` | What a peer last told us it holds, and when. | `packages/engine/src/compaction.ts:14` |
| `@syncmesh/engine` | `CompactError` | type | `type CompactError = CompactionRefused \| StoreFailure \| StateCorrupt;` | _Type alias (see signature)._ | `packages/engine/src/compaction.ts:59` |
| `@syncmesh/engine` | `CompactOptions` | interface | `interface CompactOptions` | _Interface; fields at source._ | `packages/engine/src/compaction.ts:19` |
| `@syncmesh/engine` | `Compaction` | interface | `interface Compaction` | _Interface; fields at source._ | `packages/engine/src/compaction.ts:53` |
| `@syncmesh/engine` | `LinkOptions` | interface | `interface LinkOptions` | _Interface; fields at source._ | `packages/engine/src/link.ts:18` |
| `@syncmesh/engine` | `CannotRevert` | class | `class CannotRevert extends TaggedError("CannotRevert")<{ eventId: EventId; message: string; }>` | _Tagged error value `CannotRevert`._ | `packages/engine/src/errors.ts:14` |
| `@syncmesh/engine` | `CompactionRefused` | class | `class CompactionRefused extends TaggedError("CompactionRefused")<{ message: string }>` | Nothing persists state, so the log is its only copy and nothing may be removed from it. | `packages/engine/src/errors.ts:20` |
| `@syncmesh/engine` | `EmptyMutation` | class | `class EmptyMutation extends TaggedError("EmptyMutation")<{ procedure: Procedure; message: string; }>` | _Tagged error value `EmptyMutation`._ | `packages/engine/src/errors.ts:9` |
| `@syncmesh/engine` | `GrantDeviceMismatch` | class | `class GrantDeviceMismatch extends TaggedError("GrantDeviceMismatch")<{ peer: PeerId; device: PeerId; message: string; }>` | _Tagged error value `GrantDeviceMismatch`._ | `packages/engine/src/errors.ts:40` |
| `@syncmesh/engine` | `GrantStale` | class | `class GrantStale extends TaggedError("GrantStale")<{ peer: PeerId; expiresAt: string; message: string; }>` | The grant is unexpired but too old for the instance being written to, which set a grace window (RFC-0016). | `packages/engine/src/errors.ts:55` |
| `@syncmesh/engine` | `LinkRefused` | class | `class LinkRefused extends TaggedError("LinkRefused")<{ /** The row it was filed under: 'instance:device'. */ key: string; rung: LinkRung; message: string; }>` | A '_links' row nobody should fold, and the rung that says why (D21). | `packages/engine/src/errors.ts:68` |
| `@syncmesh/engine` | `ListenerFailure` | class | `class ListenerFailure extends TaggedError("ListenerFailure")<{ hook: "onFoldBatch" \| "onOutbound" \| "onAcknowledge"; message: string; cause: unknown; }>` | _Tagged error value `ListenerFailure`._ | `packages/engine/src/errors.ts:22` |
| `@syncmesh/engine` | `LocalOnly` | class | `class LocalOnly extends TaggedError("LocalOnly")<{ table: string; message: string }>` | _Tagged error value `LocalOnly`._ | `packages/engine/src/errors.ts:95` |
| `@syncmesh/engine` | `NoGrant` | class | `class NoGrant extends TaggedError("NoGrant")<{ peer: PeerId; message: string }>` | _Tagged error value `NoGrant`._ | `packages/engine/src/errors.ts:39` |
| `@syncmesh/engine` | `PartitionNotGranted` | class | `class PartitionNotGranted extends TaggedError("PartitionNotGranted")<{ table: string; partition: string; message: string; }>` | _Tagged error value `PartitionNotGranted`._ | `packages/engine/src/errors.ts:85` |
| `@syncmesh/engine` | `PolicyDenied` | class | `class PolicyDenied extends TaggedError("PolicyDenied")<{ table: string; key: string; op: string; message: string; }>` | _Tagged error value `PolicyDenied`._ | `packages/engine/src/errors.ts:106` |
| `@syncmesh/engine` | `ReadOnlyPartition` | class | `class ReadOnlyPartition extends TaggedError("ReadOnlyPartition")<{ table: string; message: string; }>` | _Tagged error value `ReadOnlyPartition`._ | `packages/engine/src/errors.ts:96` |
| `@syncmesh/engine` | `SchemaViolation` | class | `class SchemaViolation extends TaggedError("SchemaViolation")<{ table: string; key: string; cause: RowError; message: string; }>` | _Tagged error value `SchemaViolation`._ | `packages/engine/src/errors.ts:100` |
| `@syncmesh/engine` | `UnknownChangeKind` | class | `class UnknownChangeKind extends TaggedError("UnknownChangeKind")<{ table: string; kind: string; message: string; }>` | A change kind the kernel here has no fold for — a newer build's change arriving at an older one (D13). | `packages/engine/src/errors.ts:80` |
| `@syncmesh/engine` | `UnknownTable` | class | `class UnknownTable extends TaggedError("UnknownTable")<{ table: string; message: string }>` | _Tagged error value `UnknownTable`._ | `packages/engine/src/errors.ts:74` |
| `@syncmesh/engine` | `WrongPartition` | class | `class WrongPartition extends TaggedError("WrongPartition")<{ table: string; expected: string; message: string; }>` | _Tagged error value `WrongPartition`._ | `packages/engine/src/errors.ts:90` |
| `@syncmesh/engine` | `checkColumns` | function | `(table: Table<Readonly<Record<string, AnyColumn>>, string>, change: Change): Result<void, ValidationError>` | A change against the table it names: a kind this build can fold, and cells that pass the columns it knows about. | `packages/engine/src/columns.ts:41` |
| `@syncmesh/engine` | `foldable` | const | `(change: Change): change is FoldableChange` | Whether this build can fold the change — and, because it narrows, the only way to reach the fields a fold reads. | `packages/engine/src/columns.ts:15` |
| `@syncmesh/engine` | `unfoldableKind` | const | `(change: Change): string \| undefined` | The kind of a change this build has no fold for, or 'undefined' when it can take it. | `packages/engine/src/columns.ts:22` |
| `@syncmesh/engine` | `EngineError` | type | `type EngineError = ListenerFailure \| StoreFailure \| QuarantineEvicted \| UnreadableEvent;` | Reported through 'onError': a listener threw, the state cache refused a commit, or the quarantine dropped an event it was holdi... | `packages/engine/src/errors.ts:37` |
| `@syncmesh/engine` | `LinkRung` | type | `type LinkRung = "key" \| "isolation" \| "author" \| "monotonic" \| "columns" \| "signature";` | Which of 'checkLink''s rungs a '_links' row failed; the cheap ones run before the signature. | `packages/engine/src/errors.ts:61` |
| `@syncmesh/engine` | `MutateError` | type | `type MutateError = EmptyMutation \| ValidationError \| StoreFailure;` | _Type alias (see signature)._ | `packages/engine/src/errors.ts:28` |
| `@syncmesh/engine` | `RevertError` | type | `type RevertError = CannotRevert \| MutateError;` | _Type alias (see signature)._ | `packages/engine/src/errors.ts:30` |
| `@syncmesh/engine` | `ValidationError` | type | `type ValidationError = \| NoGrant \| LinkRefused \| UnknownChangeKind \| GrantDeviceMismatch \| GrantRevoked \| GrantStale \| UnknownTable \| PartitionNotGranted \| WrongPartition \| LocalOnly \| ReadOnlyPart...` | Why an event is refused, in ladder order: grant → device → revocation → grace → partition → schema → policy; a reserved row als... | `packages/engine/src/errors.ts:114` |
| `@syncmesh/engine` | `Hub` | interface | `interface Hub<T>` | _Interface; fields at source._ | `packages/engine/src/listeners.ts:3` |
| `@syncmesh/engine` | `Unsubscribe` | type | `type Unsubscribe = () => void;` | _Type alias (see signature)._ | `packages/engine/src/listeners.ts:1` |
| `@syncmesh/engine` | `createHub` | function | `<T>(onThrow?: ((cause: unknown) => void) \| undefined): Hub<T>` | _Factory._ | `packages/engine/src/listeners.ts:9` |
| `@syncmesh/engine` | `Ahead` | type | `type Ahead = ReadonlyMap<PeerId, readonly SeqNum[]>;` | Per author, the sequence numbers a peer holds *above* its cursor — the far side of a gap. | `packages/engine/src/sync.ts:19` |
| `@syncmesh/engine` | `Coverage` | interface | `interface Coverage` | Cursors per scope: what a state has folded, or what a log has compacted below. | `packages/engine/src/sync.ts:54` |
| `@syncmesh/engine` | `Cursors` | type | `type Cursors = ReadonlyMap<PeerId, SeqNum>;` | Per author, the highest sequence number below which a peer holds **every** event — the contiguous half of D13's '{ contiguous, ... | `packages/engine/src/sync.ts:12` |
| `@syncmesh/engine` | `SyncDoc` | interface | `interface SyncDoc` | A snapshot of the local log the pure steps read from: no I/O, no clock. | `packages/engine/src/sync.ts:94` |
| `@syncmesh/engine` | `SyncMessage` | type | `type SyncMessage = \| { readonly kind: "cursors"; readonly cursors: Cursors; readonly ahead?: Ahead } \| { readonly kind: "events"; readonly events: readonly StoredEvent[]; readonly cursors: Cursors;...` | _Type alias (see signature)._ | `packages/engine/src/sync.ts:84` |
| `@syncmesh/engine` | `SyncState` | interface | `interface SyncState` | What one side remembers about the other between messages; a received message replaces it whole. | `packages/engine/src/sync.ts:72` |
| `@syncmesh/engine` | `EMPTY_COVERAGE` | const | `Coverage` | _Constant / helper (see signature)._ | `packages/engine/src/sync.ts:69` |
| `@syncmesh/engine` | `coversCursors` | function | `(have: Cursors, want: Cursors): boolean` | Whether 'have' covers everything in 'want'. | `packages/engine/src/sync.ts:171` |
| `@syncmesh/engine` | `generateSyncMessage` | function | `(state: SyncState, doc: SyncDoc): readonly [SyncState, SyncMessage \| undefined]` | Decides what to send next, or nothing: our cursors first, the events the other side lacks, and a fresh 'cursors' whenever ours ... | `packages/engine/src/sync.ts:120` |
| `@syncmesh/engine` | `heldAhead` | const | `(ahead: Ahead \| undefined, entry: SignedEvent): boolean` | Whether they told us they already hold this event past a gap of their own. | `packages/engine/src/sync.ts:104` |
| `@syncmesh/engine` | `initialSyncState` | const | `SyncState` | _Constant / helper (see signature)._ | `packages/engine/src/sync.ts:101` |
| `@syncmesh/engine` | `mergeAhead` | const | `(a: Ahead, b: Ahead): Ahead` | Both halves of what a device holds above its cursors — folded past a gap, and parked below one. | `packages/engine/src/sync.ts:26` |
| `@syncmesh/engine` | `receiveSyncMessage` | function | `(state: SyncState, message: SyncMessage): readonly [SyncState, readonly SignedEvent[]]` | Absorbs a message: learns the other side's cursors, clears 'inFlight', and returns the events to fold. | `packages/engine/src/sync.ts:160` |
| `@syncmesh/engine` | `sameAhead` | const | `(a: Ahead, b: Ahead): boolean` | Whether two peers hold the same events *above* their cursors. | `packages/engine/src/sync.ts:44` |
| `@syncmesh/engine` | `Link` | interface | `interface Link` | _Interface; fields at source._ | `packages/engine/src/link.ts:23` |
| `@syncmesh/engine` | `createLink` | function | `(a: Engine, b: Engine, options?: LinkOptions): Link` | Two engines in one process: live forwarding while online, cursor-driven catch-up on demand. | `packages/engine/src/link.ts:36` |
| `@syncmesh/engine` | `TelemetryEvent` | type | `type TelemetryEvent = EngineTelemetry \| MeshTelemetry \| RelayTelemetry;` | One event from one layer, discriminated by a 'type' whose prefix names the layer that emitted it (D17). | `packages/engine/src/telemetry.ts:108` |
| `@syncmesh/engine` | `TelemetryListener` | type | `type TelemetryListener = (event: TelemetryEvent) => void;` | _Type alias (see signature)._ | `packages/engine/src/telemetry.ts:110` |
| `@syncmesh/engine` | `timed` | function | `<T>(block: () => Promise<T>): Promise<readonly [T, Duration]> \| <T>(block: () => T): readonly [T, Duration]` | Runs 'block' and reports how long it took. | `packages/engine/src/telemetry.ts:117` |
| `@syncmesh/engine` | `ProbeEvent` | type | `type ProbeEvent = Pick<SyncEvent, "peerId" \| "partition" \| "changes" \| "local"> & { readonly hlc?: Hlc; };` | The event before it has a sequence number: everything validation reads. | `packages/engine/src/validate.ts:51` |
| `@syncmesh/engine` | `RowLookup` | type | `type RowLookup = (table: TableName, key: RowKey) => Row \| undefined;` | The row a change applies to, as the device holds it; 'undefined' when absent. | `packages/engine/src/validate.ts:56` |
| `@syncmesh/engine` | `StateLookup` | interface | `interface StateLookup` | What the device holds about the rows an event touches. | `packages/engine/src/validate.ts:59` |
| `@syncmesh/engine` | `Validator` | interface | `interface Validator` | _Interface; fields at source._ | `packages/engine/src/validate.ts:93` |
| `@syncmesh/engine` | `ValidatorOptions` | interface | `interface ValidatorOptions` | _Interface; fields at source._ | `packages/engine/src/validate.ts:75` |
| `@syncmesh/engine` | `ValidatorSchema` | interface | `interface ValidatorSchema` | What validation needs from a schema, structurally, so any concrete 'Schema<P, R, C>' fits. | `packages/engine/src/validate.ts:34` |
| `@syncmesh/engine` | `createValidator` | function | `(options: ValidatorOptions): Validator` | _Factory._ | `packages/engine/src/validate.ts:100` |
| `@syncmesh/engine` | `policyContext` | function | `(principal: Principal, roles: readonly string[], row: Row \| undefined, patch: Row \| undefined): PolicyContext` | _See signature._ | `packages/engine/src/validate.ts:303` |
| `@syncmesh/engine` | `Author` | type | `type Author = Principal & { readonly partitions?: readonly PartitionKey[] };` | A principal as 'checkAuthor' resolved it, with the partitions it is confined to when whatever vouched for it named any. | `packages/engine/src/validate.ts:301` |
| `@syncmesh/engine` | `PolicySource` | interface | `interface PolicySource` | Where the rules that actually bind are found: the instance whose '_policy' row governs the question, and the rows this device h... | `packages/engine/src/can.ts:17` |
| `@syncmesh/engine` | `can` | function | `(schema: ValidatorSchema, principal: Principal \| undefined, what: '${string}.${string}', row?: Row \| undefined, patch?: Row \| undefined, source?: PolicySource \| undefined): boolean` | The UI's question, answered by the same rule the receivers enforce: '"table.op"' against a row, for a principal — the device's ... | `packages/engine/src/can.ts:29` |
| `@syncmesh/engine` | `Installed` | interface | `interface Installed` | What 'installSnapshot' did, for a caller that wants to say so. | `packages/engine/src/snapshot.ts:33` |
| `@syncmesh/engine` | `Snapshot` | interface | `interface Snapshot` | State instead of history (RFC-0019). | `packages/engine/src/snapshot.ts:20` |
| `@syncmesh/engine` | `SnapshotOptions` | interface | `interface SnapshotOptions` | _Interface; fields at source._ | `packages/engine/src/snapshot.ts:39` |
| `@syncmesh/engine` | `SnapshotRow` | type | `type SnapshotRow = KeyedRecord;` | One addressed row of a snapshot — the kernel's {@link KeyedRecord}, under the name this uses. | `packages/engine/src/snapshot.ts:30` |
| `@syncmesh/engine` | `installSnapshot` | function | `(deps: InstallDeps, snapshot: Snapshot): Promise<Installed>` | Merges a snapshot's rows and, only then, adopts the coverage they stand for. | `packages/engine/src/snapshot.ts:86` |
| `@syncmesh/engine` | `partitionsIn` | const | `(snapshot: Snapshot): readonly PartitionKey[]` | The instances a snapshot's rows actually came from — what a receiver checks its own pin against. | `packages/engine/src/snapshot.ts:118` |
| `@syncmesh/engine` | `snapshotOf` | function | `(state: State, coverage: Coverage, options?: SnapshotOptions): Snapshot` | The rows a peer holds, as one transferable value. | `packages/engine/src/snapshot.ts:51` |
| `@syncmesh/engine` | `ChunkDeps` | interface | `interface ChunkDeps` | _Interface; fields at source._ | `packages/engine/src/feed.ts:87` |
| `@syncmesh/engine` | `FeedApi` | interface | `interface FeedApi` | What an engine offers for taking a run at a time rather than an event at a time (RFC-0019). | `packages/engine/src/feed.ts:159` |
| `@syncmesh/engine` | `FeedState` | interface | `interface FeedState` | What a device knows about one author's chain: where it is, and the best certificate it holds. | `packages/engine/src/feed.ts:33` |
| `@syncmesh/engine` | `FeedTracker` | interface | `interface FeedTracker` | _Interface; fields at source._ | `packages/engine/src/feed.ts:38` |
| `@syncmesh/engine` | `chunkSince` | function | `(deps: ChunkDeps, peer: PeerId, from: SeqNum): Promise<Result<FeedChunk \| undefined, StoreFailure>>` | One author's events above 'from', with the certificate that covers where they end — a run any receiver on the same chain can ta... | `packages/engine/src/feed.ts:103` |
| `@syncmesh/engine` | `createFeedPath` | const | `(deps: ChunkDeps): FeedApi` | Both halves against one engine's log, so 'createEngine' states the wiring once. | `packages/engine/src/feed.ts:179` |
| `@syncmesh/engine` | `receiveChunk` | function | `(deps: ChunkDeps, chunk: FeedChunk): Promise<Result<ReceiveReport, BrokenFeed \| StoreFailure>>` | A run, verified once and then handed to the ordinary receive path. | `packages/engine/src/feed.ts:128` |
| `@syncmesh/engine` | `trackFeeds` | function | `(): FeedTracker` | Heads live in memory. | `packages/engine/src/feed.ts:66` |
| `@syncmesh/engine` | `Interest` | interface | `interface Interest` | What a device wants, so a sender can drop the rest before it becomes bytes. | `packages/engine/src/interest.ts:15` |
| `@syncmesh/engine` | `EVERYTHING` | const | `Interest` | An interest with nothing in it: the sender filters nothing, which is the old behaviour exactly. | `packages/engine/src/interest.ts:25` |
| `@syncmesh/engine` | `interestFrom` | const | `(text: string \| undefined): Interest \| undefined` | The interest some text carried, or 'undefined' for text that named none. | `packages/engine/src/interest.ts:40` |
| `@syncmesh/engine` | `interestKey` | function | `(interest: Interest): string` | A stable identity for an interest, so two devices asking the same thing are one subscription and a relay can tell "the same aga... | `packages/engine/src/interest.ts:140` |
| `@syncmesh/engine` | `interestText` | const | `(interest: Interest \| undefined): string` | An interest as wire text. | `packages/engine/src/interest.ts:32` |
| `@syncmesh/engine` | `matchesInterest` | function | `(interest: Interest, event: SyncEvent): boolean` | Whether this event is worth sending. | `packages/engine/src/interest.ts:118` |
| `@syncmesh/engine` | `narrows` | function | `(next: Interest \| undefined, previous: Interest \| undefined): boolean` | Whether 'next' provably admits nothing 'previous' did not — the test that lets a device keep a scoped cursor through an interes... | `packages/engine/src/interest.ts:160` |
| `@syncmesh/engine` | `predicateColumns` | function | `(node: PolicyNode, into?: Set<string>): ReadonlySet<string>` | Every column a predicate names, so a change that touches one can be recognised as relevant. | `packages/engine/src/interest.ts:73` |
| `@syncmesh/engine` | `rowsIn` | function | `(record: RowRecord, interest: Interest \| undefined): boolean` | Whether one stored row falls inside an interest — the same narrowings the wire filter applies to events, asked of state instead. | `packages/engine/src/interest.ts:60` |
| `@syncmesh/engine` | `AccountLink` | interface | `interface AccountLink` | What one link records: which account claims which device, in which instance, from when. | `packages/engine/src/accounts.ts:79` |
| `@syncmesh/engine` | `Dispute` | interface | `interface Dispute` | A link and a grant that name different accounts for one device. | `packages/engine/src/accounts.ts:209` |
| `@syncmesh/engine` | `LinkRow` | interface | `interface LinkRow` | A link as a reader sees it; 'linked' is false once an unlink has superseded it. | `packages/engine/src/accounts.ts:185` |
| `@syncmesh/engine` | `disputes` | function | `(engine: Engine, grantFor: (peer: PeerId) => Grant \| undefined): readonly Dispute[]` | Links contradicted by a grant, reported rather than resolved (D21). | `packages/engine/src/accounts.ts:227` |
| `@syncmesh/engine` | `linkDevice` | function | `(engine: Engine, link: AccountLink): Promise<Result<SyncEvent, MutateError>>` | Binds a device to an account in one instance, as a signed row every peer folds. | `packages/engine/src/accounts.ts:99` |
| `@syncmesh/engine` | `linkKey` | const | `(partition: PartitionKey, device: PeerId, core: Uint8Array): RowKey` | The key a link is filed under: the instance, the device, and the digest of the signed core. | `packages/engine/src/accounts.ts:64` |
| `@syncmesh/engine` | `linkedAuthor` | function | `(event: ProbeEvent, state: StateLookup): Author \| undefined` | The account this device answers to in this instance, when a link says so and the row's own bytes still agree. | `packages/engine/src/accounts.ts:303` |
| `@syncmesh/engine` | `links` | function | `(engine: Engine): readonly LinkRow[]` | Every link this device holds for the instances it syncs, oldest first. | `packages/engine/src/accounts.ts:194` |
| `@syncmesh/engine` | `unlinkDevice` | function | `(engine: Engine, link: AccountLink): Promise<Result<SyncEvent, MutateError>>` | Ends a link, as the same kind of row. | `packages/engine/src/accounts.ts:113` |
| `@syncmesh/engine` | `Correction` | interface | `interface Correction` | What one correction records: the event it overrules, the row it fixes, and why. | `packages/engine/src/authority.ts:111` |
| `@syncmesh/engine` | `CorrectionRow` | interface | `interface CorrectionRow` | A correction as a reader sees it. | `packages/engine/src/authority.ts:257` |
| `@syncmesh/engine` | `ReservedAuthorClass` | type | `type ReservedAuthorClass = "authority" \| "subject";` | _Type alias (see signature)._ | `packages/engine/src/authority.ts:63` |
| `@syncmesh/engine` | `Revocation` | interface | `interface Revocation` | What one revocation records: whose powers were withdrawn, from where, when, and why. | `packages/engine/src/authority.ts:177` |
| `@syncmesh/engine` | `RevocationRow` | interface | `interface RevocationRow` | A revocation as a reader sees it. | `packages/engine/src/authority.ts:221` |
| `@syncmesh/engine` | `RESERVED_AUTHOR_CLASS` | const | `ReadonlyMap<string, ReservedAuthorClass>` | _Constant / helper (see signature)._ | `packages/engine/src/authority.ts:55` |
| `@syncmesh/engine` | `RESERVED_TABLE_NAMES` | const | `ReadonlySet<string>` | Names the reserved tables so a validator can hold each to the rule its author class names. | `packages/engine/src/authority.ts:66` |
| `@syncmesh/engine` | `correct` | function | `(engine: Engine, correction: Correction, fix: (tx: Tx) => void): Promise<Result<SyncEvent, MutateError>>` | The authority's answer to a write it will not accept. | `packages/engine/src/authority.ts:134` |
| `@syncmesh/engine` | `corrections` | function | `(engine: Engine): readonly CorrectionRow[]` | Every correction this device holds, oldest key first; 'forEvent' narrows to one overruled write. | `packages/engine/src/authority.ts:281` |
| `@syncmesh/engine` | `revocationKey` | const | `(partition: PartitionKey, device: PeerId): RowKey` | The key a revocation is filed under. | `packages/engine/src/authority.ts:174` |
| `@syncmesh/engine` | `revocations` | function | `(engine: Engine): readonly RevocationRow[]` | Every revocation this device holds for the instances it syncs, oldest first. | `packages/engine/src/authority.ts:243` |
| `@syncmesh/engine` | `revokedAt` | function | `(engine: Engine, partition: PartitionKey, device: PeerId): Instant \| undefined` | When this device's powers were withdrawn in one instance, if they were — the same row the validator's rung reads, for a caller ... | `packages/engine/src/authority.ts:232` |
| `@syncmesh/engine` | `revokeDevice` | function | `(engine: Engine, revocation: Revocation): Promise<Result<SyncEvent, MutateError>>` | Withdraws a device's powers in one instance, as a signed row every peer folds. | `packages/engine/src/authority.ts:203` |
| `@syncmesh/engine` | `setPolicy` | function | `(engine: Engine, partition: PartitionKey, doc: Readonly<Record<string, AllowBlock>>, options?: { readonly version?: number \| undefined; readonly grace?: Duration \| undefined; }): Promise<Result<Syn...` | Publishes the rules for one instance as data, so a permission change deploys by sync rather than by app release. | `packages/engine/src/authority.ts:83` |
| `@syncmesh/engine` | `RepairApi` | interface | `interface RepairApi` | What an engine offers for divergence (RFC-0014): fingerprints out, records in. | `packages/engine/src/digest.ts:110` |
| `@syncmesh/engine` | `RepairRow` | interface | `interface RepairRow` | One row and what it is, as the two sides of a repair hand it over. | `packages/engine/src/digest.ts:100` |
| `@syncmesh/engine` | `TableDigests` | type | `type TableDigests = ReadonlyMap<TableName, bigint>;` | One table's digest, and the digest of every table, as the fingerprints a peer compares. | `packages/engine/src/digest.ts:48` |
| `@syncmesh/engine` | `divergentRows` | function | `(ours: ReadonlyMap<RowKey, bigint>, theirs: ReadonlyMap<RowKey, bigint>): readonly RowKey[]` | The keys in one table whose digests differ — what 'rowRecords' is then asked for. | `packages/engine/src/digest.ts:91` |
| `@syncmesh/engine` | `divergentTables` | function | `(ours: TableDigests, theirs: TableDigests): readonly TableName[]` | The tables whose digests differ — including one present on only one side. | `packages/engine/src/digest.ts:85` |
| `@syncmesh/engine` | `rowDigest` | function | `(record: RowRecord): bigint` | A row's contribution: the first 8 bytes of the hash of its canonical record encoding. | `packages/engine/src/digest.ts:34` |
| `@syncmesh/engine` | `rowDigests` | function | `(state: State, table: TableName, interest?: Interest \| undefined): ReadonlyMap<RowKey, bigint>` | Every row's digest in one table, keyed — what narrows a divergent table to divergent rows. | `packages/engine/src/digest.ts:70` |
| `@syncmesh/engine` | `tableDigests` | function | `(state: State, interest?: Interest \| undefined): TableDigests` | Per table, the sum of its rows' digests — over the slice an interest names, when one is given. | `packages/engine/src/digest.ts:58` |
| `@syncmesh/engine` | `SuiteCase` | interface | `interface SuiteCase` | One named case of a shipped suite, runnable by any test runner: 'for (const c of cases) test(c.name, c.run)'. | `packages/engine/src/suite.ts:7` |
| `@syncmesh/engine` | `SuiteFailure` | class | `class SuiteFailure extends Error` | An expectation of a shipped conformance suite (driver tests, transport tests) that did not hold. | `packages/engine/src/suite.ts:4` |
| `@syncmesh/engine` | `check` | function | `(condition: boolean, message: string): asserts condition` | _See signature._ | `packages/engine/src/suite.ts:12` |
| `@syncmesh/engine` | `equal` | function | `(actual: Comparable, expected: Comparable, label: string): void` | _See signature._ | `packages/engine/src/suite.ts:35` |
| `@syncmesh/engine` | `graceMillis` | function | `(partition: PartitionKey \| undefined, rows: RowLookup): number \| undefined` | How long before 'expiresAt' this instance stops trusting a cached grant, in milliseconds; 'undefined' where it has said nothing... | `packages/engine/src/rules.ts:36` |
| `@syncmesh/engine` | `Principal` | type | `type Principal = Pick<Grant, "account" \| "role" \| "claims">;` | Who a rule is evaluated for: what a grant says about its holder, or an actor a server vouches for. | `packages/engine/src/validate.ts:294` |
| `@syncmesh/storage` | `PostgresDriver` | type | `type PostgresDriver = SqlDriver & { readonly dialect: "postgres" };` | A driver over Postgres: the app's own database on the server, log and state alongside its tables. | `packages/storage/src/driver.ts:30` |
| `@syncmesh/storage` | `SqlDialect` | type | `type SqlDialect = "sqlite" \| "postgres";` | _Type alias (see signature)._ | `packages/storage/src/driver.ts:7` |
| `@syncmesh/storage` | `SqlDriver` | interface | `interface SqlDriver` | The calls a database binding must expose; every statement lives above it, so a driver never sees SQL of its own. | `packages/storage/src/driver.ts:14` |
| `@syncmesh/storage` | `SqlRow` | type | `type SqlRow = readonly SqlValue[];` | One result row as positional values, in 'SELECT' order. | `packages/storage/src/driver.ts:5` |
| `@syncmesh/storage` | `SqlValue` | type | `type SqlValue = string \| number \| bigint \| boolean \| Uint8Array \| Date \| null;` | A value a SQL binding can take or return; booleans and dates only where the dialect has them. | `packages/storage/src/driver.ts:2` |
| `@syncmesh/storage` | `SqliteDriver` | type | `type SqliteDriver = SqlDriver & { readonly dialect?: "sqlite" };` | A driver over SQLite: the device's database, where capture and the app's tables also live. | `packages/storage/src/driver.ts:27` |
| `@syncmesh/storage` | `BoundSqlValue` | type | `type BoundSqlValue = string \| number \| bigint \| Uint8Array \| null;` | What a binding receives once {@link bindSqlite} has run: SQLite's own storage classes, with no boolean and no 'Date' left in them. | `packages/storage/src/sqlite-driver.ts:7` |
| `@syncmesh/storage` | `SqliteBinding` | interface | `interface SqliteBinding` | The four calls a synchronous SQLite binding exposes. | `packages/storage/src/sqlite-driver.ts:21` |
| `@syncmesh/storage` | `bindSqlite` | const | `(params: readonly SqlValue[]): readonly BoundSqlValue[]` | SQLite has no boolean and no date type; both bind as the integers the SQLite dialect writes and reads back. | `packages/storage/src/sqlite-driver.ts:13` |
| `@syncmesh/storage` | `sqliteDriver` | function | `(binding: SqliteBinding): SqliteDriver` | A {@link SqliteDriver} over a binding, so 'node:sqlite', 'bun:sqlite', 'expo-sqlite' and anything else differ only in how they ... | `packages/storage/src/sqlite-driver.ts:50` |
| `@syncmesh/storage` | `sqlEventStore` | function | `(driver: SqlDriver, options?: SqlEventStoreOptions): Promise<Result<EventStore, StoreFailure>>` | _See signature._ | `packages/storage/src/event-store.ts:82` |
| `@syncmesh/storage` | `sqliteEventStore` | const | `(driver: SqlDriver, options?: SqlEventStoreOptions): Promise<Result<EventStore, StoreFailure>>` | 'sqlEventStore' under its SQLite-era name; the store speaks whatever dialect the driver has. | `packages/storage/src/event-store.ts:172` |
| `@syncmesh/storage` | `SqlEventStoreOptions` | interface | `interface SqlEventStoreOptions` | Opens the event log in the database behind 'driver', creating or migrating its tables in the driver's dialect — 'events' on a d... | `packages/storage/src/event-store.ts:74` |
| `@syncmesh/storage` | `LogCorrupt` | class | `class LogCorrupt extends TaggedError("LogCorrupt")<{ message: string }>` | The persisted log did not decode. | `packages/storage/src/local-log.ts:37` |
| `@syncmesh/storage` | `LocalStorageEventStoreOptions` | interface | `interface LocalStorageEventStoreOptions` | _Interface; fields at source._ | `packages/storage/src/local-storage.ts:19` |
| `@syncmesh/storage` | `LocalStorageLike` | interface | `interface LocalStorageLike` | The 'Storage' calls this store makes — a browser's 'localStorage', or anything of that shape. | `packages/storage/src/local-storage.ts:14` |
| `@syncmesh/storage` | `OpenedLocalLog` | interface | `interface OpenedLocalLog` | A working store, and what was lost opening it. | `packages/storage/src/local-storage.ts:27` |
| `@syncmesh/storage` | `localStorageEventStore` | function | `(options?: LocalStorageEventStoreOptions): Promise<Result<OpenedLocalLog, StoreFailure>>` | Opens the event log 'localStorage' holds under 'name' — the store for a browser with no SQLite. | `packages/storage/src/local-storage.ts:218` |
| `@syncmesh/storage` | `sqlStateStore` | function | `(driver: SqlDriver, options?: SqlStateStoreOptions): Promise<Result<StateStore, StoreFailure>>` | Opens the persisted state in the database behind 'driver'; shares it with 'sqlEventStore'. | `packages/storage/src/state-store.ts:43` |
| `@syncmesh/storage` | `sqliteStateStore` | const | `(driver: SqlDriver, options?: SqlStateStoreOptions): Promise<Result<StateStore, StoreFailure>>` | 'sqlStateStore' under its SQLite-era name; the store speaks whatever dialect the driver has. | `packages/storage/src/state-store.ts:110` |
| `@syncmesh/storage` | `SqlStateStoreOptions` | interface | `interface SqlStateStoreOptions` | _Interface; fields at source._ | `packages/storage/src/state-store.ts:27` |
| `@syncmesh/storage` | `SqliteStateStoreOptions` | type | `type SqliteStateStoreOptions = SqlStateStoreOptions;` | _Type alias (see signature)._ | `packages/storage/src/state-store.ts:111` |
| `@syncmesh/storage` | `MalformedRecord` | class | `class MalformedRecord extends TaggedError("MalformedRecord")<{ message: string }>` | _Tagged error value `MalformedRecord`._ | `packages/wire/src/record-codec.ts:14` |
| `@syncmesh/storage` | `decodeRecord` | function | `(bytes: Uint8Array): Result<RowRecord, MalformedRecord>` | _Codec._ | `packages/wire/src/record-codec.ts:42` |
| `@syncmesh/storage` | `encodeRecord` | function | `(record: RowRecord): Uint8Array` | '[cells[[column, value, stamp]], writeStamp \| null, deleteStamp \| null, partition \| null]', stamps as '[ms, logical, peer]'. | `packages/wire/src/record-codec.ts:28` |
| `@syncmesh/storage` | `GrantStore` | interface | `interface GrantStore` | Where a device keeps the grants it has been told about, so a restart does not lose them. | `packages/storage/src/grant-store.ts:24` |
| `@syncmesh/storage` | `memoryGrantStore` | function | `(): GrantStore` | A store that lives as long as the process — what tests run against, and a mesh with no database. | `packages/storage/src/grant-store.ts:33` |
| `@syncmesh/storage` | `sqlGrantStore` | function | `(driver: SqlDriver): Promise<Result<GrantStore, StoreFailure>>` | The grants in the database the rest of the mesh already uses. | `packages/storage/src/grant-store.ts:44` |
| `@syncmesh/storage` | `OpenStoresOptions` | interface | `interface OpenStoresOptions` | _Interface; fields at source._ | `packages/storage/src/open-stores.ts:36` |
| `@syncmesh/storage` | `ScopedStoreSet` | interface | `interface ScopedStoreSet` | One engine's worth of storage per scope, opened on demand and closed one at a time. | `packages/storage/src/open-stores.ts:106` |
| `@syncmesh/storage` | `ScopedStores` | interface | `interface ScopedStores` | The log and the state as one transaction sees them: what 'Stores.atomic' hands its callback. | `packages/storage/src/open-stores.ts:17` |
| `@syncmesh/storage` | `ScopedStoresOptions` | interface | `interface ScopedStoresOptions` | _Interface; fields at source._ | `packages/storage/src/open-stores.ts:97` |
| `@syncmesh/storage` | `StoreScope` | type | `type StoreScope = PartitionKey \| "user";` | Where one slice of a device's data lives (D07): a top-level partition instance with its own database, or '"user"' for the accou... | `packages/storage/src/open-stores.ts:83` |
| `@syncmesh/storage` | `Stores` | interface | `interface Stores` | The event log and the persisted state over one database, closed together. | `packages/storage/src/open-stores.ts:23` |
| `@syncmesh/storage` | `openStores` | function | `(driver: SqlDriver, options?: OpenStoresOptions): Promise<Result<Stores, StoreFailure>>` | _See signature._ | `packages/storage/src/open-stores.ts:46` |
| `@syncmesh/storage` | `scopedStores` | function | `(options: ScopedStoresOptions): ScopedStoreSet` | Stores keyed by scope, so a cross-tenant read cannot be expressed: there is no query that spans two, because there is no connec... | `packages/storage/src/open-stores.ts:125` |
| `@syncmesh/storage` | `storeNameFor` | const | `(scope: StoreScope): string` | The name a scope's database takes, and the room a transport qualifies with it. | `packages/storage/src/open-stores.ts:91` |
| `@syncmesh/storage` | `CaptureOptions` | interface | `interface CaptureOptions<E>` | _Interface; fields at source._ | `packages/storage/src/capture.ts:138` |
| `@syncmesh/storage` | `captureChanges` | function | `<E = never>(driver: SqlDriver, tables: readonly Table<Readonly<Record<string, AnyColumn>>, string>[], fn: () => Promise<void>, options?: CaptureOptions<E>): Promise<Result<readonly Change[], StoreF...` | Runs 'fn' — the app's own SQL, through any ORM — in one transaction with capture armed, and returns what it changed as kernel c... | `packages/storage/src/capture.ts:165` |
| `@syncmesh/storage` | `captureDdl` | const | `(tables: readonly Table<Readonly<Record<string, AnyColumn>>, string>[], driver?: SqlDriver): readonly string[]` | The log and the triggers in the driver's dialect; see 'CaptureSql'. | `packages/storage/src/capture.ts:32` |
| `@syncmesh/storage` | `installCapture` | function | `(driver: SqlDriver, tables: readonly Table<Readonly<Record<string, AnyColumn>>, string>[]): Promise<Result<void, StoreFailure>>` | Creates the tables (a no-op where they exist) and installs capture on them; idempotent. | `packages/storage/src/capture.ts:38` |
| `@syncmesh/storage` | `tableDdl` | const | `(table: Table<Readonly<Record<string, AnyColumn>>, string>, driver?: SqlDriver): string` | 'CREATE TABLE' for a synced table in the driver's dialect: one column per schema column, plus '_partition', only the key constr... | `packages/storage/src/capture.ts:26` |
| `@syncmesh/storage` | `Projection` | interface | `interface Projection` | What the fold writes into the app's tables: the state store's projection, applied inside its own commit. | `packages/storage/src/projection.ts:16` |
| `@syncmesh/storage` | `ProjectionOptions` | interface | `interface ProjectionOptions` | _Interface; fields at source._ | `packages/storage/src/projection.ts:21` |
| `@syncmesh/storage` | `tablesProjection` | function | `(driver: SqlDriver, tables: readonly Table<Readonly<Record<string, AnyColumn>>, string>[], options?: ProjectionOptions): Projection` | The fold's side of the two writers (D20): a visible record is UPSERTed into its table, a tombstoned one deleted, with the captu... | `packages/storage/src/projection.ts:35` |
| `@syncmesh/storage` | `BlobError` | type | `type BlobError = BlobCorrupt \| BlobNotFound \| BlobTimeout;` | _Type alias (see signature)._ | `packages/storage/src/blob.ts:38` |
| `@syncmesh/storage` | `BlobHash` | type | `type BlobHash = Brand<string, "BlobHash">;` | A blob's identity: the lowercase hex sha-256 of its bytes, and nothing else about it. | `packages/storage/src/blob.ts:21` |
| `@syncmesh/storage` | `BlobStore` | interface | `interface BlobStore` | Where bytes live at one hop — a relay's durable home, or a device's evictable cache (D18). | `packages/storage/src/blob.ts:61` |
| `@syncmesh/storage` | `BlobCorrupt` | class | `class BlobCorrupt extends TaggedError("BlobCorrupt")<{ hash: string; message: string; }>` | The bytes do not hash to the name they arrived under — junk trying to squat a hash. | `packages/storage/src/blob.ts:24` |
| `@syncmesh/storage` | `BlobNotFound` | class | `class BlobNotFound extends TaggedError("BlobNotFound")<{ hash: string; message: string; }>` | Nobody reachable holds these bytes. | `packages/storage/src/blob.ts:30` |
| `@syncmesh/storage` | `BlobTimeout` | class | `class BlobTimeout extends TaggedError("BlobTimeout")<{ hash: string; message: string }>` | The fetch outlived its deadline; the reference is still good, the route was not. | `packages/storage/src/blob.ts:36` |
| `@syncmesh/storage` | `hashOf` | const | `(bytes: Uint8Array): BlobHash` | The sha-256 of the bytes, in the wire's lowercase hex — the blob's whole identity. | `packages/storage/src/blob.ts:41` |
| `@syncmesh/storage` | `memoryBlobStore` | function | `(): BlobStore` | A store that lives as long as the process: a device's cache, and what tests run against. | `packages/storage/src/blob.ts:76` |
| `@syncmesh/storage` | `sqlBlobStore` | function | `(driver: SqlDriver): Promise<Result<BlobStore, BlobError>>` | Bytes in the database the rest of the mesh already uses — a relay's durable home, or a device that wants its photos back after ... | `packages/storage/src/blob.ts:104` |
| `@syncmesh/storage` | `verifyBlob` | const | `(hash: BlobHash, bytes: Uint8Array): Result<Uint8Array, BlobCorrupt>` | The bytes back, only if they are the ones the hash names. | `packages/storage/src/blob.ts:50` |
| `@syncmesh/storage` | `Compiled` | interface | `interface Compiled` | A 'read' rule compiled to a SQL predicate over the table's own columns (D20 §2): what 'mesh.as(principal).db' puts under every ... | `packages/storage/src/read-filter.ts:19` |
| `@syncmesh/storage` | `CompileOptions` | interface | `interface CompileOptions` | _Interface; fields at source._ | `packages/storage/src/read-filter.ts:25` |
| `@syncmesh/storage` | `columnScalarKind` | const | `(kind: ColumnKind): ScalarKind \| undefined` | The scalar kind a column's values have in a rule's eyes; a json or blob column is no identity, so nothing matches it. | `packages/storage/src/read-filter.ts:31` |
| `@syncmesh/storage` | `PrincipalStatement` | interface | `interface PrincipalStatement` | _Interface; fields at source._ | `packages/storage/src/rls.ts:242` |
| `@syncmesh/storage` | `RlsOptions` | interface | `interface RlsOptions` | _Interface; fields at source._ | `packages/storage/src/rls.ts:187` |
| `@syncmesh/storage` | `installRls` | function | `(driver: SqlDriver, schema: ValidatorSchema, options?: RlsOptions): Promise<Result<void, StoreFailure>>` | Installs the read policies for every table the manifest syncs; idempotent. | `packages/storage/src/rls.ts:229` |
| `@syncmesh/storage` | `principalSettings` | function | `(principal: Principal \| undefined, options?: { readonly partition?: PartitionKey \| undefined; }): readonly PrincipalStatement[]` | The statements that make a transaction the principal's: 'set_config(…, true)' is transaction- local, so the settings die with C... | `packages/storage/src/rls.ts:252` |
| `@syncmesh/storage` | `rlsDdl` | function | `(table: Table<Readonly<Record<string, AnyColumn>>, string>, ladder: readonly string[], allow: AllowBlock \| undefined, options?: RlsOptions): readonly string[]` | The DDL that puts a table's 'read' rule into the database itself: RLS enabled and forced (so the table's owner is filtered too)... | `packages/storage/src/rls.ts:198` |
| `@syncmesh/storage` | `inTransaction` | const | `<T>(driver: SqlDriver, fn: () => Promise<T>): Promise<T>` | Runs 'fn' in one transaction where the driver offers one, and one at a time per driver: the app's captured transaction and the ... | `packages/storage/src/sql.ts:25` |
| `@syncmesh/storage` | `compileRead` | function | `(table: Table<Readonly<Record<string, AnyColumn>>, string>, ladder: readonly string[], allow: AllowBlock \| undefined, principal: Principal, options?: CompileOptions): Compiled` | _See signature._ | `packages/storage/src/read-filter.ts:63` |
| `@syncmesh/storage` | `TxReceipt` | interface | `interface TxReceipt` | One committed transaction: the event it appended, for 'delivered' and 'revert'. | `packages/storage/src/writer.ts:23` |
| `@syncmesh/storage` | `Write` | type | `type Write = ( label: WriteLabel, fn: () => Promise<void>, options?: WriteOptions, ) => Promise<Result<TxReceipt, WriteError>>;` | _Type alias (see signature)._ | `packages/storage/src/writer.ts:58` |
| `@syncmesh/storage` | `SqlWriteError` | type | `type WriteError = MutateError \| StoreFailure;` | _Type alias (see signature)._ | `packages/storage/src/writer.ts:38` |
| `@syncmesh/storage` | `WriteLabel` | type | `type WriteLabel = string \| ((changes: readonly Change[]) => string);` | The event's procedure label: given, or derived from what the transaction turned out to change. | `packages/storage/src/writer.ts:56` |
| `@syncmesh/storage` | `SqlWriteOptions` | interface | `interface SqlWriteOptions` | D20's write path: the app writes its tables with its own SQL; this turns that transaction into one signed event. | `packages/storage/src/writer.ts:33` |
| `@syncmesh/storage` | `WriterDeps` | interface | `interface WriterDeps` | _Interface; fields at source._ | `packages/storage/src/writer.ts:40` |
| `@syncmesh/storage` | `createWriter` | function | `(deps: WriterDeps): Write` | _Factory._ | `packages/storage/src/writer.ts:77` |
| `@syncmesh/storage/driver-tests` | `storeTests` | function | `(openDriver: OpenDriver): readonly SuiteCase[]` | The log and the state: what any 'SqlDriver' must carry, whatever its dialect — the half of the contract a Postgres adapter proves. | `packages/storage/src/driver-tests/index.ts:29` |
| `@syncmesh/storage/driver-tests` | `captureTests` | function | `(openDriver: OpenDriver): readonly SuiteCase[]` | Change capture and the app's tables: what a driver of any dialect must carry for D20's write path — the fold into real tables, ... | `packages/storage/src/driver-tests/index.ts:42` |
| `@syncmesh/storage/driver-tests` | `driverTests` | function | `(openDriver: OpenDriver): readonly SuiteCase[]` | The contract every 'SqlDriver' must satisfy, as named cases for any test runner: the stores, plus the device-side half — tables... | `packages/storage/src/driver-tests/index.ts:54` |
| `@syncmesh/storage/driver-tests` | `LADDER` | const | `string[]` | _Constant / helper (see signature)._ | `packages/storage/src/driver-tests/read-filter.ts:30` |
| `@syncmesh/storage/driver-tests` | `PRINCIPALS` | const | `readonly (readonly [string, Principal])[]` | _Constant / helper (see signature)._ | `packages/storage/src/driver-tests/read-filter.ts:49` |
| `@syncmesh/storage/driver-tests` | `ROWS` | const | `readonly [{ readonly id: "a"; readonly title: "acct_one"; readonly rank: 1; readonly done: false; }, { readonly id: "b"; readonly title: "acct_one"; readonly rank: 2; readonly done: true; }, { read...` | Rows as the app inserted them; 'title' doubles as the owner column, 'rank' as a site id. | `packages/storage/src/driver-tests/read-filter.ts:34` |
| `@syncmesh/storage/driver-tests` | `RULES` | const | `readonly (readonly [string, AllowBlock])[]` | _Constant / helper (see signature)._ | `packages/storage/src/driver-tests/read-filter.ts:59` |
| `@syncmesh/storage/driver-tests` | `asCells` | const | `(row: { readonly id: "a"; readonly title: "acct_one"; readonly rank: 1; readonly done: false; } \| { readonly id: "b"; readonly title: "acct_one"; readonly rank: 2; readonly done: true; } \| { readon...` | _Constant / helper (see signature)._ | `packages/storage/src/driver-tests/read-filter.ts:41` |
| `@syncmesh/storage/driver-tests` | `COUNTERS` | const | `Table<{ readonly id: Column<number, false, true>; readonly n: Column<number, false, false>; }, "id">` | _Constant / helper (see signature)._ | `packages/storage/src/driver-tests/fixtures.ts:115` |
| `@syncmesh/storage/driver-tests` | `JOBS` | const | `Table<{ readonly id: Column<string, false, true>; readonly title: Column<string, false, false>; readonly hours: Column<number, true, false>; readonly rank: Column<number, false, false>; readonly do...` | A synced table with every column kind once, so each SQL encoding is exercised (capture and projection suites). | `packages/storage/src/driver-tests/fixtures.ts:105` |
| `@syncmesh/storage/driver-tests` | `OpenDriver` | type | `type OpenDriver = (name: string) => Promise<SqlDriver>;` | Opens the database called 'name'; the same name must open the same database again after 'close'. | `packages/storage/src/driver-tests/index.ts:17` |
| `@syncmesh/storage/driver-tests` | `DriverCase` | interface | `interface DriverCase` | One named case of a shipped suite, runnable by any test runner: 'for (const c of cases) test(c.name, c.run)'. | `packages/engine/src/suite.ts:7` |
| `@syncmesh/storage/driver-tests` | `DriverTestFailure` | class | `class DriverTestFailure extends Error` | An expectation of a shipped conformance suite (driver tests, transport tests) that did not hold. | `packages/engine/src/suite.ts:4` |
| `@syncmesh/drizzle` | `meshDrizzle` | function | `<D extends SqlDialect = "sqlite">(options: MeshDrizzleOptions<D>): MeshHandle<D>` | _See signature._ | `packages/drizzle/src/index.ts:57` |
| `@syncmesh/drizzle` | `Live` | interface | `interface Live<T>` | _Interface; fields at source._ | `packages/drizzle/src/live.ts:20` |
| `@syncmesh/drizzle` | `LiveSnapshot` | interface | `interface LiveSnapshot<T>` | What a consumer reads, as one object whose **identity changes only when something changed** — which is what lets 'useSyncExtern... | `packages/drizzle/src/live.ts:13` |
| `@syncmesh/drizzle` | `Runnable` | type | `type Runnable<T> = SQLWrapper & PromiseLike<readonly T[]>;` | What a live query needs from a Drizzle query: its SQL to find the tables, and to be awaited. | `packages/drizzle/src/live.ts:32` |
| `@syncmesh/drizzle` | `replaceEqualDeep` | function | `<T>(a: unknown, b: T): T` | _See signature._ | `packages/drizzle/src/equal.ts:24` |
| `@syncmesh/drizzle` | `CommitHub` | interface | `interface CommitHub` | What a handle offers over its writes' receipts: the event each one became (D26). | `packages/drizzle/src/face.ts:19` |
| `@syncmesh/drizzle` | `SqliteMeshDb` | type | `type SqliteMeshDb = SqliteRemoteDatabase<Record<string, never>>;` | _Type alias (see signature)._ | `packages/drizzle/src/sqlite.ts:14` |
| `@syncmesh/drizzle` | `PostgresMeshDb` | type | `type PostgresMeshDb = PgRemoteDatabase<Record<string, never>>;` | _Type alias (see signature)._ | `packages/drizzle/src/postgres.ts:16` |
| `@syncmesh/drizzle` | `MeshDrizzleOptions` | interface | `interface MeshDrizzleOptions<D extends SqlDialect = "sqlite">` | Drizzle over a mesh (D20). | `packages/drizzle/src/index.ts:33` |
| `@syncmesh/drizzle` | `MeshHandle` | type | `type MeshHandle<D extends SqlDialect = "sqlite"> = D extends "postgres" ? ReturnType<typeof postgresFace> : ReturnType<typeof sqliteFace>;` | The handle a dialect hands out: 'db', 'read' and 'live' over that dialect's Drizzle. | `packages/drizzle/src/index.ts:50` |
| `@syncmesh/drizzle` | `MeshDb` | type | `type MeshDb = MeshHandle["db"];` | 'MeshHandle["db"]' under its SQLite-era name. | `packages/drizzle/src/index.ts:55` |
| `@syncmesh/drizzle` | `taggedCause` | const | `(thrown: Error): (Error & { readonly _tag: string; }) \| undefined` | The mesh's tagged error inside a rejected statement or transaction — Drizzle wraps proxy failures, so 'PolicyDenied' and friend... | `packages/drizzle/src/index.ts:81` |
| `@syncmesh/transport` | `FrameLink` | interface | `interface FrameLink` | One connection to one peer (D12): whole frames in, whole frames out. | `packages/transport/src/link.ts:9` |
| `@syncmesh/transport` | `LoopbackControl` | interface | `interface LoopbackControl` | _Interface; fields at source._ | `packages/transport/src/link.ts:15` |
| `@syncmesh/transport` | `LoopbackPair` | interface | `interface LoopbackPair` | _Interface; fields at source._ | `packages/transport/src/link.ts:24` |
| `@syncmesh/transport` | `loopbackPair` | function | `(): LoopbackPair` | Two ends of an in-process radio: async delivery, an offline switch, injectable loss. | `packages/transport/src/link.ts:31` |
| `@syncmesh/transport` | `FrameClass` | type | `type FrameClass = (typeof KIND)[keyof typeof KIND];` | A wire tag, used as a class: lower goes first out of the outbox, and answers 'pickRoutes' when it asks what kind of traffic thi... | `packages/transport/src/frame-parts.ts:34` |
| `@syncmesh/transport` | `KIND` | const | `{ readonly grant: 0; readonly grantRequest: 1; readonly cursors: 2; readonly event: 3; readonly presence: 4; readonly digest: 5; readonly snapshot: 6; }` | Wire tags; the tag is also the traffic class (grants and cursors ahead of events). | `packages/transport/src/frame-parts.ts:20` |
| `@syncmesh/transport` | `MalformedFrame` | class | `class MalformedFrame extends TaggedError("MalformedFrame")<{ message: string }>` | The pieces every frame is built from: the tag space, the one refusal, and the two shapes a peer and a position take. | `packages/transport/src/frame-parts.ts:15` |
| `@syncmesh/transport` | `asPeer` | const | `(value: CborValue \| undefined): Result<PeerId, MalformedFrame>` | _Constant / helper (see signature)._ | `packages/transport/src/frame-parts.ts:38` |
| `@syncmesh/transport` | `cursorPairs` | const | `(cursors: Cursors): CborValue` | '[[peer, seq], …]' — the shape cursors take wherever a position travels. | `packages/transport/src/frame-parts.ts:44` |
| `@syncmesh/transport` | `decodeCursorPairs` | function | `(value: CborValue \| undefined): Result<Cursors, MalformedFrame>` | _Codec._ | `packages/transport/src/frame-parts.ts:77` |
| `@syncmesh/transport` | `malformedFrame` | const | `(message: string): Err<never, MalformedFrame>` | _Constant / helper (see signature)._ | `packages/transport/src/frame-parts.ts:17` |
| `@syncmesh/transport` | `Frame` | type | `type Frame = \| { readonly kind: "grant"; readonly wire: Uint8Array } \| { readonly kind: "grant-request"; readonly peerId: PeerId; readonly invite?: string } \| { readonly kind: "cursors"; readonly f...` | _Type alias (see signature)._ | `packages/transport/src/frame.ts:24` |
| `@syncmesh/transport` | `cursorsFrame` | const | `(from: PeerId, cursors: Cursors, ahead?: Ahead \| undefined): Uint8Array` | _Constant / helper (see signature)._ | `packages/transport/src/frame.ts:66` |
| `@syncmesh/transport` | `decodeFrame` | function | `(frame: Uint8Array): Result<Frame, MalformedFrame>` | _Codec._ | `packages/transport/src/frame.ts:98` |
| `@syncmesh/transport` | `digestFrame` | const | `(scope: string, at: Cursors, digests: ReadonlyMap<string, bigint>, ahead?: Ahead \| undefined): Uint8Array` | What the sender holds, and the two facts that make it comparable: the slice it counted ('interestKey') and the events it had fo... | `packages/transport/src/frame.ts:83` |
| `@syncmesh/transport` | `eventFrame` | const | `(wire: Uint8Array): Uint8Array` | _Constant / helper (see signature)._ | `packages/transport/src/frame.ts:73` |
| `@syncmesh/transport` | `grantFrame` | const | `(wire: Uint8Array): Uint8Array` | _Constant / helper (see signature)._ | `packages/transport/src/frame.ts:57` |
| `@syncmesh/transport` | `grantRequestFrame` | const | `(peerId: PeerId, invite?: string \| undefined): Uint8Array` | _Constant / helper (see signature)._ | `packages/transport/src/frame.ts:59` |
| `@syncmesh/transport` | `presenceFrame` | const | `(wire: Uint8Array): Uint8Array` | _Constant / helper (see signature)._ | `packages/transport/src/frame.ts:75` |
| `@syncmesh/transport` | `PresenceEntry` | interface | `interface PresenceEntry` | One peer's current value for a topic, as a reader sees it. | `packages/transport/src/presence.ts:8` |
| `@syncmesh/transport` | `PresenceStore` | interface | `interface PresenceStore` | _Interface; fields at source._ | `packages/transport/src/presence.ts:26` |
| `@syncmesh/transport` | `PresenceStoreOptions` | interface | `interface PresenceStoreOptions` | _Interface; fields at source._ | `packages/transport/src/presence.ts:42` |
| `@syncmesh/transport` | `PresenceTouch` | interface | `interface PresenceTouch` | What an admitted value touched, so a listener knows which readers to wake. | `packages/transport/src/presence.ts:21` |
| `@syncmesh/transport` | `createPresenceStore` | function | `(options?: PresenceStoreOptions): PresenceStore` | The ephemeral tier's one data structure, used at every hop (D16): last value per '(topic, instance, peer)', highest count per s... | `packages/transport/src/presence.ts:59` |
| `@syncmesh/transport` | `JoinDeps` | interface | `interface JoinDeps` | _Interface; fields at source._ | `packages/transport/src/join.ts:40` |
| `@syncmesh/transport` | `JoinExchange` | interface | `interface JoinExchange` | _Interface; fields at source._ | `packages/transport/src/join.ts:58` |
| `@syncmesh/transport` | `SnapshotInstalled` | interface | `interface SnapshotInstalled` | What a completed join installed, and the fact that it arrived unproven. | `packages/transport/src/join.ts:32` |
| `@syncmesh/transport` | `createJoinExchange` | function | `(deps: JoinDeps): JoinExchange` | _Factory._ | `packages/transport/src/join.ts:65` |
| `@syncmesh/transport` | `SnapshotFrame` | type | `type SnapshotFrame = /** "Send me state, not history" — narrowed to what this device wants. */ \| { readonly kind: "snap-req"; readonly interest?: Interest } /** What is about to arrive, and the cov...` | _Type alias (see signature)._ | `packages/transport/src/snap-frame.ts:25` |
| `@syncmesh/transport` | `SNAP` | const | `{ readonly req: 0; readonly manifest: 1; readonly chunk: 2; readonly ack: 3; }` | The join exchange (RFC-0019): 'snap-req → snap-manifest → snap-chunk* → snap-ack'. | `packages/transport/src/snap-frame.ts:23` |
| `@syncmesh/transport` | `snapAckFrame` | const | `(id: string, missing: readonly number[]): Uint8Array` | _Constant / helper (see signature)._ | `packages/transport/src/snap-frame.ts:71` |
| `@syncmesh/transport` | `snapChunkFrame` | const | `(id: string, index: number, bytes: Uint8Array): Uint8Array` | _Constant / helper (see signature)._ | `packages/transport/src/snap-frame.ts:68` |
| `@syncmesh/transport` | `snapManifestFrame` | const | `(id: string, chunks: number, rows: number, at: Cursors, scope?: Interest \| undefined): Uint8Array` | _Constant / helper (see signature)._ | `packages/transport/src/snap-frame.ts:51` |
| `@syncmesh/transport` | `snapRequestFrame` | const | `(interest?: Interest \| undefined): Uint8Array` | _Constant / helper (see signature)._ | `packages/transport/src/snap-frame.ts:48` |
| `@syncmesh/transport` | `createHoldback` | function | `(engine: Engine, self: PeerId, gapLimit: number): { put: ({ event, core, sig }: SignedEvent) => boolean; upTo: (author: PeerId, at: number) => readonly SignedEvent[]; drain: (author: PeerId) => rea...` | Out-of-order holdback, per author: the gap rule. | `packages/transport/src/holdback.ts:5` |
| `@syncmesh/transport` | `Outbox` | interface | `interface Outbox` | _Interface; fields at source._ | `packages/transport/src/outbox.ts:35` |
| `@syncmesh/transport` | `createOutbox` | function | `(deliver: (cls: FrameClass, what: string, frame: Uint8Array) => void, schedule?: (drain: () => void) => void): Outbox` | One outbox per link. | `packages/transport/src/outbox.ts:50` |
| `@syncmesh/transport` | `AdmissionOptions` | interface | `interface AdmissionOptions` | _Interface; fields at source._ | `packages/transport/src/admission.ts:55` |
| `@syncmesh/transport` | `Backoff` | interface | `interface Backoff` | How long to wait before dialling a peer again (RFC-0012 §1). | `packages/transport/src/admission.ts:142` |
| `@syncmesh/transport` | `BackoffOptions` | interface | `interface BackoffOptions` | _Interface; fields at source._ | `packages/transport/src/admission.ts:112` |
| `@syncmesh/transport` | `Neighbour` | interface | `interface Neighbour` | One discovered peer, as the facts a manager can know about it locally. | `packages/transport/src/admission.ts:13` |
| `@syncmesh/transport` | `admit` | function | `(neighbours: readonly Neighbour[], options: AdmissionOptions): readonly PeerId[]` | The peers to hold links to, best first, at most 'maxLinks' of them. | `packages/transport/src/admission.ts:87` |
| `@syncmesh/transport` | `createBackoff` | function | `(options?: BackoffOptions): Backoff` | _Factory._ | `packages/transport/src/admission.ts:152` |
| `@syncmesh/transport` | `jittered` | const | `(wait: number, random?: () => number): number` | Spreads a wait over '[wait / 2, wait)' — equal jitter. | `packages/transport/src/admission.ts:129` |
| `@syncmesh/transport` | `scoreNeighbour` | function | `(neighbour: Neighbour): number` | How much this device wants a link to this peer. | `packages/transport/src/admission.ts:48` |
| `@syncmesh/transport` | `RouteCandidate` | interface | `interface RouteCandidate` | What a medium says about itself: plain data on the adapter, never a channel type (RFC-0005, "forbidden leaks"). | `packages/transport/src/route-scorer.ts:77` |
| `@syncmesh/transport` | `RouteMessage` | interface | `interface RouteMessage` | The frame to place: its class, its size, and how many links it is worth putting it on. | `packages/transport/src/route-scorer.ts:112` |
| `@syncmesh/transport` | `RouteProfile` | type | `type RouteProfile = Omit<RouteCandidate, "id" \| "online">;` | A medium describing itself. | `packages/transport/src/route-scorer.ts:101` |
| `@syncmesh/transport` | `ORDINARY_LINK` | const | `{ direct: false; bandwidthBps: number; }` | A medium that says nothing about itself: a path through a server, of unremarkable bandwidth and no power cost worth pricing. | `packages/transport/src/route-scorer.ts:109` |
| `@syncmesh/transport` | `pickRoutes` | function | `(candidates: readonly RouteCandidate[], message: RouteMessage): readonly RouteCandidate[]` | The links to send this frame on, best first — one of them, or 'redundancy' of them where the frame is worth the duplicate (arri... | `packages/transport/src/route-scorer.ts:201` |
| `@syncmesh/transport` | `scoreRoute` | function | `(candidate: RouteCandidate, message: RouteMessage): number` | How well one link suits one frame. | `packages/transport/src/route-scorer.ts:183` |
| `@syncmesh/transport` | `Divergence` | interface | `interface Divergence` | What a digest exchange found: the tables that differ, and the slice both sides counted. | `packages/transport/src/divergence.ts:7` |
| `@syncmesh/transport` | `Bridge` | interface | `interface Bridge` | One session over one link: grants first, then cursors, then events — with the gap rule. | `packages/transport/src/bridge.ts:85` |
| `@syncmesh/transport` | `BridgeError` | type | `type BridgeError = \| Unsendable \| SendFailed \| { readonly _tag: string; readonly message: string };` | _Type alias (see signature)._ | `packages/transport/src/outbound.ts:26` |
| `@syncmesh/transport` | `BridgeOptions` | interface | `interface BridgeOptions` | _Interface; fields at source._ | `packages/transport/src/bridge.ts:33` |
| `@syncmesh/transport` | `ExchangeEvent` | type | `type ExchangeEvent = \| { readonly kind: "cursors-sent" } \| { readonly kind: "cursors-heard"; readonly from: PeerId; readonly authors: number } \| { readonly kind: "events-answered"; readonly to: Pee...` | One step of the exchange a link opens with, for a caller that is watching it. | `packages/transport/src/bridge.ts:28` |
| `@syncmesh/transport` | `SendFailed` | class | `class SendFailed extends TaggedError("SendFailed")<{ message: string; cause: unknown }>` | _Tagged error value `SendFailed`._ | `packages/transport/src/outbound.ts:24` |
| `@syncmesh/transport` | `Unsendable` | class | `class Unsendable extends TaggedError("Unsendable")<{ id: string; message: string }>` | A relayed event whose author's signature was never stored cannot leave — nobody else can sign it. | `packages/transport/src/outbound.ts:22` |
| `@syncmesh/transport` | `bridgeFramedLink` | function | `(link: FrameLink, options: BridgeOptions): Bridge` | _See signature._ | `packages/transport/src/bridge.ts:145` |
| `@syncmesh/transport` | `FrameTransportOptions` | interface | `interface FrameTransportOptions` | _Interface; fields at source._ | `packages/transport/src/transport.ts:183` |
| `@syncmesh/transport` | `Transport` | interface | `interface Transport` | The two-tier port (D12-A): required 'name/start/stop/whenReady', optional capabilities. | `packages/transport/src/transport.ts:100` |
| `@syncmesh/transport` | `TransportContext` | interface | `interface TransportContext` | Everything a transport needs to run sessions; 'createMesh({ transports })' supplies it. | `packages/transport/src/transport.ts:18` |
| `@syncmesh/transport` | `TransportVisibility` | interface | `interface TransportVisibility` | Reading back what you just wrote (RFC-0020 §3.2, N1b). | `packages/transport/src/transport.ts:82` |
| `@syncmesh/transport` | `VisibilityToken` | interface | `interface VisibilityToken` | Where a write sits in the log a store-and-forward hop keeps: which log, and how far into it. | `packages/transport/src/transport.ts:46` |
| `@syncmesh/transport` | `VisibilityLost` | class | `class VisibilityLost extends TaggedError("VisibilityLost")<{ /** The lineage the token was minted against. */ expected: string; /** The lineage this device is reading instead — what makes the two l...` | The log this token names is not the log this device is now reading — a relay restarted over a fresh store, or a token from anot... | `packages/transport/src/transport.ts:59` |
| `@syncmesh/transport` | `VisibilityTimeout` | class | `class VisibilityTimeout extends TaggedError("VisibilityTimeout")<{ offset: number; message: string; }>` | The caller stopped waiting. | `packages/transport/src/transport.ts:68` |
| `@syncmesh/transport` | `createFrameTransport` | function | `(options: FrameTransportOptions): Transport` | Builds a transport from 'open': the base every framed medium extends. | `packages/transport/src/transport.ts:196` |
| `@syncmesh/transport` | `linkTransport` | const | `(name: string, pipe: (ctx: TransportContext) => FrameLink \| Promise<FrameLink>): Transport` | The 20-line transport: one link from 'pipe', bridged. | `packages/transport/src/transport.ts:269` |
| `@syncmesh/transport/test-fixtures` | `schema` | const | `Schema<{ readonly org: {}; }, { readonly org: readonly ["member"]; }, { notes: { readonly id: Column<string, false, true>; readonly body: Column<string, false, false>; }; }, Record<string, never>>` | _Constant / helper (see signature)._ | `packages/transport/src/test-fixtures/index.ts:20` |
| `@syncmesh/transport/test-fixtures` | `T0` | const | `Instant` | _Constant / helper (see signature)._ | `packages/transport/src/test-fixtures/index.ts:32` |
| `@syncmesh/transport/test-fixtures` | `ACME` | const | `PartitionKey` | _Constant / helper (see signature)._ | `packages/transport/src/test-fixtures/index.ts:33` |
| `@syncmesh/transport/test-fixtures` | `GLOBEX` | const | `PartitionKey` | _Constant / helper (see signature)._ | `packages/transport/src/test-fixtures/index.ts:34` |
| `@syncmesh/transport/test-fixtures` | `ISSUER` | const | `Identity` | _Constant / helper (see signature)._ | `packages/transport/src/test-fixtures/index.ts:35` |
| `@syncmesh/transport/test-fixtures` | `mintFor` | const | `(device: Identity, account: string): Uint8Array` | _Constant / helper (see signature)._ | `packages/transport/src/test-fixtures/index.ts:37` |
| `@syncmesh/transport/test-fixtures` | `peer` | const | `(n: number, account: string, startMs?: number): { identity: Identity; grants: GrantRegistry; engine: Engine; context: TransportContext; }` | One granted peer: engine with a real validator, registry seeded with its own grant. | `packages/transport/src/test-fixtures/index.ts:48` |
| `@syncmesh/transport/test-fixtures` | `Peer` | type | `type Peer = ReturnType<typeof peer>;` | _Type alias (see signature)._ | `packages/transport/src/test-fixtures/index.ts:67` |
| `@syncmesh/transport/transport-tests` | `transportTests` | function | `(connect: Connect): readonly SuiteCase[]` | The contract every transport must satisfy, over a three-peer chain, for any test runner. | `packages/transport/src/transport-tests/index.ts:133` |
| `@syncmesh/transport/transport-tests` | `SuitePeer` | interface | `interface SuitePeer` | One peer the suite built; wire its transport to the others however the medium connects. | `packages/transport/src/transport-tests/index.ts:20` |
| `@syncmesh/transport/transport-tests` | `SuiteNetwork` | interface | `interface SuiteNetwork` | What 'connect' hands back: the running network and, where the medium can, its failure knobs. | `packages/transport/src/transport-tests/index.ts:27` |
| `@syncmesh/transport/transport-tests` | `Connect` | type | `type Connect = (peers: readonly SuitePeer[]) => Promise<SuiteNetwork>;` | Connects the peers in a chain — peer i talks only to i−1 and i+1; ends never meet directly. | `packages/transport/src/transport-tests/index.ts:41` |
| `@syncmesh/transport/transport-tests` | `suitePeers` | const | `(): readonly [SuitePeer, SuitePeer, SuitePeer]` | Three peers of the suite's own fixture — an engine, an identity and a grant each, over the suite's schema. | `packages/transport/src/transport-tests/index.ts:76` |
| `@syncmesh/ble` | `HINT_CHARS` | const | `8` | Four bytes of the peer id, as hex. | `packages/ble/src/advert.ts:25` |
| `@syncmesh/ble` | `advertisement` | const | `(peer: PeerId, serviceUuid: string): { serviceUuids: string[]; localName: string; serviceDataBase64: { [x: string]: string; }; }` | The advertisement, in both places it can travel. | `packages/ble/src/advert.ts:44` |
| `@syncmesh/ble` | `hintFrom` | const | `(advert: Pick<BleAdvertisement, "localName" \| "serviceDataBase64">, serviceUuid: string): string \| undefined` | The hint a scan result carries, from whichever field arrived; 'undefined' for anyone else's. | `packages/ble/src/advert.ts:60` |
| `@syncmesh/ble` | `peerHint` | const | `(peer: PeerId): string` | _Constant / helper (see signature)._ | `packages/ble/src/advert.ts:27` |
| `@syncmesh/ble` | `NotBase64` | class | `class NotBase64 extends TaggedError("NotBase64")<{ message: string }>` | _Tagged error value `NotBase64`._ | `packages/ble/src/base64.ts:24` |
| `@syncmesh/ble` | `base64ToBytes` | function | `(text: string): Result<Uint8Array, NotBase64>` | Bytes back, or a value saying they were not base64 — never a throw and never a silent half-decode, because what arrives here ca... | `packages/ble/src/base64.ts:45` |
| `@syncmesh/ble` | `bytesToBase64` | function | `(bytes: Uint8Array): string` | _See signature._ | `packages/ble/src/base64.ts:26` |
| `@syncmesh/ble` | `FragmentError` | type | `type FragmentError = FrameTooLarge \| LimitTooSmall;` | _Type alias (see signature)._ | `packages/ble/src/fragment.ts:40` |
| `@syncmesh/ble` | `ReassemblyOptions` | interface | `interface ReassemblyOptions` | _Interface; fields at source._ | `packages/ble/src/fragment.ts:83` |
| `@syncmesh/ble` | `DEFAULT_MAX_ASSEMBLIES` | const | `32` | Partial messages kept at once, per link. | `packages/ble/src/fragment.ts:26` |
| `@syncmesh/ble` | `DEFAULT_MAX_MESSAGE_BYTES` | const | `number` | What a receiver will hold part of before it decides the sender is not worth the memory. | `packages/ble/src/fragment.ts:23` |
| `@syncmesh/ble` | `FrameTooLarge` | class | `class FrameTooLarge extends TaggedError("FrameTooLarge")<{ bytes: number; limit: number; message: string; }>` | _Tagged error value `FrameTooLarge`._ | `packages/ble/src/fragment.ts:28` |
| `@syncmesh/ble` | `HEADER_BYTES` | const | `8` | '[u32 message][u16 index][u16 total]', big-endian. | `packages/ble/src/fragment.ts:17` |
| `@syncmesh/ble` | `LimitTooSmall` | class | `class LimitTooSmall extends TaggedError("LimitTooSmall")<{ limit: number; message: string; }>` | The negotiated write size left no room for a header — a link this narrow cannot carry anything. | `packages/ble/src/fragment.ts:35` |
| `@syncmesh/ble` | `fragment` | function | `(frame: Uint8Array, limit: number, message: number): Result<readonly Uint8Array[], FragmentError>` | One frame as the fragments that will carry it, sized to what *this direction* can write. | `packages/ble/src/fragment.ts:50` |
| `@syncmesh/ble` | `reassembler` | function | `(options?: ReassemblyOptions): { accept: (packet: Uint8Array) => Uint8Array \| undefined; pending: () => number; }` | Fragments back into frames. | `packages/ble/src/fragment.ts:113` |
| `@syncmesh/ble` | `DiscoveryOptions` | interface | `interface DiscoveryOptions` | _Interface; fields at source._ | `packages/ble/src/dial.ts:30` |
| `@syncmesh/ble` | `Sighting` | interface | `interface Sighting` | A peer heard from, and when. | `packages/ble/src/dial.ts:22` |
| `@syncmesh/ble` | `DEFAULT_TTL_MS` | const | `15000` | _Constant / helper (see signature)._ | `packages/ble/src/dial.ts:36` |
| `@syncmesh/ble` | `discovery` | function | `(options?: DiscoveryOptions): { sighted: (hint: string, peripheralId: string) => boolean; peripheral: (hint: string) => string \| undefined; lost: (keep: (hint: string) => boolean) => readonly st...` | Who is nearby, from a stream of advertisements that repeat. | `packages/ble/src/dial.ts:49` |
| `@syncmesh/ble` | `shouldDial` | const | `(self: string, other: string): boolean` | Which of two devices opens the connection. | `packages/ble/src/dial.ts:16` |
| `@syncmesh/ble` | `Hello` | interface | `interface Hello` | A peer's opening frame, once its signature has been checked. | `packages/ble/src/handshake.ts:54` |
| `@syncmesh/ble` | `SessionKeys` | interface | `interface SessionKeys` | One direction each: a key is used to seal or to open, never both. | `packages/ble/src/handshake.ts:65` |
| `@syncmesh/ble` | `HELLO` | const | `1` | A signed offer of an ephemeral key. | `packages/ble/src/handshake.ts:29` |
| `@syncmesh/ble` | `HELLO_BYTES` | const | `number` | _Constant / helper (see signature)._ | `packages/ble/src/handshake.ts:37` |
| `@syncmesh/ble` | `HandshakeFailed` | class | `class HandshakeFailed extends TaggedError("HandshakeFailed")<{ message: string }>` | _Tagged error value `HandshakeFailed`._ | `packages/ble/src/handshake.ts:51` |
| `@syncmesh/ble` | `SEAL_OVERHEAD` | const | `number` | What sealing costs on the wire: the kind, the nonce, and Poly1305's tag. | `packages/ble/src/handshake.ts:39` |
| `@syncmesh/ble` | `SEALED` | const | `2` | A frame under the session key: nonce, then ciphertext and its tag. | `packages/ble/src/handshake.ts:31` |
| `@syncmesh/ble` | `ephemeralSecret` | const | `(): Uint8Array` | A fresh X25519 secret, kept only as long as the link. | `packages/ble/src/handshake.ts:79` |
| `@syncmesh/ble` | `readHello` | function | `(frame: Uint8Array): Result<Hello, HandshakeFailed>` | Never throws: a frame that is not a well-signed hello is simply not one. | `packages/ble/src/handshake.ts:96` |
| `@syncmesh/ble` | `seal` | function | `(key: Uint8Array, plaintext: Uint8Array, nonce: Uint8Array): Uint8Array` | A random nonce per frame: 24 bytes is wide enough that counting them buys nothing. | `packages/ble/src/handshake.ts:144` |
| `@syncmesh/ble` | `sealNonce` | const | `(): Uint8Array` | A nonce for one frame. | `packages/ble/src/handshake.ts:82` |
| `@syncmesh/ble` | `sessionKeys` | function | `(secret: Uint8Array, self: Hello, peer: Hello): Result<SessionKeys, HandshakeFailed>` | The session key, from our secret and the two hellos. | `packages/ble/src/handshake.ts:120` |
| `@syncmesh/ble` | `unseal` | function | `(key: Uint8Array, frame: Uint8Array): Result<Uint8Array, HandshakeFailed>` | Never throws: a frame that does not open under this key is one this link did not send. | `packages/ble/src/handshake.ts:154` |
| `@syncmesh/ble` | `writeHello` | function | `(identity: Identity, secret: Uint8Array): Hello` | _See signature._ | `packages/ble/src/handshake.ts:84` |
| `@syncmesh/ble` | `SessionOptions` | interface | `interface SessionOptions` | A 'FrameLink' whose frames are encrypted, wrapped around one that is not. | `packages/ble/src/session.ts:34` |
| `@syncmesh/ble` | `DEFAULT_MAX_PENDING` | const | `64` | _Constant / helper (see signature)._ | `packages/ble/src/session.ts:54` |
| `@syncmesh/ble` | `secureLink` | function | `(link: FrameLink, options: SessionOptions): FrameLink` | _See signature._ | `packages/ble/src/session.ts:56` |
| `@syncmesh/ble` | `LinkOptions` | interface | `interface LinkOptions` | _Interface; fields at source._ | `packages/ble/src/link.ts:26` |
| `@syncmesh/ble` | `SendFailed` | class | `class SendFailed extends TaggedError("SendFailed")<{ peer: string; message: string; cause: unknown; }>` | One peer's link, as whole frames. | `packages/ble/src/link.ts:20` |
| `@syncmesh/ble` | `bleLink` | function | `(options: LinkOptions): FrameLink & { readonly accept: (valueBase64: string) => void; }` | 'FrameLink' over one BLE peer. | `packages/ble/src/link.ts:58` |
| `@syncmesh/ble` | `Base64` | type | `type Base64 = string;` | Base64, because that is the boundary the module presents. | `packages/ble/src/radio.ts:15` |
| `@syncmesh/ble` | `BleAdvertisement` | interface | `interface BleAdvertisement` | _Interface; fields at source._ | `packages/ble/src/radio.ts:17` |
| `@syncmesh/ble` | `BleConnected` | interface | `interface BleConnected` | _Interface; fields at source._ | `packages/ble/src/radio.ts:23` |
| `@syncmesh/ble` | `BleRadio` | interface | `interface BleRadio` | Both roles, because a phone-to-phone mesh needs both in one process: a device advertises so it can be found and scans so it can... | `packages/ble/src/radio.ts:57` |
| `@syncmesh/ble` | `BleSubscribers` | interface | `interface BleSubscribers` | _Interface; fields at source._ | `packages/ble/src/radio.ts:43` |
| `@syncmesh/ble` | `BleValueChanged` | interface | `interface BleValueChanged` | _Interface; fields at source._ | `packages/ble/src/radio.ts:29` |
| `@syncmesh/ble` | `BleWriteRequested` | interface | `interface BleWriteRequested` | A central wrote to the characteristic this device publishes. | `packages/ble/src/radio.ts:36` |
| `@syncmesh/ble` | `ATT_MAX_ATTRIBUTE_LENGTH` | const | `512` | An attribute value is at most this, whatever the MTU (Core spec, Vol 3 Part F §3.2.9). | `packages/ble/src/radio.ts:130` |
| `@syncmesh/ble` | `ATT_OVERHEAD` | const | `3` | ATT's own overhead: three bytes of every negotiated MTU belong to the opcode and the handle, so a payload never gets the whole ... | `packages/ble/src/radio.ts:124` |
| `@syncmesh/ble` | `MINIMUM_PAYLOAD` | const | `number` | What every BLE stack must support before anyone negotiates upward, minus ATT's own bytes. | `packages/ble/src/radio.ts:127` |
| `@syncmesh/ble` | `notifyLimit` | const | `(mtu: number \| undefined): number` | What a notification may carry, from the negotiated MTU. | `packages/ble/src/radio.ts:136` |
| `@syncmesh/ble` | `subscriberLimit` | const | `(maximumUpdateValueLength: number \| undefined): number` | A subscriber's own stated limit, which is **already a payload length and not an MTU** — iOS reports what a notification may car... | `packages/ble/src/radio.ts:155` |
| `@syncmesh/ble` | `writeLimit` | const | `(mtu: number \| undefined): number` | What a characteristic write may carry — bounded by the **attribute**, which is smaller than the PDU at any MTU above 515. | `packages/ble/src/radio.ts:147` |
| `@syncmesh/ble` | `RnBleManager` | interface | `interface RnBleManager` | Exactly what this adapter touches, and nothing else — a structural subset of 'BleManager'. | `packages/ble/src/rn-ble.ts:28` |
| `@syncmesh/ble` | `bleRadioFrom` | function | `(manager: RnBleManager): BleRadio` | _See signature._ | `packages/ble/src/rn-ble.ts:96` |
| `@syncmesh/ble` | `BleOptions` | interface | `interface BleOptions` | BLE as a 'FrameTransport'. | `packages/ble/src/transport.ts:32` |
| `@syncmesh/ble` | `DEFAULT_MTU` | const | `517` | _Constant / helper (see signature)._ | `packages/ble/src/transport.ts:55` |
| `@syncmesh/ble` | `bleTransport` | function | `(options: BleOptions): Transport` | _See signature._ | `packages/ble/src/transport.ts:156` |
| `@syncmesh/ble/testing` | `virtualAir` | function | `(mtu?: number, options?: AirOptions): VirtualAir` | _See signature._ | `packages/ble/src/testing/virtual-air.ts:138` |
| `@syncmesh/ble/testing` | `VirtualAir` | interface | `interface VirtualAir` | _Interface; fields at source._ | `packages/ble/src/testing/virtual-air.ts:51` |
| `@syncmesh/relay` | `RelayFrame` | type | `type RelayFrame = /** A session frame (grant, grant-request, cursors, event) carried unchanged. */ \| { readonly kind: "session"; readonly frame: Frame } \| { readonly kind: "join"; readonly versions...` | _Type alias (see signature)._ | `packages/relay/src/frames.ts:52` |
| `@syncmesh/relay` | `RELAY_PROTOCOL_VERSIONS` | const | `readonly number[]` | The protocol this build speaks; 'join' offers, 'hello' picks the highest in common. | `packages/relay/src/frames.ts:37` |
| `@syncmesh/relay` | `selectVersion` | const | `(offered: readonly number[], spoken?: readonly number[]): number \| undefined` | D14's whole negotiation: the highest version both sides speak, or 'undefined' for no overlap — a refusal the relay can explain,... | `packages/relay/src/frames.ts:44` |
| `@syncmesh/relay` | `ackFrame` | const | `(id: string, offset: number): Uint8Array` | _Constant / helper (see signature)._ | `packages/relay/src/frames.ts:137` |
| `@syncmesh/relay` | `blobFrame` | const | `(hash: string, bytes: Uint8Array): Uint8Array` | _Constant / helper (see signature)._ | `packages/relay/src/frames.ts:173` |
| `@syncmesh/relay` | `blobGetFrame` | const | `(hash: string): Uint8Array` | _Constant / helper (see signature)._ | `packages/relay/src/frames.ts:171` |
| `@syncmesh/relay` | `blobMissingFrame` | const | `(hash: string): Uint8Array` | _Constant / helper (see signature)._ | `packages/relay/src/frames.ts:176` |
| `@syncmesh/relay` | `blobPutFrame` | const | `(hash: string, bytes: Uint8Array): Uint8Array` | _Constant / helper (see signature)._ | `packages/relay/src/frames.ts:168` |
| `@syncmesh/relay` | `decodeRelayFrame` | function | `(bytes: Uint8Array): Result<RelayFrame, MalformedFrame>` | Dispatched on the tag, and on the relay's own tags first. | `packages/relay/src/frames.ts:296` |
| `@syncmesh/relay` | `errorFrame` | const | `(code: string, message: string): Uint8Array` | _Constant / helper (see signature)._ | `packages/relay/src/frames.ts:132` |
| `@syncmesh/relay` | `helloFrame` | const | `(version: number, keepaliveMs: number, epoch: string, cursors: Cursors, floor?: Cursors): Uint8Array` | _Constant / helper (see signature)._ | `packages/relay/src/frames.ts:123` |
| `@syncmesh/relay` | `joinFrame` | const | `(versions: readonly number[], peerId: PeerId, cursors: Cursors, interest?: Interest \| undefined): Uint8Array` | _Constant / helper (see signature)._ | `packages/relay/src/frames.ts:109` |
| `@syncmesh/relay` | `kaFrame` | const | `(): Uint8Array` | _Constant / helper (see signature)._ | `packages/relay/src/frames.ts:135` |
| `@syncmesh/relay` | `pageFrame` | const | `(grants: readonly Uint8Array[], events: readonly Uint8Array[], more: boolean, offset: number, scoped?: Coverage \| undefined): Uint8Array` | The 'scoped' tail rides only the last page of a *filtered* catch-up (D23). | `packages/relay/src/frames.ts:145` |
| `@syncmesh/relay` | `relayedFrame` | const | `(wire: Uint8Array, offset: number): Uint8Array` | _Constant / helper (see signature)._ | `packages/relay/src/frames.ts:165` |
| `@syncmesh/relay` | `RelaySocket` | interface | `interface RelaySocket` | One connection as the room sees it: an honest send and a way to hang up. | `packages/relay/src/sender.ts:12` |
| `@syncmesh/relay` | `SendOutcome` | type | `type SendOutcome = "sent" \| "buffered" \| "dropped";` | What actually happened to the frame: only "dropped" means it must be retried. | `packages/relay/src/sender.ts:9` |
| `@syncmesh/relay` | `Sender` | interface | `interface Sender` | _Interface; fields at source._ | `packages/relay/src/sender.ts:17` |
| `@syncmesh/relay` | `createSender` | function | `(socket: RelaySocket, maxBacklog: number): Sender` | _Factory._ | `packages/relay/src/sender.ts:26` |
| `@syncmesh/relay` | `Fanout` | interface | `interface Fanout` | Best-effort pub/sub between relay instances serving the same room (D09-B). | `packages/relay/src/fanout.ts:15` |
| `@syncmesh/relay` | `FanoutLink` | interface | `interface FanoutLink` | _Interface; fields at source._ | `packages/relay/src/fanout.ts:19` |
| `@syncmesh/relay` | `memoryFanout` | function | `(): Fanout` | In-process fanout: what tests use, and what a single-box relay does not need at all. | `packages/relay/src/fanout.ts:30` |
| `@syncmesh/relay` | `RedisFanoutOptions` | interface | `interface RedisFanoutOptions` | _Interface; fields at source._ | `packages/relay/src/redis-fanout.ts:21` |
| `@syncmesh/relay` | `RedisPublisher` | interface | `interface RedisPublisher` | The publishing half of a Redis client: 'publish' as node-redis v4 exposes it. | `packages/relay/src/redis-fanout.ts:7` |
| `@syncmesh/relay` | `RedisSubscriber` | interface | `interface RedisSubscriber` | The subscribing half — in Redis a connection in subscriber mode, so it is a second client. | `packages/relay/src/redis-fanout.ts:13` |
| `@syncmesh/relay` | `redisFanout` | function | `(options: RedisFanoutOptions): Fanout` | D09-B's port over Redis pub/sub: several relay instances serving one room, best-effort by design — a message Redis drops is rec... | `packages/relay/src/redis-fanout.ts:37` |
| `@syncmesh/relay` | `RelayConnection` | interface | `interface RelayConnection` | What the host wires each accepted socket to. | `packages/relay/src/connection.ts:21` |
| `@syncmesh/relay` | `RelayRoom` | interface | `interface RelayRoom` | One room: store-and-forward of signed bytes by a process that holds no keys. | `packages/relay/src/room.ts:92` |
| `@syncmesh/relay` | `RelayRoomOptions` | interface | `interface RelayRoomOptions` | _Interface; fields at source._ | `packages/relay/src/room.ts:34` |
| `@syncmesh/relay` | `Client` | interface | `interface Client` | _Interface; fields at source._ | `packages/relay/src/state.ts:12` |
| `@syncmesh/relay` | `Conversation` | interface | `interface Conversation` | One socket's half of the room: its outbound queue, its spending budget, and the one way it is ever told no. | `packages/relay/src/state.ts:72` |
| `@syncmesh/relay` | `RoomState` | interface | `interface RoomState` | The room as one connection sees it: shared state, and the three ways to reach the others. | `packages/relay/src/state.ts:21` |
| `@syncmesh/relay` | `createConnection` | function | `(socket: RelaySocket, room: RoomState): RelayConnection` | One connection's whole protocol: the versioned handshake, its paged catch-up, and everything it may send afterwards. | `packages/relay/src/connection.ts:43` |
| `@syncmesh/relay` | `Budget` | interface | `interface Budget` | One socket's allowance, drawn down per frame. | `packages/relay/src/limits.ts:46` |
| `@syncmesh/relay` | `RateLimit` | interface | `interface RateLimit` | _Interface; fields at source._ | `packages/relay/src/limits.ts:11` |
| `@syncmesh/relay` | `RelayLimits` | interface | `interface RelayLimits` | What one socket may spend. | `packages/relay/src/limits.ts:27` |
| `@syncmesh/relay` | `TrafficClass` | type | `type TrafficClass = "event" \| "blob";` | What a socket is spending on. | `packages/relay/src/limits.ts:9` |
| `@syncmesh/relay` | `DEFAULT_LIMITS` | const | `{ maxFrameBytes: number; rates: { event: { burst: number; every: Duration; }; blob: { burst: number; every: Duration; }; }; }` | _Constant / helper (see signature)._ | `packages/relay/src/limits.ts:37` |
| `@syncmesh/relay` | `createBudget` | function | `(limits: RelayLimits, now: () => Instant): Budget` | A token bucket per class, refilled from elapsed time rather than a timer — a relay holding ten thousand sockets cannot afford t... | `packages/relay/src/limits.ts:67` |
| `@syncmesh/relay` | `RelayRetention` | interface | `interface RelayRetention` | What a room stops keeping, and when. | `packages/relay/src/retention.ts:18` |
| `@syncmesh/relay` | `DEFAULT_SWEEP` | const | `Duration` | Often enough that a duration cap is honest to within a minute, rarely enough to be free. | `packages/relay/src/retention.ts:53` |
| `@syncmesh/relay` | `belowFloor` | function | `(theirs: Cursors, floor: Cursors): boolean` | The author whose history this client asked for and the room no longer holds — 'true' when any cursor it offered sits below the ... | `packages/relay/src/retention.ts:148` |
| `@syncmesh/relay` | `trimLog` | function | `(store: EventStore, ceiling: Cursors): Promise<Result<Cursors, StoreFailure>>` | One retention pass, and the room's new floor. | `packages/relay/src/retention.ts:75` |
| `@syncmesh/relay` | `cappedBlobStore` | function | `(inner: BlobStore, maxBytes: number): BlobStore` | A ceiling on the bytes a room's blob store holds, evicting least-recently-touched first. | `packages/relay/src/blob-cap.ts:15` |
| `@syncmesh/relay` | `HeldRoom` | interface | `interface HeldRoom` | One room, held open for as long as the socket that asked for it is on it. | `packages/relay/src/rooms.ts:47` |
| `@syncmesh/relay` | `OpenedRoom` | interface | `interface OpenedRoom` | A host's open rooms, and the one question an idle-room cap has to answer: what an eviction takes away, and what a re-join puts ... | `packages/relay/src/rooms.ts:29` |
| `@syncmesh/relay` | `RoomTable` | interface | `interface RoomTable` | _Interface; fields at source._ | `packages/relay/src/rooms.ts:53` |
| `@syncmesh/relay` | `RoomTableOptions` | interface | `interface RoomTableOptions` | _Interface; fields at source._ | `packages/relay/src/rooms.ts:35` |
| `@syncmesh/relay` | `createRoomTable` | function | `(options: RoomTableOptions): RoomTable` | _Factory._ | `packages/relay/src/rooms.ts:72` |
| `@syncmesh/relay` | `RelayPosture` | interface | `interface RelayPosture` | Who gets in, split the way automerge-repo's share policy splits it: **announce** — may a name nobody told us about become a roo... | `packages/relay/src/posture.ts:11` |
| `@syncmesh/relay` | `RoomAccess` | interface | `interface RoomAccess` | The posture as the questions one upgrade has to pass, in the order they get cheaper to fail. | `packages/relay/src/posture.ts:37` |
| `@syncmesh/relay` | `createRoomAccess` | function | `(posture?: RelayPosture): RoomAccess` | _Factory._ | `packages/relay/src/posture.ts:49` |
| `@syncmesh/relay` | `RelayTelemetry` | type | `type RelayTelemetry = Extract<TelemetryEvent, { readonly type: 'relay.${string}' }>;` | The relay's slice of the one union D17 decided on, selected by its 'type' prefix rather than redeclared here: a variant added i... | `packages/relay/src/telemetry.ts:13` |
| `@syncmesh/relay` | `GrantCache` | interface | `interface GrantCache` | The grants circulating in one room, one per device — what a joiner is handed on its first catch-up page. | `packages/relay/src/grant-cache.ts:13` |
| `@syncmesh/relay` | `createGrantCache` | function | `(): GrantCache` | _Factory._ | `packages/relay/src/grant-cache.ts:25` |
| `@syncmesh/relay` | `openRelayRoom` | function | `(options: RelayRoomOptions): Promise<Result<RelayRoom, StoreFailure>>` | _See signature._ | `packages/relay/src/room.ts:122` |
| `@syncmesh/relay` | `RelayDial` | interface | `interface RelayDial` | One dialed connection to a relay: whole frames both ways, a close signal, and a 'send' that MUST throw when the frame did not l... | `packages/relay/src/transport.ts:18` |
| `@syncmesh/relay` | `RelayTransportOptions` | interface | `interface RelayTransportOptions` | _Interface; fields at source._ | `packages/relay/src/transport.ts:25` |
| `@syncmesh/relay` | `relayTransport` | function | `(options: RelayTransportOptions): Transport` | The client half of the relay protocol: join with our contiguous cursors, apply pages in order, push what the relay lacks only a... | `packages/relay/src/transport.ts:50` |
| `@syncmesh/relay` | `webSocketDial` | const | `(url: string): () => Promise<RelayDial>` | A 'dial' over the platform WebSocket (browser, Bun, Node ≥ 21): resolves once open, rejects if the socket errors first. | `packages/relay/src/dial.ts:8` |
| `@syncmesh/relay` | `RunningRelay` | interface | `interface RunningRelay` | _Interface; fields at source._ | `packages/relay/src/serve.ts:67` |
| `@syncmesh/relay` | `StartRelayOptions` | interface | `interface StartRelayOptions` | _Interface; fields at source._ | `packages/relay/src/serve.ts:36` |
| `@syncmesh/relay` | `startRelay` | function | `(port: number, options?: StartRelayOptions): Promise<RunningRelay>` | D09-A: the embedded host — Bun's WebSocket server in the process you already run, one durable SQLite log per room under 'dataDi... | `packages/relay/src/serve.ts:102` |
| `@syncmesh/relay/client` | `RelayDial` | interface | `interface RelayDial` | One dialed connection to a relay: whole frames both ways, a close signal, and a 'send' that MUST throw when the frame did not l... | `packages/relay/src/transport.ts:18` |
| `@syncmesh/relay/client` | `RelayTransportOptions` | interface | `interface RelayTransportOptions` | _Interface; fields at source._ | `packages/relay/src/transport.ts:25` |
| `@syncmesh/relay/client` | `relayTransport` | function | `(options: RelayTransportOptions): Transport` | The client half of the relay protocol: join with our contiguous cursors, apply pages in order, push what the relay lacks only a... | `packages/relay/src/transport.ts:50` |
| `@syncmesh/relay/client` | `webSocketDial` | const | `(url: string): () => Promise<RelayDial>` | A 'dial' over the platform WebSocket (browser, Bun, Node ≥ 21): resolves once open, rejects if the socket errors first. | `packages/relay/src/dial.ts:8` |
| `@syncmesh/client` | `AccountWriteError` | type | `type AccountWriteError = InvalidPartitionKey \| MutateError;` | What writing a link can fail with: an instance that is not one, or the ladder refusing the row. | `packages/client/src/accounts.ts:27` |
| `@syncmesh/client` | `AccountsConfig` | interface | `interface AccountsConfig` | The shipped half, read off 'MeshOptions' unchanged. | `packages/client/src/accounts.ts:56` |
| `@syncmesh/client` | `AccountsDeps` | interface | `interface AccountsDeps` | The booted parts one mesh lends its account layer. | `packages/client/src/accounts.ts:64` |
| `@syncmesh/client` | `MeshAccounts` | interface | `interface MeshAccounts` | 'mesh.accounts': vouching for a device, and the disagreements that are only ever reported. | `packages/client/src/accounts.ts:30` |
| `@syncmesh/client` | `openAccounts` | function | `(config: AccountsConfig, deps: AccountsDeps): { accounts: MeshAccounts; accountOf: (peer: PeerId) => string \| undefined; author: (partition?: PartitionKey \| undefined) => Author \| undefined; }` | The account layer over one booted engine: the surface 'mesh.accounts' is, plus the two resolvers the mesh wires into 'can', 'hi... | `packages/client/src/accounts.ts:82` |
| `@syncmesh/client` | `Booted` | interface | `interface Booted` | A booted engine, the log it runs on, its validator, and how to let go of what was opened for it; a store you passed in stays yo... | `packages/client/src/boot.ts:56` |
| `@syncmesh/client` | `MeshOpenError` | type | `type MeshOpenError = StoreFailure \| StateCorrupt \| NoDefaultStore;` | _Type alias (see signature)._ | `packages/client/src/boot.ts:24` |
| `@syncmesh/client` | `openMeshEngine` | function | `(options: BootOptions): Promise<Result<Booted, MeshOpenError>>` | Opens the stores the options name (or the platform default) and boots the engine over them (D05). | `packages/client/src/boot.ts:119` |
| `@syncmesh/client` | `FlushFailure` | class | `class FlushFailure extends TaggedError("FlushFailure")<{ transport: string; cause: unknown; message: string; }>` | One transport's flush rejected. | `packages/client/src/errors.ts:21` |
| `@syncmesh/client` | `NoDefaultStore` | class | `class NoDefaultStore extends TaggedError("NoDefaultStore")<{ message: string }>` | 'createMesh' was given no 'store' on a platform that has no durable default yet. | `packages/client/src/errors.ts:4` |
| `@syncmesh/client` | `Revision` | interface | `interface Revision<T extends Table>` | One write in a row's timeline: who set what, and the row as of that write. | `packages/client/src/history.ts:19` |
| `@syncmesh/client` | `Blobs` | interface | `interface Blobs` | _Interface; fields at source._ | `packages/client/src/blobs.ts:10` |
| `@syncmesh/client` | `NoSuchCapability` | class | `class NoSuchCapability extends TaggedError("NoSuchCapability")<{ capability: string; message: string; }>` | No transport here has the capability the call needs — carrying bytes out of band (D18), naming a position in an ordered log (RF... | `packages/client/src/errors.ts:11` |
| `@syncmesh/client` | `Peer` | interface | `interface Peer<V>` | A person at a topic right now: which device, whose account, what value, since when. | `packages/client/src/presence.ts:18` |
| `@syncmesh/client` | `Topic` | interface | `interface Topic<V>` | One topic, pinned to one instance. | `packages/client/src/presence.ts:32` |
| `@syncmesh/client` | `Topics` | type | `type Topics<PC extends PresenceMap> = { readonly [K in keyof PC]: Topic<ValueOf<PC[K]>> };` | The topics of one instance, each typed by what its manifest entry declared. | `packages/client/src/presence.ts:15` |
| `@syncmesh/client` | `ValueOf` | type | `type ValueOf<C extends Columns> = { readonly [K in keyof C]: Value<C[K]> };` | A topic's value as its columns declare it — the same mapping a row gets. | `packages/client/src/presence.ts:12` |
| `@syncmesh/client` | `rowHistory` | function | `<T extends Table>(table: T, key: RowKey, entries: readonly SignedEvent[], options: HistoryOptions): readonly Revision<T>[]` | The row's writes oldest-first by stamp, so every peer computes the identical sequence. | `packages/client/src/history.ts:51` |
| `@syncmesh/client` | `DeliveredOptions` | interface | `interface DeliveredOptions` | _Interface; fields at source._ | `packages/client/src/delivered.ts:7` |
| `@syncmesh/client` | `ReceivedOptions` | interface | `interface ReceivedOptions` | _Interface; fields at source._ | `packages/client/src/delivered.ts:14` |
| `@syncmesh/client` | `Handle` | type | `type Handle<D extends SqlDialect = "sqlite"> = MeshHandle<D>;` | The data surface of one handle: Drizzle in, events out (D20), in the connection's dialect. | `packages/client/src/mesh.ts:131` |
| `@syncmesh/client` | `HistoryOptions` | interface | `interface HistoryOptions` | _Interface; fields at source._ | `packages/client/src/mesh.ts:141` |
| `@syncmesh/client` | `Mesh` | interface | `interface Mesh<D extends SqlDialect = "sqlite", PC extends PresenceMap = Record<string, never>>` | _Interface; fields at source._ | `packages/client/src/mesh.ts:157` |
| `@syncmesh/client` | `MeshOptions` | interface | `interface MeshOptions<P extends PartitionTree, RS extends Roles<P>, C extends ColumnsMap, D extends SqlDialect = "sqlite", PC extends PresenceMap = Record<string, never>>` | _Interface; fields at source._ | `packages/client/src/mesh.ts:46` |
| `@syncmesh/client` | `OnOptions` | interface | `interface OnOptions` | _Interface; fields at source._ | `packages/client/src/mesh.ts:133` |
| `@syncmesh/client` | `RevisionView` | type | `type RevisionView = Omit<Revision<Table>, "changed" \| "row"> & { /** What this write set; empty for a delete. */ readonly changed: Readonly<Record<string, AppValue \| undefined>>; /** The row as of ...` | A revision at the string-named door: the table arrived as a name, so the columns are the schema's, not the type system's. | `packages/client/src/mesh.ts:150` |
| `@syncmesh/client` | `TxReceipt` | interface | `interface TxReceipt` | One committed transaction: the event it appended, for 'delivered' and 'revert'. | `packages/storage/src/writer.ts:23` |
| `@syncmesh/client` | `SyncState` | type | `type SyncState = /** This device wrote it and no peer has acknowledged the event yet. */ \| "local" /** This device wrote it and at least one peer's cursors cover the event. */ \| "delivered" /** Ano...` | Where a row's write has reached, from this device's point of view (D26). | `packages/client/src/sync-state.ts:14` |
| `@syncmesh/client` | `createMesh` | function | `<P extends PartitionTree, const RS extends Roles<P>, C extends ColumnsMap, D extends SqlDialect = "sqlite", PC extends PresenceMap = Record<string, never>>(options: MeshOptions<P, RS, C, D, PC>): P...` | One constructor: opens (or is given) the stores, boots the engine over them, installs the tables and capture, and hands out Dri... | `packages/client/src/mesh.ts:246` |
| `@syncmesh/client` | `GrantsRestored` | interface | `interface GrantsRestored` | What a load of stored grants found: how many came back, and how many the registry refused. | `packages/client/src/grants.ts:87` |
| `@syncmesh/client` | `IssueRequest` | interface | `interface IssueRequest` | What flow B's approval screen fills in; 'now' and the signature come from the mesh. | `packages/client/src/grants.ts:15` |
| `@syncmesh/client` | `MeshGrants` | interface | `interface MeshGrants` | The registry every mesh has, plus minting where this process holds the issuer key. | `packages/client/src/grants.ts:39` |
| `@syncmesh/client` | `StandingOf` | interface | `interface StandingOf` | What renewal must know about a device besides its grant, and cannot learn from the registry: both facts live in synced rows, an... | `packages/client/src/grants.ts:72` |
| `@syncmesh/client` | `DeviceRevoked` | class | `class DeviceRevoked extends TaggedError("DeviceRevoked")<{ device: PeerId; partition: string; message: string; }>` | 'renew' was asked to readmit a device an authority revoked; a deliberate 'issue' still may. | `packages/client/src/grants.ts:32` |
| `@syncmesh/client` | `NoGrantHeld` | class | `class NoGrantHeld extends TaggedError("NoGrantHeld")<{ device: PeerId; message: string; }>` | 'renew' was asked about a device this registry holds nothing for, so there is nothing to copy. | `packages/client/src/grants.ts:26` |
| `@syncmesh/client` | `createMeshGrants` | function | `(registry: GrantRegistry, options: MeshGrantsOptions): MeshGrants` | _Factory._ | `packages/client/src/grants.ts:170` |
| `@syncmesh/client` | `rememberGrants` | function | `(registry: GrantRegistry, store: GrantStore): Promise<Result<GrantsRestored, StoreFailure>>` | Fills the registry from the store, then keeps the two in step for the rest of the session. | `packages/client/src/grants.ts:101` |
| `@syncmesh/client` | `RunningTransports` | interface | `interface RunningTransports` | The running half of the mesh: every configured transport, started once, stopped together. | `packages/client/src/transports.ts:14` |
| `@syncmesh/client` | `runTransports` | function | `(transports: readonly Transport[], context: TransportContext): RunningTransports` | _See signature._ | `packages/client/src/transports.ts:40` |
| `@syncmesh/orpc` | `withMesh` | function | `<D extends SqlDialect = "sqlite">(mesh: Mesh<D, Record<string, never>>): BuilderWithMiddlewares<CallerContext & object, { mesh: MeshHandle<D>; }, { BAD_REQUEST: { message: string; }; FORBIDDEN: { m...` | The base every procedure on an authority extends: the caller in, 'mesh' out — 'db', 'read' and 'live', pinned to the caller's i... | `packages/orpc/src/index.ts:72` |
| `@syncmesh/orpc` | `CallBody` | interface | `interface CallBody` | One call as it crosses: the procedure's path, and its input. | `packages/orpc/src/http.ts:23` |
| `@syncmesh/orpc` | `HandlerOptions` | interface | `interface HandlerOptions<R extends Router>` | _Interface; fields at source._ | `packages/orpc/src/http.ts:42` |
| `@syncmesh/orpc` | `createHandler` | function | `<R extends Router>(options: HandlerOptions<R>): (request: Request) => Promise<Response>` | A 'fetch' handler for one api. | `packages/orpc/src/http.ts:63` |
| `@syncmesh/orpc` | `findProcedure` | const | `(router: Router, path: string): ProcedureDef \| undefined` | Walks 'books.list' to the procedure it names, or 'undefined' where the router has no such leaf. | `packages/orpc/src/http.ts:33` |
| `@syncmesh/orpc` | `httpLink` | const | `(url: string, init?: RequestInit \| undefined): AuthorityLink` | Sends a call to a {@link createHandler} endpoint. | `packages/orpc/src/http.ts:125` |
| `@syncmesh/orpc` | `App` | interface | `interface App<R extends Router, PC extends PresenceMap = Record<string, never>, D extends SqlDialect = "sqlite">` | _Interface; fields at source._ | `packages/orpc/src/app.ts:55` |
| `@syncmesh/orpc` | `AppOptions` | interface | `interface AppOptions<R extends Router, P extends PartitionTree, RS extends Roles<P>, C extends ColumnsMap, PC extends PresenceMap, D extends SqlDialect = "sqlite">` | Everything an app constructs, in one call. | `packages/orpc/src/app.ts:39` |
| `@syncmesh/orpc` | `createApp` | function | `<R extends Router, P extends PartitionTree, const RS extends Roles<P>, C extends ColumnsMap, PC extends PresenceMap = Record<string, never>, D extends SqlDialect = "sqlite">(options: AppOptions<R, ...` | _Factory._ | `packages/orpc/src/app.ts:68` |
| `@syncmesh/orpc` | `Api` | type | `type Api<R extends Router> = { /** 'useCan(api.$can, "book.insert")' — the '$' marks framework surface, not a procedure. */ readonly $can: Permissions; /** 'useSyncOf(api.$sync, "observation", row....` | The shape 'meshApi' builds: a query becomes a descriptor, a mutation a 'Result'-returning call. | `packages/orpc/src/api.ts:213` |
| `@syncmesh/orpc` | `CallError` | type | `type CallError = Error;` | Anything a call can fail with; a procedure's own declared errors ride the same channel. | `packages/orpc/src/api.ts:30` |
| `@syncmesh/orpc` | `AuthorityDef` | interface | `interface AuthorityDef<I, T>` | A call that **cannot** run on this device: it needs other tenants' rows, the real clock, or the outside world (D10's test for w... | `packages/orpc/src/api.ts:74` |
| `@syncmesh/orpc` | `AuthorityLink` | type | `type AuthorityLink = ( path: string, input: unknown, ) => Promise<ResultType<unknown, CallError>>;` | Sends one authority call and returns what came back — an HTTP client, a queue, a test double. | `packages/orpc/src/api.ts:89` |
| `@syncmesh/orpc` | `MutationDef` | interface | `interface MutationDef<I, T>` | _Interface; fields at source._ | `packages/orpc/src/api.ts:59` |
| `@syncmesh/orpc` | `Permissions` | interface | `interface Permissions` | What 'useCan' reads, bound to this api's instance so a component names no mesh and no instance. | `packages/orpc/src/api.ts:184` |
| `@syncmesh/orpc` | `ProcedureDef` | type | `type ProcedureDef = \| QueryDef<never, unknown> \| MutationDef<never, unknown> \| AuthorityDef<never, unknown>;` | _Type alias (see signature)._ | `packages/orpc/src/api.ts:114` |
| `@syncmesh/orpc` | `QueryDef` | interface | `interface QueryDef<I, T>` | _Interface; fields at source._ | `packages/orpc/src/api.ts:53` |
| `@syncmesh/orpc` | `QueryCall` | interface | `interface QueryCall<T>` | A read that has not run. | `packages/orpc/src/api.ts:36` |
| `@syncmesh/orpc` | `Router` | interface | `interface Router` | _Interface; fields at source._ | `packages/orpc/src/api.ts:118` |
| `@syncmesh/orpc` | `SyncSource` | interface | `interface SyncSource` | Where each row's write has reached, bound to this api's mesh — 'useSyncOf' reads it, and the subscription is what turns a recei... | `packages/orpc/src/api.ts:196` |
| `@syncmesh/orpc` | `WriteResult` | interface | `interface WriteResult<T>` | What a mutation hands back: what the handler returned, and the event the transaction became. | `packages/orpc/src/api.ts:23` |
| `@syncmesh/orpc` | `authority` | const | `{ input: <S extends StandardSchemaV1>(schema: S) => { returns: <T>() => AuthorityDef<Output<S>, T>; }; returns: <T>() => AuthorityDef<void, T>; }` | Declares a call the server implements. | `packages/orpc/src/api.ts:107` |
| `@syncmesh/orpc` | `meshApi` | function | `<R extends Router, PC extends PresenceMap = Record<string, never>>(mesh: Mesh<SqlDialect, PC>, router: R, options?: { readonly instance?: string \| undefined; readonly link?: AuthorityLink \| undefin...` | Binds a router to one mesh and one instance: 'api.books.list(…)', 'api.books.create(…)'. | `packages/orpc/src/api.ts:251` |
| `@syncmesh/orpc` | `mutation` | const | `{ input: <S extends StandardSchemaV1>(schema: S) => { handler: <T>(run: (args: { readonly input: Output<S>; readonly mesh: { db: SqliteMeshDb; read: <T extends SQLiteTable>(table: T) => SubqueryWit...` | A write that runs on this device, inside one transaction, as one event. | `packages/orpc/src/api.ts:166` |
| `@syncmesh/orpc` | `query` | const | `{ input: <S extends StandardSchemaV1>(schema: S) => { handler: <T>(run: (args: { readonly input: Output<S>; readonly mesh: { db: SqliteMeshDb; read: <T extends SQLiteTable>(table: T) => SubqueryWit...` | A read that runs **on this device**, against local SQLite, with no network in it. | `packages/orpc/src/api.ts:154` |
| `@syncmesh/orpc` | `Caller` | interface | `interface Caller` | Who is calling, as your auth established it. | `packages/orpc/src/index.ts:33` |
| `@syncmesh/orpc` | `CallerContext` | interface | `interface CallerContext` | _Interface; fields at source._ | `packages/orpc/src/index.ts:42` |
| `@syncmesh/orpc` | `MeshContext` | interface | `interface MeshContext<D extends SqlDialect = "sqlite">` | What 'withMesh' adds: the Drizzle surface, pinned to the caller's instance and acting as the caller. | `packages/orpc/src/index.ts:47` |
| `@syncmesh/react` | `LiveCall` | interface | `interface LiveCall<T>` | The slice of a bound call these hooks need. | `packages/react/src/use-live-query.ts:10` |
| `@syncmesh/react` | `LiveResult` | interface | `interface LiveResult<T>` | React Query's names, minus what a live query makes meaningless (D26). | `packages/react/src/use-live-query.ts:18` |
| `@syncmesh/react` | `useLiveQuery` | function | `<T>(call: LiveCall<T>): LiveResult<T>` | A procedure's read as React state: one subscription per distinct question, one render per fold batch that changed the rows — wh... | `packages/react/src/use-live-query.ts:57` |
| `@syncmesh/react` | `PresenceTopic` | interface | `interface PresenceTopic<P>` | The slice of a presence topic the hook reads — 'mesh.presence("board:b1").cursor'. | `packages/react/src/use-presence.ts:4` |
| `@syncmesh/react` | `usePresence` | function | `<P>(topic: PresenceTopic<P>): readonly P[]` | Everyone at a presence topic, as React state: re-renders when anyone's value changes or expires, and not otherwise. | `packages/react/src/use-presence.ts:19` |
| `@syncmesh/react` | `CanSource` | interface | `interface CanSource<R>` | The slice of a mesh the hook reads: 'can', and the grant stream that changes its answer. | `packages/react/src/use-can.ts:4` |
| `@syncmesh/react` | `SyncSource` | interface | `interface SyncSource` | Where a row's write has reached; '@syncmesh/orpc''s 'api.$sync' satisfies this structurally. | `packages/react/src/use-sync-of.ts:4` |
| `@syncmesh/react` | `SyncState` | type | `type SyncState = "local" \| "delivered" \| "remote";` | _Type alias (see signature)._ | `packages/react/src/use-sync-of.ts:9` |
| `@syncmesh/react` | `useSyncOf` | function | `(source: SyncSource, table: string, key: string): SyncState \| undefined` | Where one row's write has reached, as React state — '"local"' until a peer's cursors cover the event, then '"delivered"'; '"rem... | `packages/react/src/use-sync-of.ts:27` |
| `@syncmesh/react` | `useCan` | function | `<R>(mesh: CanSource<R>, what: '${string}.${string}', row?: R \| undefined): boolean` | 'mesh.can' as React state: re-evaluated when a grant registers — the moment an onboarding grant lands, every gated button flips... | `packages/react/src/use-can.ts:16` |
| `@syncmesh/cdc` | `ChangeMessage` | type | `type ChangeMessage = \| { readonly t: "begin" } /** No key: it is the primary-key column of the collection this table feeds, and nowhere else. */ \| { readonly t: "insert"; readonly table: string; re...` | Transaction-framed, because that framing is already our event boundary (D1): everything between 'begin' and 'commit' is one com... | `packages/cdc/src/source.ts:66` |
| `@syncmesh/cdc` | `ChangeSource` | interface | `interface ChangeSource` | _Interface; fields at source._ | `packages/cdc/src/source.ts:101` |
| `@syncmesh/cdc` | `ChangeStream` | interface | `interface ChangeStream` | _Interface; fields at source._ | `packages/cdc/src/source.ts:89` |
| `@syncmesh/cdc` | `SourceRow` | type | `type SourceRow = Readonly<Record<string, CellValue>>;` | One row as the database sent it: its own column names, its own values, nothing checked yet. | `packages/cdc/src/source.ts:59` |
| `@syncmesh/cdc` | `TableRead` | interface | `interface TableRead` | Every row of one table as the database holds it *now*, for the first sync of a source that has no watermark yet — RFC-0019's sc... | `packages/cdc/src/source.ts:116` |
| `@syncmesh/cdc` | `Watermark` | type | `type Watermark = Brand<string, "Watermark">;` | Where a source got to, in its own terms: a Postgres LSN, an outbox row id, a counter. | `packages/cdc/src/source.ts:32` |
| `@syncmesh/cdc` | `InvalidWatermark` | class | `class InvalidWatermark extends TaggedError("InvalidWatermark")<{ input: string; message: string; }>` | _Tagged error value `InvalidWatermark`._ | `packages/cdc/src/source.ts:34` |
| `@syncmesh/cdc` | `compareWatermark` | const | `(a: Watermark, b: Watermark): Ordering` | Stream order, which for a watermark is lexicographic order — the port's one assumption. | `packages/cdc/src/source.ts:55` |
| `@syncmesh/cdc` | `parseWatermark` | function | `(input: string): Result<Watermark, InvalidWatermark>` | A watermark from its text. | `packages/cdc/src/source.ts:44` |
| `@syncmesh/cdc` | `ChangeMapping` | interface | `interface ChangeMapping` | Which collection one database table feeds, and how a row of it finds the instance it lives in. | `packages/cdc/src/mapping.ts:17` |
| `@syncmesh/cdc` | `ChangeMappings` | type | `type ChangeMappings = Readonly<Record<string, ChangeMapping>>;` | Keyed by the database's own table name. | `packages/cdc/src/mapping.ts:32` |
| `@syncmesh/cdc` | `meshCells` | function | `(collection: Table<Readonly<Record<string, AnyColumn>>, string>, row: Readonly<Record<string, CellValue>>): Row` | The source's row as the collection's cells: every column the manifest declares, and nothing else. | `packages/cdc/src/mapping.ts:41` |
| `@syncmesh/cdc` | `meshKey` | function | `(collection: Table<Readonly<Record<string, AnyColumn>>, string>, row: Readonly<Record<string, CellValue>>): Result<RowKey, RowUnreadable>` | The key an inserted row is filed under: its primary-key cell, checked against that column. | `packages/cdc/src/mapping.ts:51` |
| `@syncmesh/cdc` | `partitionOf` | function | `(table: string, key: RowKey, mapping: ChangeMapping, row: Readonly<Record<string, CellValue>>): Result<PartitionKey, RowUnplaceable>` | Where the mapping says this row lives. | `packages/cdc/src/mapping.ts:69` |
| `@syncmesh/cdc` | `CaptureError` | type | `type CaptureError = \| SchemaDrift \| TruncateRefused \| RowUnplaceable \| RowUnreadable \| EventRefused \| SourceFailed \| InvalidWatermark;` | _Type alias (see signature)._ | `packages/cdc/src/errors.ts:77` |
| `@syncmesh/cdc` | `EventRefused` | class | `class EventRefused extends TaggedError("EventRefused")<{ source: string; partition: string; cause: MutateError; message: string; }>` | The engine refused the event, or could not store it. | `packages/cdc/src/errors.ts:63` |
| `@syncmesh/cdc` | `RowUnplaceable` | class | `class RowUnplaceable extends TaggedError("RowUnplaceable")<{ table: string; key: string; message: string; }>` | A row nothing could place: the mapping's 'partition' returned nothing for it, or returned something that is not a 'kind:id'. | `packages/cdc/src/errors.ts:45` |
| `@syncmesh/cdc` | `RowUnreadable` | class | `class RowUnreadable extends TaggedError("RowUnreadable")<{ table: string; cause: RowError; message: string; }>` | A source row that is not a row of the collection it feeds: a missing key, a wrong kind. | `packages/cdc/src/errors.ts:52` |
| `@syncmesh/cdc` | `SchemaDrift` | class | `class SchemaDrift extends TaggedError("SchemaDrift")<{ source: string; table: string; detail: string; message: string; }>` | The database changed its own shape and told us. | `packages/cdc/src/errors.ts:20` |
| `@syncmesh/cdc` | `SourceFailed` | class | `class SourceFailed extends TaggedError("SourceFailed")<{ source: string; message: string; cause: unknown; }>` | The stream itself failed — the connection dropped, the iterator threw. | `packages/cdc/src/errors.ts:71` |
| `@syncmesh/cdc` | `TruncateRefused` | class | `class TruncateRefused extends TaggedError("TruncateRefused")<{ table: string; rows: number; limit: number; message: string; }>` | A 'truncate' that would emit more tombstones than the cap allows, or one on a bridge that never opted in. | `packages/cdc/src/errors.ts:33` |
| `@syncmesh/cdc` | `HeldRows` | interface | `interface HeldRows` | What the engine already holds, for the two messages that cannot say it themselves. | `packages/cdc/src/plan.ts:19` |
| `@syncmesh/cdc` | `PlanDeps` | interface | `interface PlanDeps` | _Interface; fields at source._ | `packages/cdc/src/plan.ts:26` |
| `@syncmesh/cdc` | `PlannedEvent` | interface | `interface PlannedEvent` | One partition's share of a transaction: exactly the changes one signed event will carry. | `packages/cdc/src/plan.ts:13` |
| `@syncmesh/cdc` | `planTransaction` | function | `(deps: PlanDeps, messages: readonly ChangeMessage[]): Result<readonly PlannedEvent[], CaptureError>` | One transaction's messages as the changes each partition's event will carry. | `packages/cdc/src/plan.ts:63` |
| `@syncmesh/cdc` | `ApplyDeps` | interface | `interface ApplyDeps` | _Interface; fields at source._ | `packages/cdc/src/apply.ts:14` |
| `@syncmesh/cdc` | `applyPlan` | function | `(deps: ApplyDeps, events: readonly PlannedEvent[], carry: Watermark \| null): Promise<Result<number, CaptureError>>` | One transaction as one signed event per partition, with the watermark riding the **last** of them — the same commit, which is t... | `packages/cdc/src/apply.ts:43` |
| `@syncmesh/cdc` | `heldRows` | const | `(engine: Engine): HeldRows` | What the plan needs to read out of the engine: where a row lives, and which rows are live. | `packages/cdc/src/apply.ts:106` |
| `@syncmesh/cdc` | `writeWatermark` | function | `(deps: ApplyDeps, at: Watermark): Promise<Result<void, CaptureError>>` | The watermark with no change to ride: what closes a backfill, where the inserts are already durable in their own events and onl... | `packages/cdc/src/apply.ts:85` |
| `@syncmesh/cdc` | `CDC_TABLE` | const | `TableName` | The watermark is **our** state, not the source's, so it lives where the rest of our state does: a reserved row the authority si... | `packages/cdc/src/watermark.ts:27` |
| `@syncmesh/cdc` | `storedWatermark` | function | `(engine: Engine, source: string): Watermark \| null` | Where this source was last read to, as the log holds it — 'null' when it has never been read, which is the resume that means "f... | `packages/cdc/src/watermark.ts:38` |
| `@syncmesh/cdc` | `watermarkCells` | const | `(source: string, at: Watermark): Row` | The '_cdc' row as cells, for the event that carries it. | `packages/cdc/src/watermark.ts:46` |
| `@syncmesh/cdc` | `watermarkKey` | const | `(source: string): RowKey` | The row a source's position is filed under: the source's own name, one row per reader. | `packages/cdc/src/watermark.ts:30` |
| `@syncmesh/cdc` | `CaptureOptions` | interface | `interface CaptureOptions` | _Interface; fields at source._ | `packages/cdc/src/capture.ts:23` |
| `@syncmesh/cdc` | `CaptureReport` | interface | `interface CaptureReport` | _Interface; fields at source._ | `packages/cdc/src/capture.ts:38` |
| `@syncmesh/cdc` | `RunningCapture` | interface | `interface RunningCapture` | _Interface; fields at source._ | `packages/cdc/src/capture.ts:45` |
| `@syncmesh/cdc` | `startCapture` | function | `(options: CaptureOptions): Promise<Result<RunningCapture, CaptureError>>` | The bridge: a database's committed transactions as signed events, one per partition touched. | `packages/cdc/src/capture.ts:66` |
| `@syncmesh/cdc` | `BackfillDeps` | interface | `interface BackfillDeps` | _Interface; fields at source._ | `packages/cdc/src/backfill.ts:12` |
| `@syncmesh/cdc` | `runBackfill` | function | `(deps: BackfillDeps): Promise<Result<Watermark, CaptureError>>` | The first sync of a source that has never been read: current state as inserts, then a stream that starts where the read did. | `packages/cdc/src/backfill.ts:32` |
| `@syncmesh/cdc` | `ManualChangeSource` | interface | `interface ManualChangeSource` | _Interface; fields at source._ | `packages/cdc/src/manual.ts:14` |
| `@syncmesh/cdc` | `ManualOptions` | interface | `interface ManualOptions` | _Interface; fields at source._ | `packages/cdc/src/manual.ts:31` |
| `@syncmesh/cdc` | `ManualTx` | interface | `interface ManualTx` | What one transaction did, in the source's own terms; the bridge maps it to collections. | `packages/cdc/src/manual.ts:6` |
| `@syncmesh/cdc` | `manualChangeSource` | function | `(options: ManualOptions): ManualChangeSource` | The source for a database that cannot stream: your app calls it when it writes. | `packages/cdc/src/manual.ts:56` |
| `@syncmesh/cdc` | `CdcRules` | interface | `interface CdcRules` | _Interface; fields at source._ | `packages/cdc/src/rules.ts:5` |
| `@syncmesh/cdc` | `cdcAllow` | const | `(rules: CdcRules): AllowBlock` | The rules a CDC-backed collection needs: the authority writes it, whoever 'read' names reads it, and nothing else is permitted ... | `packages/cdc/src/rules.ts:40` |
| `@syncmesh/postgres` | `postgresDriver` | function | `(sql: PostgresClient): PostgresDriver` | A 'SqlDriver' over a postgres.js client. | `adapters/postgres/src/index.ts:55` |
| `@syncmesh/postgres` | `pgliteDriver` | function | `(db: PgliteClient): PostgresDriver` | A 'SqlDriver' over PGlite: the same Postgres dialect with no server — what this adapter's own contract suite runs on, and enoug... | `adapters/postgres/src/index.ts:83` |
| `@syncmesh/postgres` | `PostgresQuerier` | interface | `interface PostgresQuerier` | What this adapter needs from a postgres.js client — the 'sql' an app already hands to 'drizzle-orm/postgres-js', so the mesh's ... | `adapters/postgres/src/index.ts:9` |
| `@syncmesh/postgres` | `PostgresClient` | interface | `interface PostgresClient` | _Interface; fields at source._ | `adapters/postgres/src/index.ts:16` |
| `@syncmesh/postgres` | `PgliteClient` | interface | `interface PgliteClient` | The subset of a PGlite instance the driver uses: Postgres in-process, for tests and small tools. | `adapters/postgres/src/index.ts:23` |
| `@syncmesh/postgres` | `PgliteTransaction` | interface | `interface PgliteTransaction` | _Interface; fields at source._ | `adapters/postgres/src/index.ts:33` |
| `@syncmesh/sqlite-bun` | `bunSqliteDriver` | function | `(path: string): SqliteDriver` | Opens 'path' with 'bun:sqlite' as a driver for '@syncmesh/storage'. | `adapters/sqlite-bun/src/index.ts:18` |
| `@syncmesh/sqlite-bun` | `defaultStore` | function | `(options: DefaultStoreOptions): Promise<Result<Stores, StoreFailure>>` | The durable default on Bun: event log and persisted state in one SQLite file, the directory created if missing. | `adapters/sqlite-bun/src/index.ts:44` |
| `@syncmesh/sqlite-bun` | `DefaultStoreOptions` | interface | `interface DefaultStoreOptions` | _Interface; fields at source._ | `adapters/sqlite-bun/src/index.ts:32` |
| `@syncmesh/sqlite-node` | `nodeSqliteDriver` | function | `(path: string): SqliteDriver` | Opens 'path' with 'node:sqlite' as a driver for '@syncmesh/storage'. | `adapters/sqlite-node/src/index.ts:15` |
| `@syncmesh/sqlite-node` | `defaultStore` | function | `(options: DefaultStoreOptions): Promise<Result<Stores, StoreFailure>>` | The durable default on Node: event log and persisted state in one SQLite file, the directory created if missing. | `adapters/sqlite-node/src/index.ts:47` |
| `@syncmesh/sqlite-node` | `DefaultStoreOptions` | interface | `interface DefaultStoreOptions` | _Interface; fields at source._ | `adapters/sqlite-node/src/index.ts:35` |
| `@syncmesh/cloudflare-do` | `DurableSqlStorage` | interface | `interface DurableSqlStorage` | The slice of 'ctx.storage.sql' a room needs. | `adapters/cloudflare-do/src/driver.ts:15` |
| `@syncmesh/cloudflare-do` | `DurableSqlValue` | type | `type DurableSqlValue = ArrayBuffer \| string \| number \| null;` | A value the Durable Object's SQLite takes and hands back. | `adapters/cloudflare-do/src/driver.ts:8` |
| `@syncmesh/cloudflare-do` | `doSqliteDriver` | function | `(sql: DurableSqlStorage): SqliteDriver` | 'ctx.storage.sql' as the driver '@syncmesh/storage' runs its statements through, so a Durable Object's room log is the same SQL... | `adapters/cloudflare-do/src/driver.ts:80` |
| `@syncmesh/cloudflare-do` | `DurableWebSocket` | interface | `interface DurableWebSocket` | The half of a hibernatable WebSocket a room touches. | `adapters/cloudflare-do/src/socket.ts:16` |
| `@syncmesh/cloudflare-do` | `durableRelaySocket` | function | `(ws: DurableWebSocket): RelaySocket` | A Durable Object's WebSocket as the room's send port. | `adapters/cloudflare-do/src/socket.ts:32` |
| `@syncmesh/cloudflare-do` | `DurableRelayContext` | interface | `interface DurableRelayContext` | What a Durable Object hands its room: its SQLite, and the two calls that make a socket hibernatable. | `adapters/cloudflare-do/src/host.ts:21` |
| `@syncmesh/cloudflare-do` | `RelayDurableHost` | interface | `interface RelayDurableHost` | The three callbacks of a hibernating WebSocket object, already wired to a room. | `adapters/cloudflare-do/src/host.ts:54` |
| `@syncmesh/cloudflare-do` | `RelayDurableHostOptions` | interface | `interface RelayDurableHostOptions` | _Interface; fields at source._ | `adapters/cloudflare-do/src/host.ts:27` |
| `@syncmesh/cloudflare-do` | `relayDurableHost` | function | `(ctx: DurableRelayContext, options?: RelayDurableHostOptions): RelayDurableHost` | D09-C: the room mounted in one actor. | `adapters/cloudflare-do/src/host.ts:114` |
| `@syncmesh/conformance` | `WireVector` | interface | `interface WireVector` | _Interface; fields at source._ | `testing/conformance/src/vectors.ts:3` |
| `@syncmesh/conformance` | `WireVectors` | interface | `interface WireVectors` | _Interface; fields at source._ | `testing/conformance/src/vectors.ts:9` |
| `@syncmesh/conformance` | `wireVectors` | const | `WireVectors` | _Constant / helper (see signature)._ | `testing/conformance/src/vectors.ts:14` |
| `@syncmesh/conformance` | `Verdict` | type | `type Verdict = { readonly ok: true } \| { readonly ok: false; readonly reason: string };` | _Type alias (see signature)._ | `testing/conformance/src/harness.ts:12` |
| `@syncmesh/conformance` | `WireCodec` | interface | `interface WireCodec<Event>` | What a wire implementation exposes to be checked: this repo fills it in, a port reimplements it. | `testing/conformance/src/harness.ts:6` |
| `@syncmesh/conformance` | `checkVector` | function | `<Event>(codec: WireCodec<Event>, v: WireVector): Verdict` | Decode → re-encode must reproduce 'coreHex' exactly, and the signature must verify. | `testing/conformance/src/harness.ts:15` |

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

syncmesh is that kind of engine already, so this reads as a self-review: what holds up, what to fix before anything depends on it, and what is still undecided.

### Steal (keep)

- **Signed per-author logs with byte-preserving relay** (§3, §9): `[core, sig]` envelopes, arrival bytes kept beside the decoded event so an older build forwards a newer build's event unchanged (`wire/src/envelope.ts:42-114`). Unknown keys, change kinds and tables are parked rather than dropped (§2). This is the right forward-compatibility base for a mesh.
- **Contiguous cursors plus an `ahead` set, with a holdback gap rule** (§9, `engine/src/coverage.ts`, `transport/src/holdback.ts`): a MAX cursor would jump a lost frame; this does not.
- **Cell-level, max-based joins** (§8, `kernel/src/apply.ts`): commutative and idempotent, so snapshots, repair and replay all reuse one merge.
- **One validator, run identically on every peer, with the rules shipped as data and deployable by sync** (`_policy`, §4): enforcement and UI `can()` read the same doc (but see N13).
- **Change capture under the app's own ORM** (§6, `storage/src/capture.ts`): app writes stay plain Drizzle; one transaction becomes one event with net per-row effects and only the changed columns in an update.
- **Live queries as exact table-level invalidation with structural sharing** (§5, `drizzle/src/live.ts`, `drizzle/src/equal.ts`) and a `settled()` that distinguishes "empty" from "not yet heard from the relay" (`client/src/transports.ts:162-168`).
- **Shipped conformance suites** (§15): `driverTests`, `transportTests`, wire vectors, chaos harness with a ledger and an oracle.

### Avoid (fix before relying on it)

Each item points at the §7 finding that motivates it.

1. **Authorization only on the write path, only at receivers** (§4, P1, P2, N2). The relay accepts and serves anything signed; any framed-link peer serves its whole state. A server-authority design needs the relay (or the authority) to run the ladder on ingest and a read policy on catch-up, and links need a grant check at handshake.
2. **Unauthenticated identity claims on the wire**: relay `join.peerId` (P2), `cursors.from` (N7), grant-cache `device` (P3), presence values (N9). Bind each to a signature or to the authenticated session.
3. **State that bypasses the ladder**: `installSnapshot`, `repairRows`, `adoptCoverage` (N1, §7.2 F). At minimum, accept snapshots only when requested and only from the authority; better, sign snapshots.
4. **Author-chosen time as a security input** (N3, N4): set `maxDrift` by default and reject far-future stamps at admit; judge revocation/grace by something the author cannot choose (receipt at the authority, or a signed epoch).
5. **Policy semantics**: `cell()` patch-first (P4), default-allow when rules are absent or no issuer is set (P6), no immutable columns and no PK↔RowKey binding (P5, N5). Rules should see `row` and `patch` separately (e.g. `owner` on the stored row, `patchOnly` for what may change), and default to deny.
6. **Silent rejection** (P8, §7.4–7.6): no refusal frame, cursor pinned, infinite re-offer/re-page, divergence with no automatic rollback. A server authority needs a signed verdict (accept/refuse per event id) that the author folds, a `rejected` sync state, and a way to stop re-offering.
7. **Non-atomic write paths**: HTTP/SQL writer commits before the event exists (P9); concurrent `mutate` without `atomic` duplicates ids (N6, R1); the proxy `begin` race deadlocks (P10, R2). Put the capture commit, validation and append in one transaction and serialise `mutate` per engine.
8. **One grant per device, one issuer per mesh** (P7) and receiver-clock expiry that orphans history (N11): grants should be per (device, instance) and history validity should not depend on the grant still being live at the receiver.
9. **Tombstones that keep content** (N8) and RLS open for writes (P11).

### Open questions

- §7.5: What is the rollback model meant to be — authority `correct()` only, or an author-side rebase onto authority verdicts? Nothing in code implements the latter.
- §9: Feed-chain certificates, the snapshot join and divergence repair exist as engine/transport APIs but nothing in `client`/`relay` wires them (N15). Are they the intended join path?
- §2: How does an existing device database get a new column (N14)? There is no ALTER path and no schema version on the wire.
- §11: Multi-tab/multi-process use of one identity is unhandled; is "one process per identity" a requirement?
- §4: Should reads be enforced at the relay (the relay would then need keys or a policy oracle), or is "whoever can reach the room holds the room" the accepted threat model? The `RelayPosture` comment says posture is not confidentiality (`relay/src/posture.ts:8-9`), which matches the code.
- §8: Counters/sets are referenced in comments but not implemented; are they planned or removed?
- §3: Where does authentication of HTTP callers live? The demos trust headers or nothing (N12).
