# Evolu — engine dossier

- **Repo:** https://github.com/evoluhq/evolu
- **Commit:** `0c4430f9cc8d8ed92c55a83cca4bfa7c228f3f09` (2026-10-04)
- **Clone root:** `/tmp/evolu-20261005` — every `path:line` below is relative to it.
- **Versions:** `@evolu/common` 8.18.0 (`packages/common/package.json:3`), `@evolu/nodejs` 4.2.0,
  `@evolu/web` 3.4.1, `@evolu/react` 11.2.0, `@evolu/react-web` 3.2.0, `@evolu/react-native`
  16.1.1, `@evolu/vue` 2.1.0, `@evolu/svelte` 3.0.3, `@evolu/vitest` 2.0.2. Relay app:
  `apps/relay`.
- **Shape in one line:** every device is a full encrypted SQLite replica of the owners it uses;
  changes are per-row CRDT messages keyed by a hybrid logical clock, end-to-end encrypted with an
  owner key, and reconciled against one or more blind relays by range-based set reconciliation
  (RBSR). Relays can refuse a write (bad write key, quota) but never see or judge its content.

---

## 1. Topology and roles

- **Star around blind relays, many relays allowed.** Clients sync with relays; relays never sync
  with each other ("Relays don't need to sync with each other—clients using those relays will sync
  them eventually", `packages/common/src/local-first/Protocol.ts:9-13`). A client uploads to every
  open transport claimed for an owner and, when a frame from one relay stores new messages, starts a
  round through each other relay so data crosses relays via clients
  (`packages/common/src/local-first/Shared.ts:94-128`). Default transport is
  `wss://free.evoluhq.com` (`packages/common/src/local-first/Evolu.ts:1404`).
- **P2P is designed for, not built.** The protocol talks of initiator/non-initiator so "direct
  peer-to-peer (P2P) sync between clients will be possible without a relay"
  (`Protocol.ts:6-7`, TODO at `Protocol.ts:186-199`); `OwnerTransport` is only WebSocket, "in the
  future Bluetooth, LocalNetwork, etc." (`packages/common/src/local-first/Owner.ts:423-430`). Client
  storage's `validateWriteKey` is `constFalse` — "Not implemented yet"
  (`packages/common/src/local-first/Db.ts:982-983`), so a client cannot act as a non-initiator today.
- **Nobody is authoritative over content.** Each client decides acceptance: "acceptance belongs to
  clients and must not depend on an honest relay or its system clock" (`Timestamp.ts:98-100`). The
  relay is authoritative only over *storage admission*: write key and quota
  (`Protocol.ts:1449-1488`).
- **Processes (web):** one page-side `Evolu` instance per tab → a SharedWorker (one per build, holds
  an origin-wide lock, `Shared.ts:4-69`) → per-database DbWorkers hosted by a leader tab
  (`Shared.ts:56-59`, `Db.ts:224`). The SharedWorker owns WebSockets, routing and sync state; the
  DbWorker owns SQLite (`Db.ts:1-33`). React Native emulates the same layering in-process
  (`packages/react-native/src/shared.ts:47-60`).
- **Relay process:** Node `http` + `ws` server over better-sqlite3
  (`packages/nodejs/src/local-first/Relay.ts:105-413`), packaged as `apps/relay/src/index.ts:41-64`.

## 2. Data model and schema

- **Tables are a record of Standard Schema validators** — Evolu `Type`, Zod, Valibot, ArkType
  (`packages/common/src/local-first/Schema.ts:64-146`). Real user code
  (`examples/react-vite-pwa/src/components/EvoluMinimalExample.tsx:12-22`):

  ```ts
  const AppSchema = {
    todo: {
      id: Evolu.id("Todo"),
      title: Evolu.NonEmptyTrimmedString100,
      isCompleted: Evolu.nullOr(Evolu.SqliteBoolean),
    },
  };
  ```
- **Types:** whatever the validator outputs, as long as it is a `SqliteValue` (string, finite
  number, null, `Uint8Array`); booleans are `SqliteBoolean` 0/1 (`Schema.ts:69-73`). The wire codec
  specialises strings, ints, base64url, `Id`, JSON, ISO dates (`Protocol.ts:2476-2505`).
- **System columns** auto-added to every table: `createdAt`, `updatedAt` (both derived from the CRDT
  timestamp, not user-settable), `isDeleted` (soft delete), `ownerId` (`Schema.ts:440-462`,
  `Evolu.ts:526-529`). A `DbChange` carrying a system column is invalid
  (`packages/common/src/local-first/Storage.ts:488-503`).
- **Ids:** client-generated, 16 random bytes as 22-char base64url
  (`packages/common/src/Type.ts:7729-7771`); `createIdFromString` = first 16 bytes of SHA-256 for
  external keys (`Type.ts:7801-7807`); `id("Todo")` brands per table (`Type.ts:7922-7936`).
  `insert` omits id, `upsert` requires it (`Evolu.ts:1676-1679`, `Schema.ts:494-500`).
- **Relationships:** none declared. Joins are plain Kysely SQL; nested results via
  `evoluJsonArrayFrom` / `evoluJsonObjectFrom` (`packages/common/src/local-first/Query.ts:164-290`).
- **Uniqueness is forbidden:** unique indexes assert-fail "because they can prevent
  synchronization" (`Schema.ts:806-815`, `Evolu.ts:197-201`).
- **Local-only tables:** names starting with `_` are stored without a CRDT message and never sync
  (`Schema.ts:155-162`, `Db.ts:1182-1206`).
- **Schema evolution is append-only, no migrations.** `ensureSqliteSchema` creates missing tables and
  `alter table … add column … any`, drops/creates indexes, never drops columns
  (`Schema.ts:885-938`). Every non-id column reads as nullable in queries so old rows type-check
  (`Schema.ts:410-414`; example comment `EvoluMinimalExample.tsx:35-39`).
  - **Client N meets data from N+1:** a received column or table the local schema does not define
    goes to `evolu_message_quarantine` with `reason = Schema` instead of being dropped, is still
    served to other peers (`readDbChange` unions history and quarantine), and is applied
    automatically when a schema update defines it (`Db.ts:686-735`, `Db.ts:1052-1067`,
    `Schema.ts:363-377`, release at `Db.ts:742-790`).
  - **Client N+1 meets data from N:** missing columns are simply null.
  - **Values are not type-checked on receive.** `validateColumnValue(table, column, _value)` checks
    only that the table/column exists (`Db.ts:843-855`). Validation of values is the *caller's*
    job before mutating (`Schema.ts:472-474`); a collaborator can write any SQLite value into any
    column.
- **Internal format version** `dbVersion = 2` with forward migrations; a newer stored version
  refuses startup with `UnsupportedDbVersionError` (`Db.ts:4-33`, `Db.ts:201-217`,
  `Db.ts:548-610`).

## 3. Identity and auth

- **Credential = an owner secret.** `OwnerSecret` is 16–32 bytes of BIP-39 entropy (mnemonic
  12–24 words) (`Owner.ts:178-237`). SLIP-21 derives three values (`Owner.ts:239-257`):
  - `OwnerId` = first 16 bytes of `slip21(secret, ["Evolu","OwnerIdBytes"])` — public, pseudonymous.
  - `OwnerEncryptionKey` = 32 bytes — symmetric key for every change.
  - `OwnerWriteKey` = 16 bytes — rotatable bearer token for relay writes
    (`Owner.ts:158-176`).
- **Owner kinds** (`Owner.ts:259-421`): `AppOwner` (the user; keeps `mnemonic`), `ShardOwner`
  (deletable partition; `deriveShardOwner(appOwner, ["project", 1])` derives deterministically from
  the app owner's encryption key, `Owner.ts:367-377`), `SharedOwner` (collaborative read/write),
  `SharedReadonlyOwner` (id + encryption key, no write key, `Owner.ts:415-421`), `DeviceAppOwner`
  backed by SecureStore / WebAuthn PRF / Electron safeStorage (`Owner.ts:591-625`).
- **What the relay sees:** connection-level `OwnerId` in the URL query
  (`createOwnerWebSocketTransport`, `Owner.ts:502-508`), checked by the optional
  `isOwnerAllowed(ownerId, { signal })` before the WebSocket upgrade — 400 on unparsable id, 401 on
  `false`, 503 on throw (`packages/nodejs/src/local-first/Relay.ts:224-296`,
  `packages/common/src/local-first/Relay.ts:143-149`). Per-message: the `OwnerWriteKey`, compared
  with `timingSafeEqual` against the first key ever stored for that owner (trust on first use,
  `packages/common/src/local-first/Relay.ts:185-208`). The relay's own docs flag **write-key
  squatting**: whoever presents a key first for an `OwnerId` owns it on that relay
  (`Relay.ts:73-79`).
- **No tokens, no refresh, no external IdP.** There is no JWT path, no Better Auth / Clerk
  integration; the only hook is `isOwnerAllowed`, which receives only the OwnerId
  (`Relay.ts:143-149`). An app wanting paid tiers maps OwnerId → account in that callback
  (example `Relay.ts:128-132`). **UNVERIFIED** any integration elsewhere in the repo (grep for
  `clerk|better-auth` in `packages/` finds nothing).
- **Device identity:** a random 8-byte `NodeId` per database, persisted in the clock
  (`packages/common/src/local-first/Timestamp.ts:192-200`, `Timestamp.ts:329-343`). No device key
  pair; devices are indistinguishable to the relay.
- **At rest:** the local SQLite is encrypted with `appOwner.encryptionKey` via SQLite3
  MultipleCiphers (`PRAGMA cipher = 'sqlcipher'; PRAGMA key = "x'…'"`,
  `packages/web/src/Sqlite.ts:136-152`; Expo `packages/react-native/src/sqlite-drivers/createExpoSqliteDriver.ts:26`).
  `exportDatabase()` yields plaintext (`Evolu.ts:752-765`).

## 4. Permissions

- **Model: capabilities by key possession, enforced by cryptography, coarse to the owner.** Read =
  holding the owner encryption key; write = holding the write key *and* the encryption key. There
  are no row, column or table rules and no rule language.
- **Write enforcement point:** the relay, per request: `writeKey` validated before any message is
  stored; messages without a write key are rejected (`Protocol.ts:1449-1469`). Forging content is
  prevented independently by AEAD: each change embeds its timestamp inside the ciphertext, so a
  relay "can store bytes for the owner but cannot forge or move a change" (`Owner.ts:31-38`,
  `Protocol.ts:2368-2376`, check at `Protocol.ts:2438-2445`).
- **Read asymmetry:** reconciliation of ranges needs **no** write key on the relay side — the relay
  only checks the key `if (writeKey)` and when messages are present (`Protocol.ts:1449-1469`) — so
  anyone who knows an `OwnerId` (and passes `isOwnerAllowed`) can download all ciphertext. The
  client, by contrast, refuses to reconcile without a write key: `writeKey == null → "Readonly"`
  (`Protocol.ts:1283-1291`), so `SharedReadonlyOwner` today only receives broadcasts (TODO at
  `Protocol.ts:1284-1287`).
- **Default:** relay allows all owners when `isOwnerAllowed` is absent (`Relay.ts:54-56`,
  `apps/relay/src/index.ts:57-58`). Quota is `isOwnerWithinQuota(ownerId, requiredBytes)` per write
  batch (`packages/common/src/local-first/Storage.ts:58-116`).
- **Context variables:** `ownerId` (connection and message), `requiredBytes`. Nothing else.
- **Reusable building blocks:** owner kinds + `deriveShardOwner` paths are the only composition
  unit; revoking a collaborator = rotate write key (`createOwnerWriteKey`, `Owner.ts:170-176`) or
  move data to a new owner. Revoking *read* is impossible without a new encryption key / owner.
- **Known holes, documented in code:** fingerprints are XOR of truncated SHA-256 and are
  forgeable by any write-key holder, which can make a change silently stop syncing through a relay
  (`Storage.ts:296-318`); a write-key holder can pre-occupy a future timestamp with another device's
  NodeId, and the relay keeps the first change per timestamp (`Storage.ts:311-316`).

## 5. Reads and lookups

- **Query API = Kysely compiled to SQL, executed by Evolu.** `createQueryBuilder(schema)` returns
  `createQuery((db) => db.selectFrom("todo")…)`; the result is a serialized SQL string used as the
  query's identity (`Schema.ts:861-882`, Kysely `DummyDriver` at `Schema.ts:946-960`). The builder
  exposes only `selectFrom | fn | with | withRecursive` (`Schema.ts:434`), plus `evolu_history`
  and `evolu_message_quarantine` as queryable tables (`Schema.ts:415-433`).
- **By id:** an ordinary `where("id", "=", id)`; no dedicated `get`. Order/paginate in SQL.
- **Load:** `loadQuery(query): Promise<QueryRows<R>>` — always resolves, batched per microtask,
  promise cached and React-Suspense-friendly (`status/value` fields) (`Evolu.ts:592-641`,
  `Evolu.ts:1757-1778`).
- **Live:** `subscribeQuery(query)(listener) => Unsubscribe` + `getQueryRows(query)`
  (`Evolu.ts:684-750`, `Evolu.ts:1858-1906`). React: `useQuery`, `useQueries`,
  `useQuerySubscription` via `useSyncExternalStore` + `use()`
  (`packages/react/src/local-first/createEvoluBinding.ts:34-243`).
- **How changes reach a subscriber:** coarse re-execution. After every mutation the DbWorker re-runs
  all subscribed queries in the same transaction (`Db.ts:1170-1178`, `loadQueries` `Db.ts:1348`);
  after sync writes, the SharedWorker posts `RefreshQueries` and tabs re-query all subscribed
  queries (`Shared.ts:2524`, `Evolu.ts:1575-1582`). No dependency tracking.
- **Diffing and identity:** the SharedWorker diffs old vs new rows positionally — `replaceAll` if
  length changed, else `replaceAt` per changed row (`Query.ts:372-409`); the tab applies patches with
  `toSpliced`, so unchanged row objects keep identity (`Query.ts:411-424`). A subscriber fires only
  when the array reference changes (`Evolu.ts:1862-1868`).
- **First delivery:** subscribing alone does not load; `loadQuery` (or `useQuery`) does
  (`Evolu.ts:684-689`). A mutation's `onComplete` runs after subscribed queries reflect it
  (`Evolu.ts:1561-1571`).
- **Partial replication = owners.** No query-shaped subscription; a device syncs whole owners it
  `useOwner`s (`Evolu.ts:800-862`). `ShardOwner` is the partitioning tool (`Owner.ts:322-377`).

## 6. Writes

- **API:** `evolu.insert(table, values, { onComplete?, ownerId? })`, `update`, `upsert`; all
  synchronous, return `{ id }` (`Evolu.ts:424-555`, type `Schema.ts:502-513`). Delete is
  `update(table, { id, isDeleted: sqliteTrue })` (`Evolu.ts:504-507`). No raw SQL writes, by design
  ("Evolu does not use SQL for mutations to ensure data can be deterministically merged",
  `Schema.ts:473-478`).
- **One mutation = one CRDT message** holding all provided columns (`Schema.ts:478-480`), capped at
  `maxMutationSize = 640_000` bytes, measured by encoding a probe change; over-limit *throws
  synchronously* (`Evolu.ts:1015-1047`, `Evolu.ts:1729-1735`). `getMutationSize` lets the app check
  first (`Evolu.ts:557-590`).
- **Validation:** `DbChange.is` asserts shape (`Evolu.ts:1683-1696`); column values must be
  pre-validated by the caller (`Schema.ts:472-474`).
- **Batching/transactions:** mutations in one synchronous block are batched by microtask into one
  `Mutate` message and one SQLite transaction; "When one mutation cannot be stored, none of its
  batch is" (`Evolu.ts:1628-1648`, `Schema.ts:521-526`). No explicit transaction API.
- **Optimistic?** There is no optimism: the local write *is* the commit. The DbWorker stamps an HLC
  timestamp, applies LWW to the app table and history, re-runs queries, then the SharedWorker
  uploads (`Db.ts:1110-1180`, `Shared.ts:2651-2696`).
- **Return value:** `{ id }` immediately; completion via `onComplete` callback, never on failure
  (`Schema.ts:515-536`).

## 7. Backend ingest, rejection and rollback

**Transport and frame.** A binary WebSocket message carrying one `ProtocolMessage`:
`version | ownerId | messageType(0 Request) | hasWriteKey | writeKey? | subscriptionFlag |
messages[] | ranges[]` (`Protocol.ts:23-51`). Max 1 MB from clients; the Node relay sets
`maxPayload: defaultProtocolMessageMaxSize` and closes on larger (`Protocol.ts:332-344`,
`packages/nodejs/src/local-first/Relay.ts:165-169`). Each message is
`{ timestamp, change: nonce(24) | len | XChaCha20-Poly1305(ciphertext+tag) }`
(`Storage.ts:423-436`, `Protocol.ts:2337-2366`).

**Exact validation order on the relay** (`packages/common/src/local-first/Protocol.ts:1373-1548`,
driven by `packages/nodejs/src/local-first/Relay.ts:359-374`):

0. Before any frame: HTTP upgrade gate — parse `?ownerId=`, `isOwnerAllowed` (400/401/503 and
   socket destroyed) (`nodejs/.../Relay.ts:224-296`).
1. Size: `inputMessage.length > totalMaxSize` → `ProtocolInvalidDataError`, **no reply**
   (`Protocol.ts:1388-1399`).
2. Decode the whole message; malformed → `ProtocolInvalidDataError`, no reply, nothing applied
   (`Protocol.ts:1401-1402`, `Protocol.ts:1557`).
3. Other protocol version → reply with only `version | ownerId` (`Protocol.ts:1404-1413`).
4. Not a Request → invalid data, no reply (`Protocol.ts:1415-1421`).
5. Subscription flag applied **before** auth — subscribing needs no write key because broadcasts are
   ciphertext (`Protocol.ts:1436-1447`, rationale `Protocol.ts:53-63`).
6. If a write key is present: `storage.validateWriteKey` (TOFU insert or timing-safe compare);
   throw → `WriteError`, mismatch → `WriteKeyError` (`Protocol.ts:1449-1463`,
   `Relay.ts:185-208`).
7. If messages are present and no write key → `WriteKeyError` (`Protocol.ts:1465-1469`).
8. `storage.writeMessages`: dedupe by timestamp, skip timestamps already stored, sum ciphertext
   bytes, `isOwnerWithinQuota(ownerId, storedBytes + incoming)`; false → `StorageQuotaError` →
   `QuotaError`; SQLite failure → `UnknownError` → `WriteError`. Insert is one transaction, all or
   nothing for the batch (`packages/common/src/local-first/Relay.ts:210-323`,
   `Protocol.ts:1470-1494`).
9. Broadcast to other subscribed sockets **only after** a successful write
   (`Protocol.ts:1496-1522`); slow sockets with >16 MB unsent broadcasts are terminated
   (`nodejs/.../Relay.ts:327-349`, `:420`).
10. Reconcile ranges and answer (always, even empty, so the client can detect convergence); a
    storage failure during reconciliation → `SyncError` (`Protocol.ts:1524-1547`).

What the relay **never** checks: content, schema, timestamps or clock drift ("Relays store and
forward messages without checking clock drift", `Timestamp.ts:98-100`), per-row rights.

**Can it reject?** Yes, but only five codes (`Protocol.ts:462-472`): `WriteKeyError`,
`WriteError`, `QuotaError`, `SyncError`, plus version mismatch. Rejection is of the **whole
batch** for that owner on that relay.

**What the author sees.** Nothing at the call site — the mutation already returned `{ id }` and
`onComplete` already fired after the local commit. The client maps the code to a typed error
(`Protocol.ts:1240-1263`), which surfaces as the `failure` of that relay's route in `SyncState` and
as an `Error` `OwnerSyncStatus` (`Shared.ts:129-152`, `Shared.ts:800-892`,
`syncStateToOwnerSyncStatus` `Shared.ts:1055`). Relay problems are explicitly **not**
`EvoluError`s (`Evolu.ts:937-1001`). `ProtocolQuotaError` is the only actionable one: raise quota,
then `evolu.requestSync(ownerId)` (`Evolu.ts:864-902`, `Protocol.ts:525-540`).

**Rollback / rebase:** none. Local state is never reverted; there is no pending/confirmed
distinction. The quota docs say it plainly: "the affected device stops syncing because RBSR
requires both sides to converge—if the relay won't accept the client's data, they can never reach
the same state" (`Protocol.ts:528-532`).

**Queue after rejection:** there is no queue — the "outbox" is the set difference RBSR computes
each round. A failed route "requests one round through it. Any further failure before the route
settles requests no round of its own and waits for the next round another event requests", so a
persistent failure cannot loop (`Shared.ts:201-206`). The change is retried on reconnect, explicit
`requestSync`, a replacement leader tab, or new data arriving from another relay. Other relays are
unaffected.

**Incoming-side "rejection" (client as judge):** a change the client cannot decrypt, whose
embedded timestamp mismatches, or cannot decode is **skipped** (not stored, not even its timestamp)
and reported as the route's `skippedError`; the relay offers it again every round
(`Db.ts:986-1010`, `Owner.ts:31-38`, `Evolu.ts:973-994`). A change whose timestamp is >5 min
ahead of local system time is stored but **quarantined** (`TimestampDrift`), released at the next
DbWorker start once within range (`Timestamp.ts:63-147`, `Db.ts:1257-1300`, `Db.ts:792-840`).
Neither is an error to the author's device.

**Idempotency/dedup:** the HLC timestamp *is* the message id. Relay: `dedupeArray` by timestamp,
filter existing, `insert … on conflict do nothing` (`Relay.ts:212-243`, `:305-310`). Client:
`insertTimestamp` returns `isNew`; old timestamps are skipped, "making duplicate delivery and
retries idempotent" (`Db.ts:1243-1252`). A retried write after leader-tab replacement reuses
captured `{ clock, now }` so it reproduces the same timestamps (`Shared.ts:2599-2611`).

**Writes directly to a backend DB:** n/a — the relay holds only ciphertext keyed by
`(ownerId, timestamp)` in `evolu_message` (`Relay.ts:355-378`); a server process that wants to
write must hold the owner keys and run an Evolu client.

## 8. Conflict resolution and merge

- **LWW per column per row**, ordered by HLC `(millis, counter, nodeId)` (`Timestamp.ts:451-472`).
  Applied in SQL: upsert the column only if no history row for `(owner, table, id, column)` has
  `timestamp >= incoming` (`Db.ts:861-913`). Every column value ever written is kept in
  `evolu_history` (`Db.ts:641-675`) — "Time travel is available when last-write-win isn't desired".
- **HLC rules:** `sendTimestamp` = `max(now, last)` with 16-bit counter, rollover into next ms
  (`Timestamp.ts:512-534`); `receiveTimestamp` rejects remote drift >5 min before merging
  (`Timestamp.ts:567-584`, `defaultTimestampMaxDrift` `Timestamp.ts:282`). One clock per database,
  shared by all owners (`Timestamp.ts:36-38`).
- **Deletes:** soft, `isDeleted` is an ordinary LWW column; a later update can un-delete. Real
  deletion only by deleting an owner (`Owner.ts:10-13`, `Owner.ts:264-277`); `deleteOwner` /
  `deleteDatabase` currently `todo()` (`Evolu.ts:1918-1925`).
- **Counters, lists, text:** none. `ProtocolValueType` reserves "TODO: Operations (from 40)
  Increment, Decrement, Patch" (`Protocol.ts:2501-2503`).
- **Duplicate NodeId (restored backup on two phones)** can silently diverge or lose a write;
  detection is designed but deferred (`Timestamp.ts:192-240`).

## 9. Sync protocol

- **Wire:** custom binary, structure-aware (varint NonNegativeInt, delta-encoded millis, RLE for
  counters/NodeIds, MessagePack only for JSON/numbers) (`Protocol.ts:145-163`). Message types
  Request 0 / Response 1 / Broadcast 2 (`Protocol.ts:395-404`); subscription flags None/Subscribe/
  Unsubscribe (`Protocol.ts:442-452`).
- **RBSR (Negentropy-like):** the set is an owner's timestamps. Ranges are `Skip`, `Fingerprint`
  (12-byte XOR of truncated SHA-256 per timestamp) or `Timestamps` (explicit list)
  (`Storage.ts:296-416`). Upper bounds must not decrease; last range is `InfiniteUpperBound`
  (`Protocol.ts:45-50`). Each side answers ranges, splitting mismatching fingerprints, and sends
  messages the other lacks until fingerprints agree (`sync`, `Protocol.ts:1755-2110`).
- **Initial vs live:** the same algorithm. `createProtocolMessageForSync` sends the owner's full
  range split, no write key, optionally `Subscribe` (`Protocol.ts:730-751`); after that the relay
  pushes `Broadcast` frames of newly stored messages to subscribed sockets (`Protocol.ts:1496-1522`).
  Uploads of new local writes are a Request with messages + write key; if they do not fit 1 MB a
  random-fingerprint range forces another round (`Protocol.ts:594-650`).
- **Cursors/checkpoints:** none — stateless per message. "The protocol exchange is stateless per
  message and message writes are idempotent" (`Shared.ts:96-102`). Completion is *counted*, not
  correlated: outstanding Requests per owner and socket (`Shared.ts:153-200`).
- **Gaps/resumption:** any gap is closed by the next reconciliation round; reconnect resets counts
  and starts rounds (`Shared.ts:239-262`).
- **Storage for RBSR:** a SQL skiplist `evolu_timestamp(ownerId, t, h1, h2, c, l)` gives O(log n)
  fingerprints over index ranges, with append/prepend/insert strategies
  (`Storage.ts:562-600`, `Storage.ts:738-807`, `Storage.ts:809-864`).
- **Compaction / GC:** none. History and timestamps are append-only forever; the only reclaim is
  deleting a whole owner (`Owner.ts:259-277`, relay `deleteOwner` `Relay.ts:339-351`).
- **Versioning:** no negotiation; mismatch → `ProtocolVersionError` with `isInitiator` telling which
  side is old; client stops syncing that owner via that relay (`Protocol.ts:165-178`).
- **Partial sync:** per owner only.
- **Known weakness:** XOR fingerprints are not collision-resistant; a malicious write-key holder can
  hide a change from a relay forever, and "nothing reports it" (`Storage.ts:296-310`).

## 10. Storage

- **Client:** SQLite everywhere. Web: `@evolu/sqlite-wasm` with OPFS SAH-pool VFS wrapped by
  MultipleCiphers (`packages/web/src/Sqlite.ts:12-152`); in-memory when OPFS is unavailable
  (private browsing) and `devicePersistence` reports it (`Evolu.ts:393-422`, `Shared.ts:70-92`).
  React Native: expo-sqlite with `PRAGMA key` (`createExpoSqliteDriver.ts:15-30`). Node:
  better-sqlite3 (`packages/nodejs/src/Sqlite.ts`).
- **Client tables:** app tables (state), `evolu_history` (every column write — the log, minus
  ciphertext), `evolu_message_quarantine`, `evolu_timestamp` skiplist, `evolu_usage`,
  `evolu_config(clock)`, `evolu_version` (`Db.ts:613-740`, `Storage.ts:738-807`). Outgoing
  ciphertext is re-created on demand by `readDbChange` (`Db.ts:1052-1107`) — so the client keeps
  **log + state**, the relay keeps **log only**.
- **Relay tables:** `evolu_writeKey`, `evolu_message(ownerId, timestamp, change)`,
  `evolu_timestamp`, `evolu_usage` (`Relay.ts:355-378`). Relay DB is not encrypted at rest (it
  stores ciphertext anyway, `nodejs/.../Relay.ts:118`).

## 11. Offline and durability

- **Offline writes/reads:** total — the local DB is the source of truth; sync is a background
  reconciliation (`OwnerSyncStatus` docs: "Evolu stores changes in the local database before they
  sync, so sync needs no UI while it works", `Shared.ts:814-816`).
- **Restart recovery:** nothing to replay — unsent changes are the RBSR difference. The clock is
  persisted per write (`Db.ts:530-546`). Drift quarantine is released at DbWorker start
  (`Timestamp.ts:109-147`).
- **Multi-tab:** one SharedWorker per build; DbWorkers hosted by a tab elected via Web Locks; on leader
  loss a replacement starts and "other open tabs refresh their subscribed queries"
  (`Timestamp.ts:120-124`, `Shared.ts:56-59`). Cross-build exclusion with automatic reload of old
  tabs (`Shared.ts:4-56`). Tabs of one database get local `Broadcast` frames for sibling writes
  even with sockets closed (`Shared.ts:113-122`).
- **Durability caveats surfaced to apps:** `DevicePersistence = "Persisted" | "NotPersisted" |
  "Unknown"` (`Evolu.ts:913-932`); `navigator.storage.persist()` requested after first mutation
  (`packages/web/src/local-first/Evolu.ts:71-79`).

## 12. Transports

- **WebSocket only** (`Owner.ts:423-462`). Relays deduplicated and ref-counted across owners and
  tenants (`Evolu.ts:810-815`, `Shared.ts:94-128`).
- **Reconnect:** unlimited exponential backoff, 100 ms base, 30 s cap, full jitter; a connection
  healthy for 30 s resets backoff (`packages/common/src/WebSocket.ts:345-356`, `:496-557`). Rejected
  upgrades are indistinguishable from network failure in browsers, so they retry forever
  (`Owner.ts:445-454`).
- **Liveness:** relay pings every 30 s and terminates silent sockets
  (`nodejs/.../Relay.ts:47-66`, `:184-205`); client reconnects when a request has waited 90 s,
  doubling per timeout up to 24 min (`Shared.ts:239-262`, `Shared.ts:1465-1471`).
- **P2P (BLE, WebRTC, LAN):** none implemented (`Owner.ts:426`, `Protocol.ts:6-7`).

## 13. Presence, ephemeral state and blobs/files

- **Presence / ephemeral:** none. TODO: "Allow clients to broadcast messages that are not persisted
  by relays… cursor positions, typing indicators" (`Protocol.ts:195-198`).
- **Blobs:** `Uint8Array` column values only, bounded by `maxMutationSize`; "Large binary data, such
  as images or videos, does not belong in a single mutation; a chunked API for it is planned"
  (`Schema.ts:489-491`).

## 14. Errors, observability and devtools

- **App errors:** `EvoluError = OtherBuildRunningError | UnknownError | UnsupportedDbVersionError`
  in a shared `evoluError` store (`Evolu.ts:1000-1001`, `Evolu.ts:1056-1129`).
- **Sync errors:** typed per route in `SyncState` (transports, tenants, owners, routes with
  `failure` / `skippedError`) (`Shared.ts:557-790`); derived `OwnerSyncStatus` =
  `NoRelays | Syncing | Synced | Offline | Error` (`Shared.ts:892-917`), helpers
  `syncStateToOwnerSyncStatus`, `syncStateToRelaySyncStates`, `relaySyncStateToStatus`
  (`Shared.ts:1055-1220`). Snapshots share structure so `===` works (`Evolu.ts:1140-1146`).
- **Protocol errors:** `ProtocolVersionError | ProtocolInvalidDataError | ProtocolWriteKeyError |
  ProtocolWriteError | ProtocolSyncError | ProtocolQuotaError | ProtocolTimestampMismatchError`,
  plus `ProtocolChangeTooLargeError` (`Protocol.ts:477-592`).
- **Quarantine is state, queryable:** `evolu_message_quarantine` with `reason`, `origin`,
  `quarantinedAt` (`Schema.ts:311-395`).
- **Logging:** structured `Console` with child scopes and levels, console entries broadcast across
  tabs (`Evolu.ts:1269-1302`). Relay `/health` endpoint (`nodejs/.../Relay.ts:142-163`).
- **Devtools:** no inspector UI in the repo. `evolu_history` doubles as an audit log.

## 15. Testing

Shipped from `@evolu/common`: deterministic deps `testCreateDeps({ seed })` (seeded random, random
bytes, test console, leak detector, test time) (`packages/common/src/Task.ts:2339-2360`);
`testCreateTime({ startAt, autoIncrement })` with manual `advance()` (`Time.ts:240-280`);
`testCreateWebSocket`, `testSetupWebSocket` (`WebSocket.ts:628`, `:781`); `testSetupSqlite`
(`Sqlite.ts:423`); worker/channel fakes `testCreateWorker`, `testCreateSharedWorker`,
`testCreateMessageChannel`, `testCreateBroadcastChannel` (`Worker.ts:584-696`);
`testCreateLockManager` (`LockManager.ts:73`); fixtures `testAppOwner`, `testOwnerSecret`,
`testAppName`, `testEvoluSchema`, `testTodoId`, `testCreateCrdtMessage`,
`testFingerprintTimestamps` (`Owner.ts:217-320`, `Evolu.ts:365`, `Schema.ts:169-254`,
`Storage.ts:457`, `Storage.ts:1337`). `@evolu/vitest` adds `expectOk` / `expectErr`
(`packages/vitest/src/index.ts:16-29`). A real relay is a `createRelay({ port: 0 })` Task
(`nodejs/.../Relay.ts:105-112`). Protocol has a deterministic benchmark (rounds, bytes, SQL rows)
in CI (`AGENTS.md`, `bench/protocol`).

## 16. Public API catalog

Main `@evolu/common` entry re-exports the whole stdlib (Result, Task, Type, …) plus local-first
essentials (`packages/common/src/index.ts:7-125`); `@evolu/common/local-first` exports every
local-first module (`packages/common/src/local-first/index.ts:1-10`).

| package | export | signature (as declared) | purpose |
|---|---|---|---|
| common | `createEvolu` | `<S extends EvoluSchema>(schema, config: EvoluConfig) => Task<Evolu<S>, never, EvoluPlatformDeps>` (`Evolu.ts:1394-1398`) | create instance |
| common | `EvoluConfig` | `{ appName; appOwner; memoryOnly?; indexes?; onDatabaseDeleted?; onOwnerDeleted?; transports? }` (`Evolu.ts:126-326`) | config |
| common | `Evolu.insert/update/upsert` | `Mutation<S, Kind>` = `(table, values, options?) => { readonly id }` (`Schema.ts:502-513`) | writes |
| common | `Evolu.getMutationSize` | `(table, values) => PositiveInt` (`Evolu.ts:587-590`) | size check |
| common | `Evolu.loadQuery` | `<R>(query: Query<S,R>) => Promise<QueryRows<R>>` (`Evolu.ts:639-641`) | one-shot read |
| common | `Evolu.loadQueries` | `<Q>(queries: [...Q]) => [...QueriesToQueryRowsPromises<Q>]` (`Evolu.ts:680-682`) | batch read |
| common | `Evolu.subscribeQuery` | `(query) => (listener) => Unsubscribe` (`Evolu.ts:718-720`) | live |
| common | `Evolu.getQueryRows` | `<R>(query) => QueryRows<R>` (`Evolu.ts:750`) | snapshot |
| common | `Evolu.exportDatabase` | `() => Promise<Uint8Array<ArrayBuffer>>` (`Evolu.ts:765`) | plaintext export |
| common | `Evolu.deleteDatabase / deleteOwner` | `() => void` / `(owner: Owner) => void` — not implemented (`Evolu.ts:786-799`) | delete |
| common | `Evolu.useOwner` | `(owner: ReadonlyOwner \| Owner, transports?) => UnuseOwner` (`Evolu.ts:859-862`) | sync an owner |
| common | `Evolu.requestSync` | `(ownerId: OwnerId) => void` (`Evolu.ts:902`) | force round |
| common | `Evolu.devicePersistence` | `Promise<DevicePersistence>` (`Evolu.ts:422`) | persistence |
| common | `createEvoluDeps` | `(deps: EvoluPlatformDeps) => EvoluDeps` (`Evolu.ts:1254`) | platform glue |
| common | `maxMutationSize`, `AppName`, `testAppName` | constants/brands (`Evolu.ts:340-365`, `:1015`) | |
| common | `createAppOwner`, `createShardOwner`, `deriveShardOwner`, `createSharedOwner`, `createSharedReadonlyOwner` | `(secret: OwnerSecret) => …` / `(owner: AppOwner, path) => ShardOwner` (`Owner.ts:309-421`) | identities |
| common | `createOwnerSecret`, `mnemonicToOwnerSecret`, `ownerSecretToMnemonic`, `createOwnerWriteKey` | (`Owner.ts:175-237`) | keys |
| common | `createOwnerWebSocketTransport` | `(config: { url; ownerId }) => OwnerWebSocketTransport` (`Owner.ts:502-508`) | transport |
| common | `createQueryBuilder` | `<S>(schema: S) => CreateQuery<S>` (`Schema.ts:861`) | queries |
| common | `evoluJsonArrayFrom`, `evoluJsonObjectFrom`, `evoluJsonBuildObject`, `kyselySql` | Kysely helpers (`Query.ts:34-303`) | relations |
| common | `QuarantineReason`, `QuarantineOrigin` | persisted enums (`Schema.ts:363-395`) | quarantine |
| common | `Timestamp`, `timestampToTimestampBytes`, `timestampBytesToTimestamp` | (`Timestamp.ts:432-664`) | HLC |
| common | `id`, `createId`, `createIdFromString` | (`Type.ts:7767-7936`) | ids |
| common/local-first | `applyProtocolMessageAsClient` | `(input, options?) => Task<ApplyProtocolMessageAsClientResult, ProtocolError \| StorageWriteMessagesError, StorageDep>` (`Protocol.ts:1205-1214`) | client protocol |
| common/local-first | `applyProtocolMessageAsRelay` | `(input, options?, version?) => Task<ApplyProtocolMessageAsRelayResult, ProtocolInvalidDataError, StorageDep>` (`Protocol.ts:1373-1383`) | relay protocol |
| common/local-first | `createRelaySqliteStorage`, `createRelayStorageTables`, `RelayConfig` | (`Relay.ts:45-378`) | relay storage |
| common/local-first | `Storage`, `StorageConfig` | interfaces (`Storage.ts:58-252`) | storage port |
| common/local-first | `syncStateToOwnerSyncStatus`, `syncStateToRelaySyncStates`, `relaySyncStateToStatus` | (`Shared.ts:1055-1220`) | status |
| nodejs | `createRelay` | `(config: NodeJsRelayConfig) => Task<Relay, never, RelayDeps>` (`nodejs/src/local-first/Relay.ts:105-112`) | relay server |
| nodejs | `createRelayDeps` | `() => RelayDeps` (`:71`) | better-sqlite3 deps |
| web | `createWasmSqliteDriver`, `createRun`, worker helpers | (`packages/web/src/Sqlite.ts:38`, `Task.ts:46-52`, `Worker.ts:27-340`) | web platform |
| react-web | `createEvoluDeps` | `(deps?) => EvoluDeps` (`packages/web/src/local-first/Evolu.ts:85-90`, re-exported) | web deps |
| react | `createEvoluBinding` | `<S>() => ReactBinding<S>` with `EvoluContext, useEvolu, useQuery, useQueries, useQuerySubscription, useOwner, useOwnerSyncStatus` (`packages/react/src/local-first/createEvoluBinding.ts:34-149`) | React |
| react-native | `createEvoluDeps` (expo-sqlite), `lockManager`, `EvoluIdenticon`, `createRun` | (`packages/react-native/src/exports/expo-sqlite.ts:16`, `LockManager.ts:278`) | RN |
| vue / svelte | `provideEvolu`, `useEvolu`, `useQuery`, `useQueries`, `useOwner`, `useOwnerSyncStatus` | (`packages/vue/src/index.ts`) | bindings |
| vitest | `expectOk`, `expectErr` | (`packages/vitest/src/index.ts:16-29`) | test asserts |

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

**Steal**

- **HLC timestamp as the only message id, plus set reconciliation instead of cursors** (§8, §9).
  No outbox, no per-peer checkpoints: any two replicas (device–device over BLE, device–relay)
  converge by diffing timestamp sets. This is the most mesh-friendly protocol we have read; RBSR
  over a SQL skiplist is directly portable to our SQLite storage (§10).
- **Embed the timestamp inside the AEAD payload** so a relay or forwarder cannot move a change to
  another stamp (§4, §7). For us: sign `(stamp, row, values)` with Ed25519 inside the envelope.
- **Quarantine instead of drop** for unknown columns/tables and for future-drifted clocks, kept
  syncable and queryable (§2, §8). Gives forward-compatible schema evolution without migrations
  and makes clock skew visible state, not an error.
- **Per-route sync state with typed failures and a derived one-word status** (§14), and the rule
  that a persistent failure triggers one retry then waits for an external event (§7) — no hot
  retry loops on a relay that keeps saying no.
- **Count completion, don't correlate responses** (§9) — works for stateless frames over lossy
  links.
- **Mutation size cap measured with the real encoder** (§6) — every change fits one frame, which
  matters even more for BLE MTUs.
- **Deterministic test deps** (`testCreateDeps`, `testCreateTime`) (§15).

**Avoid**

- **No content authority anywhere** (§4, §7): relays judge only key + quota; rejection is
  per-batch, has no rollback, and blocks that device's sync to that relay until fixed. Our server
  authority must reject *individual* writes with a reason the author sees and a defined rebase.
- **Bearer write key with trust-on-first-use** (§3): squattable, not per-device, not revocable per
  member. Use per-device signing keys and grants.
- **Unauthenticated reads by OwnerId** on the relay (§4) — fine for ciphertext, wrong for a server
  that holds plaintext rows.
- **XOR fingerprints** (§9): forgeable by any writer; use a collision-resistant combine (or hash of
  sorted range) from day one, since changing it later is a protocol break.
- **No value validation on receive** (§2): any collaborator can write any type into any column.
- **No GC, soft delete only** (§8, §9): history grows forever; deletion only by abandoning an owner.

**Open questions**

- RBSR assumes both peers hold the *same* set; with partitions/grants in syncmesh, sets are
  per-scope — do we reconcile per (scope, owner) like Evolu reconciles per owner (§5, §9)?
- How does a server-authority rejection fit RBSR, where an un-acceptable change stays in the
  difference forever (Evolu's quota case, §7)? We need a tombstone/"rejected" record that both
  sides store so the sets converge.
- Clock drift policy: copy Evolu's 5-minute quarantine (§8) or let the authority restamp?
- Evolu's P2P is still TODO (§1, §12); none of its multi-tenant routing has been exercised over
  intermittent device-to-device links — what breaks when the "relay" is another phone?
