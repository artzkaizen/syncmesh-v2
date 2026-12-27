# RxDB — engine dossier

- **Repo:** https://github.com/pubkey/rxdb
- **Commit:** `51f4129c5b3c3ac8e3b260a40cec06d492ac0b6c` (2026-10-05)
- **Clone root:** `/tmp/rxdb-20261005` — bare `path:line` below is relative to it.
- **Version:** `rxdb` 17.5.0 (`package.json`).
- **Second clone (server):** https://github.com/pubkey/rxdb-server at
  `c48a0113384f3dfba0f568b347153f0d71313427`, cloned to `/tmp/rxdb-server-20261005`. Paths from it
  are prefixed `server:` (e.g. `server:src/plugins/server/endpoint-replication.ts:120`). Its
  `package.json` version field is the placeholder `0.0.0` (set by a release script).
- **Premium (closed):** `rxdb-premium/*` — production SQLite/OPFS/IndexedDB storages, sharding,
  worker/shared-worker storages, logger, flexsearch, Fastify/Koa server adapters. Only referenced,
  never read; the open-source tree carries a trial SQLite storage
  (`src/plugins/storage-sqlite/index.ts:43-56`) and a 13-collection cap without the premium flag
  (`src/plugins/utils/utils-premium.ts:5-6`). Nothing below describes premium internals.
- **Shape in one line:** a local NoSQL document database (JSON-Schema collections over a pluggable
  `RxStorage`) plus a generic **fork/master replication protocol**: the local storage is the fork,
  anything that implements `pull`/`push`/`stream$` is the master, and every disagreement — including
  a server refusal — is a *conflict* that a client-side conflict handler resolves.

---

## 1. Topology and roles

- **Fork ↔ master, per collection.** `replicateRxStorageInstance` replicates a `forkInstance`
  (local storage) with a `replicationHandler` (the master) using a `metaInstance` for bookkeeping
  (`src/replication-protocol/index.ts:70-131`, input type
  `src/types/replication-protocol.d.ts:110-131`: "All conflicts are solved on the fork and only
  resolved correct document data is written back to the parent"). The **master is authoritative**:
  the default conflict handler "will always drop the fork state and use the master state instead"
  (`src/replication-protocol/default-conflict-handler.ts:27-33`).
- **Client–server:** `replicateRxCollection({ pull, push })` adapts arbitrary backends
  (`src/plugins/replication/index.ts:785-863`). Shipped adapters: GraphQL, CouchDB, WebSocket,
  WebRTC, Firestore, NATS, Appwrite, Supabase, MongoDB, Google Drive, OneDrive (`src/plugins/replication-*/index.ts`).
  `rxdb-server` adds an Express HTTP/SSE endpoint whose backend is itself an RxDB database
  (`server:src/plugins/server/endpoint-replication.ts:43-276`).
- **Peer-to-peer:** `replicateWebRTC` builds a *pool*; for each connected pair a deterministic
  hash of the two storage tokens picks the master, and the other side runs a normal fork
  replication against the master's storage-backed handler
  (`src/plugins/replication-webrtc/index.ts:156-268`,
  `src/plugins/replication-webrtc/webrtc-helper.ts:23-33`). So P2P is a set of pairwise star
  relationships with an arbitrary authority per pair; changes travel transitively because a fork's
  pushes land in the master's storage and show up on its change stream to its other forks
  (`index.ts:199-216`).
- **Processes:** the RxDatabase in each tab/process; with `multiInstance` (default `true`) tabs share
  storage events over `BroadcastChannel` (`src/rx-storage-multiinstance.ts:27-70`) and only the
  elected leader replicates (`waitForLeadership = true`, `src/plugins/replication/index.ts:794`,
  `:865-883`; leader election via `broadcast-channel`, `src/plugins/leader-election/index.ts:6-35`).
  Optional servers: signaling server for WebRTC (`src/plugins/replication-webrtc/signaling-server.ts:28`,
  default `wss://signaling.rxdb.info/` at `connection-handler-simple-peer.ts:91-92`), the WebSocket
  replication server (`src/plugins/replication-websocket/websocket-server.ts:87-135`), or RxServer.

## 2. Data model and schema

- **Collections of JSON documents** declared with JSON Schema plus RxDB keys: `version`,
  `primaryKey` (string or composite `{ key, fields, separator }`), `properties`, `required`,
  `indexes`, `encrypted`, `keyCompression`, `attachments`, `crdt`
  (`src/types/rx-schema.d.ts:225-330`). Created via `db.addCollections({ name: { schema,
  migrationStrategies?, conflictHandler?, methods?, statics? } })`
  (`src/types/rx-collection.d.ts:28-58`, `src/rx-database.ts:333`).
- **Ids:** primary key supplied by the app (or composed from fields, `fillPrimaryKey`,
  `src/rx-collection.ts:455-462`); RxDB generates none.
- **Per-document metadata** stored with every doc: `_deleted`, `_attachments`, `_rev`
  (`"<height>-<token>"`, CouchDB-like) and `_meta.lwt` (last write time) plus optional `_meta.o`
  (origin tag of a replicated write) (`src/types/rx-storage.d.ts:12-43`,
  `src/types/rx-document.d.ts:55-75`). The storage wrapper stamps `lwt = now()` and
  `_rev = createRevision(databaseToken, previous)` on every write
  (`src/rx-storage-helper.ts:636-700`, `src/plugins/utils/utils-revision.ts:59-65`). `now()` is
  `Date.now()` plus a 0.01 ms sub-counter so it never repeats in-process
  (`src/plugins/utils/utils-time.ts:18-41`).
- **Relationships:** `ref` in schema + `doc.populate(path)` (`src/rx-document.ts:192`). No joins.
- **Validation is opt-in:** a storage wrapper (`wrappedValidateAjvStorage`,
  `src/plugins/validate-ajv/index.ts:58`) returns `status: 422` write errors
  (`src/plugin-helpers.ts:55-118`). Without it, nothing validates documents.
- **Migrations:** bump `version` and supply `migrationStrategies[v](oldDoc, collection)`; a
  strategy returning `null` deletes the doc (`src/plugins/migration-schema/migration-helpers.ts:132`).
  Migration copies old storage → new storage *with the replication protocol* (`keepMeta: true`) so
  `_meta.lwt` stays and replication checkpoints remain valid
  (`src/plugins/migration-schema/rx-migration-state.ts:262-272`, `:416-527`). Replication meta
  instances ("connected storages", which hold `assumedMasterState`) are migrated first
  (`rx-migration-state.ts:241-260`).
  - **Client on N+1 vs server on N:** the protocol has no schema handshake; pulled documents are
    written as-is to the fork, so an incompatible shape fails validation (422 →
    `RC_PULL` and the downstream throws, `src/replication-protocol/downstream.ts:499-517`) or is
    stored unvalidated. The doc says "RxDB assumes that you run the exact same migration on the
    servers and the clients… the replication pull-checkpoint will not be migrated"
    (`docs-src/docs/migration-schema.md:258-262`). `pull.modifier` / `push.modifier` are the
    only translation hooks (`src/types/plugins/replication.d.ts:59-95`).
  - **RxServer** versions URLs by schema version (`/<name>/<version>/pull|push|pullStream`) and
    answers older versions with **426**, which the client turns into `RC_OUTDATED` +
    `outdatedClient$` and cancels replication
    (`server:src/plugins/server/endpoint-replication.ts:60-62`, `:283-308`;
    `server:src/plugins/replication-server/helpers.ts:8-14`).

## 3. Identity and auth

- **Core has no identity.** Per-database random `token` and persisted `storageToken`
  (`src/rx-database.ts:125`, `:189-191`, `:269-274`) identify instances for revisions and WebRTC
  master election; they are not credentials.
- **Credentials are whatever the transport handler sends.** GraphQL: `headers`, `credentials`,
  `setHeaders()` at runtime (`src/plugins/replication-graphql/index.ts:70-115`). RxServer client:
  `headers` sent on fetch and on the SSE `EventSource` (`server:src/plugins/replication-server/index.ts:93-166`),
  `setHeaders()` for refresh (`:64-66`).
- **RxServer verification:** `authHandler(headers) => { data, validUntil }`, run per request; throw
  → 401 (`server:src/plugins/server/types.ts:59-69`, `server:src/plugins/server/helper.ts:36-55`).
  The SSE stream re-runs `authHandler` before *each* event and closes with 401 when it throws, so
  expiry is enforced on long-lived streams
  (`server:src/plugins/server/endpoint-replication.ts:225-238`). Default `authHandler` accepts
  everyone (`server:src/plugins/server/index.ts:17-22`).
- **Token refresh:** client side 401 → `unauthorized$` event + `RC_UNAUTHORIZED` thrown → normal
  retry loop every `retryTime`; app calls `setHeaders()` meanwhile
  (`server:src/plugins/replication-server/helpers.ts:15-20`, SSE reconnect `index.ts:169-174`).
- **WebSocket replication server:** the client sends an `auth` message with headers, which the
  server **ignores** (`if (message.method === 'auth') { return; }`,
  `src/plugins/replication-websocket/websocket-server.ts:102-104`;
  client `websocket-client.ts:63-72`). No auth at all.
- **WebRTC:** `isPeerValid(peer)` callback, cached per peer, gates both directions
  (`src/plugins/replication-webrtc/index.ts:131-137`, `:162-165`, `:306-318`). The Nostr
  connection handler exposes a peer's Nostr public key (`connection-handler-nostr.ts:125`);
  **UNVERIFIED** whether signaling messages are signed/verified end to end.
- **Better Auth / Clerk:** no integration in code; you parse a JWT inside `authHandler`
  (doc suggestion, `docs-src/docs/rx-server.md:192-198`).
- **Device keys:** none. Encryption at rest is password-based field encryption
  (`src/plugins/encryption-crypto-js/index.ts:31-62`).

## 4. Permissions

- **Core/client:** none. The fork accepts every pulled doc that passes optional validation.
- **RxServer (only enforcement point we can read):** declared per endpoint in TypeScript
  (`server:src/plugins/server/rx-server.ts:43-68`):
  - `queryModifier(authData, mangoQuery) => mangoQuery` — **query rewrite** for reads; also turned
    into a per-document matcher `getDocAllowedMatcher` used for writes and stream filtering
    (`server:src/plugins/server/types.ts:71-94`, `helper.ts:63-76`). `$regex` selectors are refused
    (`endpoint-replication.ts:66-71`).
  - `changeValidator(authData, { newDocumentState, assumedMasterState }) => boolean` — **per row**
    on push (`types.ts:96-105`).
  - `serverOnlyFields` — stripped on read, protected on write (`endpoint-replication.ts:72-83`,
    `:172-195`).
  Both must be **synchronous** (`docs-src/docs/rx-server.md:224`). Context = `authData.data`
  (whatever `authHandler` returned) + the document.
- **Read/write asymmetry:** reads are filtered (rows silently omitted), writes are all-or-nothing
  403 for the batch (see §7).
- **Default allow:** `queryModifier` defaults to identity, `changeValidator` to `() => true`
  (`server:src/plugins/server/rx-server.ts:58-61`).
- **Reusable building blocks:** none beyond plain functions; partial sync is "multiple replication
  states" each with its own `replicationIdentifier` and server-side filter
  (`docs-src/docs/partial-sync.md`, a pattern, no code).
- **WebRTC:** peer-level allow/deny only (`isPeerValid`). Any accepted peer can read and write
  everything in the collection.

## 5. Reads and lookups

- **Query API:** Mango queries — `collection.find({ selector, sort, skip, limit, index })`,
  `findOne(id | query)`, `findByIds(ids)`, `count()` (`src/rx-collection.ts:834-940`), returning
  `RxQuery` with `.exec()` and `.$` (`src/rx-query.ts:369-385`, `:150-213`). Query builder plugin
  for chaining (`src/plugins/query-builder`). Executed by the storage with a query planner
  (`src/query-planner.ts`).
- **By id:** `findOne(id)` / `findByIds` go through the document cache (`isFindOneByIdQuery`,
  `src/rx-query.ts:114-146`).
- **Live queries:** `query.$` subscribes to the collection's change-event bulks, then
  `_ensureEqual` either applies **EventReduce** (computes the new result set from the previous
  results plus change events without hitting storage) or re-executes
  (`src/rx-query.ts:150-213`, `:695-790`; `src/event-reduce.ts`). Count queries are updated
  incrementally from match-before/match-after (`rx-query.ts:737-757`).
- **First delivery:** `startWith(null)` triggers an initial execution, `shareReplay` dedupes
  subscribers, `distinctUntilChanged` on result time suppresses unchanged emissions
  (`rx-query.ts:166-197`). Optional `liveQueryUpdateThrottleTime` batches reruns
  (`rx-query.ts:159-163`).
- **Identity preservation:** `RxDocument` instances are cached per document state with `WeakRef` +
  `FinalizationRegistry` (`src/doc-cache.ts:29-102`), so unchanged rows keep identity.
- **Partial replication:** none in the protocol; a replication is "everything the pull handler
  returns". Partial sync = several replications with different identifiers/endpoints.

## 6. Writes

- **API:** `collection.insert(doc)`, `bulkInsert(docs)`, `insertIfNotExists`, `upsert`,
  `bulkUpsert`, `incrementalUpsert`, `bulkRemove` (`src/rx-collection.ts:389-833`);
  `doc.patch`, `incrementalPatch`, `modify`, `incrementalModify`, `remove`, `incrementalRemove`,
  `update` (update plugin) (`src/rx-document.ts:282-438`). Incremental variants batch via
  `IncrementalWriteQueue` and retry on 409 against the latest state
  (`src/incremental-write.ts:42-48`).
- **Return value:** `Promise<RxDocument>` resolving after the **local** storage write. Errors are
  thrown from storage write errors (`throwIfIsStorageWriteError`, `rx-collection.ts:395-397`);
  `bulkInsert` returns `{ success, error }` (`rx-collection.ts:418-424`).
- **Concurrency control:** optimistic, by `previous` document — the storage must reject with 409 if
  `previous` is not current (`src/types/rx-storage.interface.d.ts:153-163`).
- **Transactions:** none — "The write for each single document is atomic, there is no transaction
  around all documents" (`rx-storage.interface.d.ts:153-163`).
- **Optimistic vs server:** the local write is final until a conflict handler overwrites it; there
  is no pending layer. `replicationState.awaitDocumentPushed(doc)` waits until a state of that doc
  reached the master (`src/plugins/replication/index.ts:555-680`); `awaitInSync()` for the whole
  collection (`:515-553`).
- **Ids:** caller-supplied.

## 7. Backend ingest, rejection and rollback

**How the server receives a write.** The protocol's only write verb is
`masterWrite(rows: RxReplicationWriteToMasterRow[])` with
`row = { assumedMasterState?, newDocumentState }` and it returns the **conflicting master states**
(`src/types/replication-protocol.d.ts:57-60`, `:94-108`). Per adapter:
- generic push handler: `push.handler(rows) => Promise<WithDeleted<Doc>[]>`
  (`src/types/plugins/replication.d.ts:74-81`);
- RxServer: `POST /<name>/<version>/push` with the rows as JSON body
  (`server:src/plugins/server/endpoint-replication.ts:120-217`);
- WebSocket: JSON frame `{ id, collection, method: 'masterWrite', params: [rows] }`
  (`src/plugins/replication-websocket/websocket-types.ts:36-47`, `websocket-client.ts:140-155`);
- WebRTC: same message shape over a data channel (`replication-webrtc/index.ts:250-263`);
- GraphQL: a mutation built by `push.queryBuilder(rows)` (`replication-graphql/index.ts:155-176`);
- CouchDB: `_all_docs` read + `_bulk_docs` write (`replication-couchdb/index.ts:149-251`).

**Validation order — RxServer push** (`server:src/plugins/server/endpoint-replication.ts:120-217`):
1. `authHandler(headers)`; throw → **401** (`:121-122`, `helper.ts:36-55`).
2. Reject any `assumedMasterState` carrying `_meta` (throws, `:129-134`).
3. Every `newDocumentState` and `assumedMasterState` must match the auth'd `queryModifier`
   matcher, else **403 for the whole batch** (`:137-148`).
4. Every *currently stored* doc for those ids must also match, else 403 — prevents leaking foreign
   docs through the conflict response (`:151-170`).
5. `changeValidator` per row (server-only fields → false); any false → **403 for the whole
   batch** (`:172-199`).
6. Merge server-only fields from stored doc / strip on insert (`:182-194`).
7. `masterWrite` = core `rxStorageInstanceToReplicationHandler`
   (`src/replication-protocol/index.ts:260-333`): per row — no stored doc → insert; stored doc but
   no `assumedMasterState` → **conflict**; `isEqual(stored, assumed)` → write with `previous`;
   else → **conflict**. Storage 409 → conflict; any other storage error (e.g. 422 validation)
   → **throws** (`index.ts:308-330`).
8. Conflicts that the client may not see → 403 (`:209-213`); else respond `200` with the conflict
   array minus server-only fields (`:215-216`).

**Can it reject? Only two ways exist in the protocol:**
- *As a conflict.* Return the server's current state for that row; the client treats it as "master
  differs". This is per row and is the **only** rejection that the protocol rolls back.
- *As a thrown push handler* (HTTP 4xx/5xx, GraphQL `errors`, CouchDB `forbidden`, network). The
  protocol "itself has no error handling" (`src/plugins/replication/index.ts:293-297`).

**What the author sees.** The `insert`/`patch` promise already resolved locally. Afterwards:
- conflict → `replicationState.conflict$` emits `{ input, output }`
  (`src/plugins/replication/index.ts:89`, `:439-442`; `upstream.ts:498-501`), and the doc's
  `$` observable shows the resolved (by default: server) state;
- thrown handler → `error$` emits `RC_PUSH` with `pushRows` and serialized `errors`
  (`src/plugins/replication/index.ts:404-411`); RxServer additionally emits `unauthorized$` /
  `forbidden$` / `outdatedClient$` (`server:src/plugins/replication-server/helpers.ts:8-27`).

**Rollback / rebase.** Only via the conflict handler, only in the upstream ("Conflicts are only
solved in the upstream, never in the downstream", `src/replication-protocol/conflicts.ts:14-21`):
`resolve({ newDocumentState, assumedMasterState, realMasterState })` → resolved doc is written to
the fork with a fresh `_rev`/`lwt`; meta stores `realMasterState` as the new assumed master and
`isResolvedConflict = resolved._rev`; the upstream re-runs so the resolved state is pushed with
the correct `assumedMasterState` (`upstream.ts:471-578`, `:193-201`;
`meta-instance.ts:147-180`). With the default handler the resolved doc **is** the server state, so
the local edit is discarded — that is the rollback. Custom handlers can merge (CRDT plugin merges
operation logs, `src/plugins/crdt/index.ts:305-330`). The downstream never overwrites a doc with an
un-pushed local write; it skips it and waits for the upstream to resolve
(`downstream.ts:348-380`, `:314-326`).

**Queue after a thrown push.** `masterWrite` loops `while (!done && !isStoppedOrPaused())`, waiting
`retryTime` (default **5 s**, skipped early on an `online` event) between attempts — **forever**,
with the same rows (`src/plugins/replication/index.ts:384-413`,
`replication-helper.ts:70-98`, default `:793`). The upstream `persistenceQueue` is serial, so one
permanently-rejected row **blocks every later push for the collection**
(`upstream.ts:294`, `:588-593`). Concrete consequences found in adapters:
- **CouchDB** `validate_doc_update` refusal (`forbidden`) is neither ok nor `conflict` →
  `throw newRxError('SNH')` → infinite retry (`replication-couchdb/index.ts:225-235`).
- **RxServer** 403 → `RC_FORBIDDEN`, then the client **cancels the replication**
  (`helpers.ts:21-27`): local writes stay, nothing syncs until the app restarts it, and the same
  batch will be refused again.
- **RxServer** 401 → `RC_UNAUTHORIZED` and retry every 5 s until headers are fixed (`helpers.ts:15-20`).
- **WebSocket server:** `await method(...params)` has no `try/catch`, so a throwing `masterWrite`
  (e.g. 422) produces no response; the client's push awaits `firstValueFrom` with **no timeout** and
  hangs the upstream indefinitely (`websocket-server.ts:123-129`, `websocket-client.ts:140-155`).
- **WebRTC:** errors are serialized back (`index.ts:139-152`) and requests time out after 20 s
  (`webrtc-helper.ts:35`, `:103-106`) → retry loop.
- Paused/cancelled during retry: meta is *not* updated so rows are retried on resume
  (`upstream.ts:432-441`). A `push.modifier` returning `null` drops a row permanently while
  marking it pushed (`upstream.ts:447-459`, `replication/index.ts:345-382`) — the only built-in
  "skip this write" knob, and it is client-side.

**Idempotency / dedup.** No mutation ids. Pushes are document-state, so re-sending is idempotent at
the document level: the server compares `assumedMasterState` with the stored doc
(`replication-protocol/index.ts:286-304`). The client avoids re-pushing what it already sent by
comparing the fork doc with `assumedMasterState` in the meta instance (`upstream.ts:342-374`) and,
for revision-based masters, `_meta[identifier]` heights (`upstream.ts:362-371`,
`downstream.ts:435-449`). Downstream echo of own writes is filtered by the bulk-write context flag
(`upstream.ts:247-257`).

**Writes made directly to the backend DB.** Supported as long as the pull side sees them: the
pull handler pages by checkpoint (default `{ id, lwt }`, `src/types/rx-storage.d.ts:310-313`,
query `src/rx-storage-helper.ts:898-940`); CouchDB uses `_changes` sequences
(`replication-couchdb/index.ts:110-114`). A server writing to an RxDB-backed store must go through
RxDB so `_meta.lwt` advances; a raw DB write that does not bump the checkpoint field is invisible.
`'RESYNC'` on `stream$` forces a checkpoint iteration after gaps
(`src/types/replication-protocol.d.ts:69-75`).

## 8. Conflict resolution and merge

- **Detection:** document-level, by comparing the master's current state with the fork's
  `assumedMasterState` (`replication-protocol/index.ts:286-304`); `isEqual` must be sync and fast
  (`src/types/conflict-handling.d.ts:44-58`). Default `isEqual` = deep equal minus attachment data
  (`default-conflict-handler.ts:9-26`).
- **Resolution:** client-side `RxConflictHandler.resolve(input) => Promise<doc>`; default = master
  wins (`default-conflict-handler.ts:27-33`). Granularity = whole document unless the handler
  merges fields.
- **Local storage:** CouchDB-style `_rev` heights only detect concurrent local writes (409); no
  revision tree is kept (`src/plugins/utils/utils-revision.ts:59-65`).
- **CRDT plugin:** per-document operation log of Mango update ops (`$set`, `$inc`, …) with
  `{ selector, ifMatch, ifNotMatch }`, sorted and replayed; plus a conflict handler that merges
  logs (`src/types/plugins/crdt.d.ts:6-60`, `src/plugins/crdt/index.ts:133-330`). Counters via
  `$inc`; no list or text CRDTs.
- **WebRTC P2P:** the hash-elected master per pair decides; three peers can each be master for a
  different pair, so the "authority" is not global.

## 9. Sync protocol

- **Messages (abstract):** `masterChangesSince(checkpoint, batchSize) → { documents, checkpoint }`,
  `masterChangeStream$ → { documents, checkpoint } | 'RESYNC'`, `masterWrite(rows) → conflicts[]`
  (`src/types/replication-protocol.d.ts:63-108`). Concrete wire format is per plugin: JSON over
  WS/WebRTC (`websocket-types.ts:36-47`, `webrtc-types.ts:20-28`), JSON over HTTP + SSE for RxServer,
  GraphQL documents, CouchDB REST.
- **Downstream:** starts with a `'RESYNC'` task → checkpoint iteration (`masterChangesSince` until a
  page shorter than `pullBatchSize`), then live `stream$` events; while an upstream is running,
  stream events wait (`downstream.ts:134-216`, `:142-159`).
- **Upstream:** initial checkpoint iteration over the fork's own changes since the last
  up-checkpoint, then the fork's change stream (`upstream.ts:45-208`).
- **Checkpoints:** opaque per backend, stored as two docs (`up`, `down`) in the meta instance with
  CAS retries; partial checkpoints are merged by `stackCheckpoints` (`checkpoint.ts:18-143`,
  `src/rx-storage-helper.ts:150-157`). Meta instance collection name =
  `rx-replication-meta-<hash(collection, replicationIdentifier)>` (`replication/index.ts:128-141`).
- **Gaps/resumption:** `'RESYNC'` (emitted by adapters on reconnect, e.g.
  `websocket-client.ts:161-180`, RxServer SSE `onopen/onerror` `index.ts:169-180`) triggers a new
  checkpoint iteration on both sides (`upstream.ts:117-128`, `:241-245`).
- **Compaction/GC:** `cleanup` purges `_deleted` tombstones older than `minimumDeletedTime`
  (default 31 days) and by default waits for replications to be in sync first
  (`src/plugins/cleanup/cleanup-helper.ts:6-10`, `cleanup.ts:44-55`). A peer offline longer than
  that can resurrect purged documents — **UNVERIFIED** whether anything guards against it.
- **Partial sync:** not in the protocol (see §5).

## 10. Storage

- **Abstraction:** `RxStorage.createStorageInstance` → `RxStorageInstance` with `bulkWrite`,
  `findDocumentsById`, `query`, `count`, `getAttachmentData`, `getChangedDocumentsSince?`,
  `changeStream`, `cleanup`, `close`, `remove` (`src/types/rx-storage.interface.d.ts:42-314`).
  Writes are per-document atomic with 409/422/510 errors
  (`src/types/rx-error.d.ts:160-225`).
- **Open-source storages:** memory, Dexie (IndexedDB), localStorage, trial SQLite, MongoDB,
  FoundationDB, DenoKV, remote (over any channel) and remote-WebSocket
  (`src/plugins/storage-*/`). Wrappers: validation, key compression, crypto-js encryption
  (`src/plugins/validate-ajv`, `key-compression/index.ts:135`, `encryption-crypto-js/index.ts:62`).
  Premium storages not read.
- **What is persisted:** document **state** only (plus `_deleted` tombstones); no operation log
  outside the CRDT plugin. Replication keeps a meta instance with the assumed master state per
  document and the two checkpoints (`meta-instance.ts:25-99`).
- **Server:** an RxDatabase on any storage (RxServer) or the foreign backend's own store.

## 11. Offline and durability

- **Offline:** all reads/writes are local; replication retries every `retryTime`, short-circuited by
  `online` events (`replication-helper.ts:70-98`).
- **Restart recovery:** the upstream restarts from the persisted up-checkpoint and re-pushes any
  fork doc whose state differs from `assumedMasterState` (`upstream.ts:141-208`, `:342-374`). A
  doc synced down but whose meta write was lost is detected and not mistaken for a local edit
  (`downstream.ts:356-380`, origin tag `_meta.o`).
- **Multi-tab:** change events fan out over `BroadcastChannel`; one leader replicates; non-leader
  tabs pause replication when hidden (`replication/index.ts:827-860`). A keep-alive dispatches a
  synthetic `mousemove` every 20 s to stop tab hibernation (`replication-helper.ts:101-122`).
- **`waitBeforePersist`** lets apps delay pushes, "the higher the risk of losing writes if the
  replication is closed unexpectedly" (`src/types/plugins/replication.d.ts:108-120`).

## 12. Transports

- HTTP (custom pull/push), GraphQL over HTTP + `graphql-ws` subscriptions
  (`replication-graphql/graphql-websocket.ts`), SSE (RxServer), WebSocket with reconnecting socket
  (1 s → 10 s, ×1.3, `replication-websocket/reconnecting-websocket.ts:53-56`), WebRTC data
  channels via simple-peer with a WebSocket signaling server or Nostr relays
  (`connection-handler-simple-peer.ts:141-178`, `connection-handler-nostr.ts:60-167`), CouchDB
  long-poll `_changes` (`replication-couchdb/index.ts:277-324`), NATS, Firestore, Supabase,
  Appwrite, MongoDB change streams.
- **No BLE, no LAN discovery.** WebRTC needs signaling.
- **Reconnect/backoff:** fixed `retryTime` (5 s) for handler failures; per-transport backoff as
  above; simple-peer reconnect 0.5–15 s (`connection-handler-simple-peer.ts:154-155`).

## 13. Presence, ephemeral state and blobs/files

- **Presence:** none in core. The Nostr signaling handler has a presence heartbeat for *peer
  discovery* only (`NOSTR_PRESENCE_INTERVAL`, `connection-handler-nostr.ts:67-68`).
- **Ephemeral:** local documents (`localDocuments: true`, `src/plugins/local-documents`) are
  per-instance and not replicated; `RxState` plugin for reactive key-value state
  (`src/plugins/state`).
- **Blobs:** attachments on documents (`_attachments` with digest/length/type), stored by the
  storage and replicated inline — "the master never knows the client state of the document.
  Therefore we always send all attachments data" (`src/replication-protocol/index.ts:207-219`,
  `src/plugins/attachments/index.ts:113-140`); optional compression plugin.

## 14. Errors, observability and devtools

- **Errors:** `RxError` / `RxTypeError` with `code`, `parameters`, `rxdb: true`
  (`src/rx-error.ts:51-131`); storage write errors 409/422/510 (`src/types/rx-error.d.ts:160-225`).
  Replication codes `RC_PULL`, `RC_START`, `RC_STREAM`, `RC_PUSH`, `RC_PUSH_NO_AR`,
  `RC_WEBRTC_PEER`, `RC_OUTDATED`, `RC_UNAUTHORIZED`, `RC_FORBIDDEN`, `RC_PUSH_AWAIT`,
  `RC_WEBSOCKET_TIMEOUT`, … (`src/plugins/dev-mode/error-messages.ts:819-900`); messages only ship
  with dev-mode (`overwritable.tunnelErrorMessage`, `rx-error.ts:123-131`).
- **Replication observables:** `received$`, `sent$`, `error$`, `canceled$`, `active$`, `conflict$`
  (`src/plugins/replication/index.ts:81-97`); internal `stats` counters
  (`replication-protocol/index.ts:98-114`).
- **Devtools:** dev-mode plugin (schema checks, readable errors); logger is premium.

## 15. Testing

`rxdb/plugins/test-utils`: `getPullHandler`, `getPullStream`, `getPushHandler` that turn any
collection into a fake master (`src/plugins/test-utils/replication.ts:17-60`), `ensureEqualState`,
`ensureCollectionsHaveEqualState`, `awaitCollectionsHaveEqualState`
(`test-util.ts:13-76`), `runReplicationBaseTestSuite(config)` — a shipped acceptance suite for
replication plugins (`replication-base-test-suite.ts:107`), `humansCollection` fixtures and schemas
(`humans-collection.ts`, `schemas.ts`), example revisions (`revisions.ts:1-4`), storage cleanup
helpers. Memory storage serves as the fast backend. No time control; WebRTC tests use a local
signaling server (`signaling-server.ts:28`).

## 16. Public API catalog

| package/subpath | export | signature (as declared) | purpose |
|---|---|---|---|
| `rxdb` | `createRxDatabase` | `({ storage, name, password?, multiInstance=true, eventReduce=true, cleanupPolicy?, hashFunction?, reactivity?, liveQueryUpdateThrottleTime? }) => Promise<RxDatabase>` (`src/rx-database.ts:794-818`) | open DB |
| `rxdb` | `RxDatabase.addCollections` | `(creators: { [name]: RxCollectionCreator }) => Promise<…>` (`rx-database.ts:333`) | declare collections |
| `rxdb` | `addRxPlugin` | `(plugin: RxPlugin) => void` (`src/plugin.ts:53`) | plugins |
| `rxdb` | `removeRxDatabase` | `(name, storage, multiInstance?, password?) => Promise<string[]>` (`rx-database.ts:932-937`) | delete |
| `rxdb` | `RxCollection.insert / bulkInsert / insertIfNotExists / upsert / bulkUpsert / incrementalUpsert / bulkRemove` | (`src/rx-collection.ts:389-833`) | writes |
| `rxdb` | `RxCollection.find / findOne / findByIds / count` | (`rx-collection.ts:834-940`) | reads |
| `rxdb` | `RxDocument.patch / incrementalPatch / modify / incrementalModify / remove / incrementalRemove / $ / get$` | (`src/rx-document.ts:103-438`) | doc ops |
| `rxdb` | `RxQuery.exec / $ / $$` | (`src/rx-query.ts:150-385`) | query |
| `rxdb` | `replicateRxStorageInstance` | `(input: RxStorageInstanceReplicationInput) => RxStorageInstanceReplicationState` (`src/replication-protocol/index.ts:70`) | protocol core |
| `rxdb` | `rxStorageInstanceToReplicationHandler` | `(instance, conflictHandler, databaseInstanceToken, keepMeta?) => RxReplicationHandler` (`replication-protocol/index.ts:184-194`) | storage as master |
| `rxdb` | `defaultConflictHandler` | `RxConflictHandler<any>` (`default-conflict-handler.ts:8`) | master wins |
| `rxdb` | `RxError`, `RxTypeError`, `newRxError`, `isBulkWriteConflictError` | (`src/rx-error.ts:51-160`) | errors |
| `rxdb/plugins/replication` | `replicateRxCollection` | `({ replicationIdentifier, collection, deletedField?, pull?, push?, live=true, retryTime=5000, waitForLeadership=true, autoStart=true, toggleOnDocumentVisible=true }) => RxReplicationState` (`src/plugins/replication/index.ts:785-797`) | generic sync |
| `rxdb/plugins/replication` | `RxReplicationState` | `start, pause, cancel, remove, reSync, emitEvent, awaitInitialReplication, awaitInSync, awaitDocumentPushed, received$, sent$, error$, conflict$, active$, canceled$` (`index.ts:81-760`) | handle |
| `rxdb/plugins/replication-websocket` | `startWebsocketServer`, `replicateWithWebsocketServer`, `getReplicationHandlerByCollection` | (`websocket-server.ts:64-135`, `websocket-client.ts:97`) | WS |
| `rxdb/plugins/replication-webrtc` | `replicateWebRTC`, `RxWebRTCReplicationPool`, `getConnectionHandlerSimplePeer`, `getConnectionHandlerNostr`, `startSignalingServerSimplePeer`, `isMasterInWebRTCReplication` | (`replication-webrtc/index.ts:55-412`) | P2P |
| `rxdb/plugins/replication-graphql` | `replicateGraphQL`, `RxGraphQLReplicationState` (`setHeaders`, `setCredentials`), schema/query builders | (`replication-graphql/index.ts:44-254`) | GraphQL |
| `rxdb/plugins/replication-couchdb` | `replicateCouchDB` | (`replication-couchdb/index.ts:77`) | CouchDB |
| other replication plugins | `replicateFirestore`, `replicateNats`, `replicateAppwrite`, `replicateSupabase`, `replicateMongoDB`, `replicateGoogleDrive`, `replicateMicrosoftOneDrive` | (`src/plugins/replication-*/index.ts`) | adapters |
| `rxdb/plugins/migration-schema` | `RxDBMigrationSchemaPlugin`, `collection.migrationNeeded / startMigration / migratePromise / getMigrationState` | (`rx-collection.ts:375-388`) | migrations |
| `rxdb/plugins/crdt` | `RxDBcrdtPlugin`, `getCRDTConflictHandler`, `insertCRDT`, `updateCRDT` | (`src/plugins/crdt/index.ts:40-335`) | CRDT docs |
| `rxdb/plugins/storage-*` | `getRxStorageMemory`, `getRxStorageDexie`, `getRxStorageLocalstorage`, `getRxStorageSQLiteTrial`, `getRxStorageRemote`, `getRxStorageRemoteWebsocket`, `getRxStorageMongoDB`, `getRxStorageFoundationDB`, `getRxStorageDenoKV` | (`src/plugins/storage-*/`) | storages |
| `rxdb/plugins/test-utils` | `getPullHandler`, `getPushHandler`, `getPullStream`, `ensureEqualState`, `runReplicationBaseTestSuite`, `humansCollection`, `schemas`, `schemaObjects` | (`src/plugins/test-utils/*.ts`) | tests |
| `rxdb-server/plugins/server` | `createRxServer` | `(options: RxServerOptions) => Promise<RxServer>`; `RxServer.addReplicationEndpoint({ name, collection, queryModifier?, changeValidator?, cors?, serverOnlyFields? })`, `addRestEndpoint`, `start`, `close` (`server:src/plugins/server/index.ts:11-33`, `rx-server.ts:43-111`) | server |
| `rxdb-server/plugins/replication-server` | `replicateServer` | `(options: ServerSyncOptions) => RxServerReplicationState` with `outdatedClient$`, `unauthorized$`, `forbidden$`, `setHeaders` (`server:src/plugins/replication-server/index.ts:31-199`) | client |
| `rxdb-server/plugins/client-rest` | `createRestClient` | (`server:src/plugins/client-rest/index.ts`) | REST |

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

**Steal**

- **The three-verb master contract** `changesSince(checkpoint) / changeStream$ (+RESYNC) /
  write(rows) → conflicts` (§9). It is tiny, transport-agnostic and lets the same client engine
  talk to a server, a storage, or a peer; RxDB proves it across eleven backends.
- **`assumedMasterState` on every pushed row** (§7) — a compare-and-set the server can check
  without version vectors; our procedures could carry the base stamp the author saw.
- **Never overwrite an un-pushed local write from the downstream; resolve only in the upstream**
  (§7, §8). A clean rule for "server state arrives while my edit is pending".
- **Origin tag in row metadata** (`_meta.o`) to tell replicated writes from local ones after a
  crash (§11).
- **Per-row read filtering via query rewrite, and the leak check on conflict responses** (§4, §7):
  RxServer refuses a write when the *stored* doc or the returned conflict is outside the caller's
  scope. Our authority must do the same before echoing server state.
- **`runReplicationBaseTestSuite` as a shipped acceptance suite** for transports (§15) — mirrors our
  `runTransportTests` plan.

**Avoid**

- **"Rejection = conflict or exception"** (§7). There is no typed per-row rejection with a reason;
  a thrown handler retries the same batch forever (5 s) and blocks the whole collection's upstream,
  RxServer's 403 cancels replication outright, CouchDB `forbidden` loops, the WebSocket server can
  hang the client. syncmesh needs a first-class `rejected(rowId, reason)` outcome that advances
  the queue and rolls back that row only.
- **Batch-level 403** (§7): one bad row poisons valid rows in the same push.
- **Pairwise hash-elected masters for P2P** (§1, §8): authority is arbitrary per pair and
  conflict outcomes depend on topology. With a server authority, peers should relay, not judge.
- **Wall-clock `lwt` checkpoints** (§9): fine on one server, wrong across devices; use HLC stamps.
- **Whole-document LWW by default, deep-equal comparisons** (§8): per-field merge needs a custom
  handler or the CRDT plugin's op log.
- **Unauthenticated transports in the box** (§3): WebSocket server ignores `auth`; WebRTC trusts any
  peer `isPeerValid` lets through.
- **Tombstone purge by age** (§9) without a guard for long-offline peers.

**Open questions**

- How should a peer-to-peer relay of a write that the authority later rejects be undone on third
  peers that already applied it (RxDB never faces this: only the fork's own writes get resolved,
  §7, §8)?
- Is a document-state push (RxDB) or an operation/procedure push (syncmesh) the better unit for
  BLE bandwidth and for authority re-execution (§6, §9)?
- Schema-version negotiation: RxServer's 426-per-URL is blunt but explicit (§2) — what is our
  equivalent when a peer on schema N+1 meets a relay on N?
