# Cloud Firestore (Web SDK offline layer) — engine dossier

- **Engine:** Cloud Firestore, the JS client's offline layer: mutation queue, overlays, write stream, watch stream, multi-tab.
- **Repo:** https://github.com/firebase/firebase-js-sdk (`packages/firestore`)
- **Commit:** `410d6208d7f9e150bc5918e72184701229838f8d` (2026-10-05)
- **Clone root:** `/tmp/firebase-js-sdk-20261005`. Every `path:line` is relative to it; `src/` abbreviates `packages/firestore/src/`.
- **Main package:** `@firebase/firestore` **4.17.2** (`packages/firestore/package.json`).

**Evidence caveat.** The backend (Firestore service, Security Rules evaluator) is closed. Anything about what the server checks or in what order is **UNVERIFIED** unless the client code reveals it (error codes it reacts to, assertions it makes on responses). This is a shorter dossier: sections 3, 4, 7, 8, 9 and 17 have depth; the rest are one line.

---

## 1. Topology and roles

- Client/server star: browser tabs hold an IndexedDB cache and talk to the Google-hosted backend over two bidi streams, `Listen` and `Write`; the backend is the sole authority and the client never talks to another client (`src/remote/persistent_stream.ts:796-805`, `src/remote/remote_store.ts:1188-1222`).

## 2. Data model and schema

- Schemaless documents in collections, keyed by path; ids come from the client (`AutoId.newId()`, `src/util/misc.ts:33`) or the app; IDB schema is versioned internally (`SCHEMA_VERSION = 18`, `src/local/indexeddb_schema.ts:60`) but there is no app schema or migration story.

## 3. Identity and auth

- **Credential:** a Firebase Auth ID token sent as `Authorization: Bearer <token>` (`src/api/credentials.ts:83-91`), plus an optional App Check token in `x-firebase-appcheck` (`src/api/credentials.ts:480-487`). Both come from `CredentialsProvider`s (`src/api/credentials.ts:120-126`).
- **Who verifies:** the backend, on every stream open and RPC. **UNVERIFIED** (closed server).
- **Refresh:** `UNAUTHENTICATED` is classified transient (`src/remote/rpc_error.ts:68-71`). If it arrives before the stream is healthy, the stream invalidates both tokens so the next attempt force-refreshes (`src/remote/persistent_stream.ts:392-403`; `forceRefresh` flag `src/api/credentials.ts:340-347`, `:373-374`).
- **Identity scopes the queue.** Each uid gets its own mutation queue and overlay namespace, keyed `[userId, batchId]` and `[userId, collectionPath, documentId]` (`src/local/indexeddb_mutation_queue.ts:98-115`, `src/local/indexeddb_sentinels.ts:358-363`). Unauthenticated writes go to the `""` user.
- **User change swaps queues, it doesn't drop them.** `localStoreHandleUserChange` reads the old user's batches, switches to the new user's queue, and recomputes every key either touched (`src/local/local_store_impl.ts:258-311`). The old user's pending writes stay in IDB and resume when that uid signs in again. `waitForPendingWrites` promises from the old user are rejected with `CANCELLED` (`src/core/sync_engine_impl.ts:1192-1205`, `:867-878`). Per-write promises are stored per user key, so they survive but only fire for that user (`src/core/sync_engine_impl.ts:880-895`).
- **Device identity:** none. A tab has a random `clientId` used only for the multi-tab lease (§11). No keys, no signatures.
- **Better Auth / Clerk:** n/a — only Firebase Auth or a custom-token bridge into it.

## 4. Permissions

- **Where declared:** Security Rules (`firestore.rules`), deployed to the server. The language and its context (`request.auth`, `request.resource` as the proposed doc, `resource` as the stored doc) are **UNVERIFIED** from this repo. The only in-repo traces are the emulator test fixtures, e.g. `allow read, write: if false;` (`packages/rules-unit-testing/test/impl/rules.test.ts:78`).
- **Evaluation model:** per request on the server. **UNVERIFIED.** The client evaluates nothing. Every write is applied to the local view unconditionally and stays visible until the server answers (`src/core/sync_engine_impl.ts:532-550`).
- **Write denial shape:** `PERMISSION_DENIED` on the write stream. The client treats it as permanent (`src/remote/rpc_error.ts:75`, `:102-104`), so the batch is rejected and removed (§7).
- **Read denial shape:** the listen target is rejected with an error and torn down (`syncEngineRejectListen`, `src/core/sync_engine_impl.ts:683-746`). For a **limbo** target (one document), the client fabricates a delete at `SnapshotVersion.min()` (`:696-714`). The local store then purges the document from cache instead of keeping it (`src/local/local_store_impl.ts:738-743`), so a lost read grant evicts cached data.
- **Default allow or deny:** deny without a matching rule. **UNVERIFIED** (server).
- **Test helper:** `assertFails(pr)` recognises `permission-denied` across SDKs (`packages/rules-unit-testing/src/util.ts:121-154`).
- **Read/write asymmetry:** reads are validated per query by the server, writes per document. The client only sees the error code.

## 5. Reads and lookups

- `getDoc`/`getDocs`/`onSnapshot` over a local view (remote cache plus overlays) with server listen targets. Snapshots carry `metadata.hasPendingWrites` and `fromCache` (`src/api/snapshot.ts:341-365`): `fromCache` is true until the target is `CURRENT` with no limbo docs (`src/core/view.ts:390-409`); `includeMetadataChanges` opts into metadata-only events (`src/core/event_manager.ts:455`, `:562`).

## 6. Writes

- `setDoc`/`updateDoc`/`deleteDoc`/`addDoc`/`writeBatch().commit()` return a `Promise<void>` that resolves on **server ack**, not on local commit (`src/api/reference_impl.ts:290-303`, `:1244-1250`; `src/core/firestore_client.ts:581-591`; `src/lite-api/write_batch.ts:230-238`). One call is one `MutationBatch`.

## 7. Backend ingest, rejection and rollback

### 7.1 Local write path (before anything leaves the device)

1. `firestoreClientWrite` enqueues `syncEngineWrite` on the async queue with a `Deferred` (`src/core/firestore_client.ts:581-591`).
2. `localStoreWriteLocally` runs one IDB `readwrite` transaction. It is not primary-only, so a secondary tab can write (`src/local/local_store_impl.ts:318-330`):
   - a. It reads the remote docs and notes which have no remote version (`:338-348`).
   - b. It computes the current overlayed view, including every earlier pending batch (`:350-358`).
   - c. For each non-idempotent transform (only `increment`), it snapshots a **base value** from that overlayed view into a `PatchMutation(..., Precondition.exists(true))` that is stored but **never sent** (`:362-385`; `src/model/transform_operation.ts:122-130`; schema note `src/local/indexeddb_schema.ts:142-152`).
   - d. `mutationQueue.addMutationBatch` allocates the `batchId` (`:388-393`).
   - e. It writes the squashed per-doc overlay, tagged `largestBatchId = batchId` (`:395-404`).
3. **batchId:** an IDB `autoIncrement` key on the `mutations` store. The client writes `{}` to obtain the key, then writes the real row (`src/local/indexeddb_mutation_queue.ts:135-162`; store `src/local/indexeddb_schema_converter.ts:590-592`).
   - The id is local, monotonic and shared across users and tabs of one IDB.
   - It is never sent to the server: `toMutation` carries no id (`src/remote/serializer.ts:685-720`).
4. If the IDB write fails, the user promise rejects at once and nothing is sent (`src/core/sync_engine_impl.ts:551-558`).
5. Otherwise the batch is announced to other tabs as `pending` (`:544`), the callback is registered (`:545`), views are re-emitted with `hasPendingWrites` (`:546-549`), and `fillWritePipeline` is kicked (`:550`).

### 7.2 How the server receives a write

- **Transport:** the `Write` bidi stream (`src/remote/persistent_stream.ts:796-805`), over WebChannel in browsers.
- **Handshake:** the first request is `{database}` with **no stream token**. Resumption is a TODO: "We intentionally do not set the stream token on the handshake" (`:852-864`).
- The first response must carry a `streamToken` and no results (`:807-823`). `handshakeComplete` simply means `responseCount > 0` (`:780-782`).
- **Frames:** `WriteRequest {streamToken, writes[]}`, one request per batch (`:867-884`). Each write is `update`+`updateMask`, `delete` or `verify`, plus `updateTransforms` and a `currentDocument` precondition (`src/remote/serializer.ts:685-720`).
- `WriteResponse {streamToken, writeResults[], commitTime}`, one per batch (`src/remote/persistent_stream.ts:825-845`). Every response must carry a token (`:829-832`). A successful write resets backoff (`:837`).
- **Pipeline:** at most `MAX_PENDING_WRITES = 10` batches are in flight (`src/remote/remote_store.ts:67`, `:927-932`). They are read from the queue in `batchId` order (`:885-921`).
- After every (re)handshake the **whole pipeline is resent** (`:982-990`).
- Responses are matched to batches **FIFO**, with no id (`:997-1003`), and the result count must equal the batch's mutation count (`src/model/mutation_batch.ts:220-229`).
- **Server validation order:** auth, then rules, then preconditions, then the commit. **UNVERIFIED** (closed). The client knows only the resulting gRPC code.

### 7.3 Can it reject? What triggers it?

- **Which codes are permanent** (`src/remote/rpc_error.ts:58-104`):

  | Code | General RPC (`isPermanentError`) | Write stream (`isPermanentWriteError`) |
  |---|---|---|
  | `CANCELLED`, `UNKNOWN`, `DEADLINE_EXCEEDED`, `RESOURCE_EXHAUSTED`, `INTERNAL`, `UNAVAILABLE`, `UNAUTHENTICATED` | transient | transient |
  | `INVALID_ARGUMENT`, `NOT_FOUND`, `ALREADY_EXISTS`, `PERMISSION_DENIED`, `FAILED_PRECONDITION`, `OUT_OF_RANGE`, `UNIMPLEMENTED`, `DATA_LOSS` | permanent | permanent |
  | `ABORTED` | permanent | **transient** (b/119437764), except during the handshake, where it means "discard the stream token" (`:94-101`) |

- **Typical triggers:**
  - `PERMISSION_DENIED`: rules deny the write.
  - `NOT_FOUND`: `updateDoc`, which always sends `exists: true` (`src/api/reference_impl.ts:480`).
  - `ALREADY_EXISTS`: `addDoc` with `exists: false` (`:559`).
  - `FAILED_PRECONDITION`: a stale `updateTime` in a transaction.
  - `INVALID_ARGUMENT`: a malformed write.
  - The mapping of each server condition to its code is **UNVERIFIED**.
- **Only errors after the handshake count as write errors.** A close before `handshakeComplete` is treated as a stream failure and retried (`src/remote/remote_store.ts:1033-1043`).

### 7.4 Queue behaviour after an error (`handleWriteError`, `src/remote/remote_store.ts:1046-1076`)

- **Permanent:**
  - the head of the pipeline is `shift()`ed (`:1055`);
  - backoff is **inhibited**, because "this was just a bad request" (`:1057-1060`);
  - `rejectFailedWrite(batchId, error)` runs (`:1066-1068`);
  - the pipeline refills from the queue (`:1072`).
  - **The queue advances.** One poison batch costs one round trip and blocks nothing.
- **Transient:**
  - nothing is removed. The stream closes and restarts with exponential backoff: 1 s initial, ×1.5, 60 s cap, ±50% jitter (`src/remote/backoff.ts:27-39`, `:110`);
  - `RESOURCE_EXHAUSTED` jumps straight to the max delay (`src/remote/persistent_stream.ts:384-390`);
  - the same batches are resent in the same order after the next handshake.
  - **There is no retry bound.** A batch that keeps getting `ABORTED` or `UNAVAILABLE` blocks every later batch indefinitely (head-of-line).
- **Network disabled or offline:** `canUseNetwork` is false, so the pipeline isn't filled. Writes accumulate in IDB without limit (`src/remote/remote_store.ts:927-932`).

### 7.5 What the author sees

- **The promise from `setDoc`/`updateDoc`/`commit`** rejects with the server's `FirestoreError` (code plus message). `processUserCallback` calls `callback.reject(error)` (`src/core/sync_engine_impl.ts:899-928`).
  - It fires **before** listeners see the rollback, so callbacks order ahead of snapshot events (`:790-796`).
  - Callbacks must complete in `batchId` order (`debugAssert batchId === minKey`, `:913-916`).
- **The promise is in memory only.** "Mutations restored from persistence won't have callbacks" (`:908-909`). After a reload, a write queued in the old session is still sent, but its rejection is reported to **nobody**. The only trace is the document reverting in `onSnapshot`.
- **`waitForPendingWrites()`** captures the highest unacknowledged `batchId` at call time and resolves when that batch is **acked or rejected** (`src/core/sync_engine_impl.ts:813-845`; resolve-only trigger `:853-864`, called from both the ack `:766` and the reject `:796` paths). It means "settled", not "accepted". It never resolves while offline (`:819-826`), and it rejects with `CANCELLED` on a user change (`:1201-1205`).
- **Other tabs:** the primary writes `rejected` plus the error into localStorage (`src/core/sync_engine_impl.ts:798-802`; `src/local/shared_client_state.ts:649-660`). The tab that originated the write rejects its own promise in `syncEngineApplyBatchState` (`src/core/sync_engine_impl.ts:1322-1330`).

### 7.6 How the client rolls back: recompute, not inversion

- `localStoreRejectBatch` runs in one `readwrite-primary` transaction (`src/local/local_store_impl.ts:487-528`):
  1. Remove the batch from the queue (`:506`) and run the consistency check (`:508`).
  2. Delete overlays whose `largestBatchId == batchId` (`:510-514`; range delete `src/local/indexeddb_document_overlay_cache.ts:128-153`).
  3. `recalculateAndSaveOverlaysForDocumentKeys` re-reads the **remote** docs and re-applies every **remaining** batch touching those keys, in `batchId` order. It saves one squashed overlay per doc under the newest contributing batch (`src/local/local_documents_view.ts:285-351`, `:359`).
  4. Return the new local view for listeners.
- **No cascade.** Later batches that depended on the rejected one are not touched. They are re-applied locally:
  - a dependent `updateDoc` (`exists: true`) whose target vanished becomes a local **no-op**, because a failed precondition returns the previous mask (`src/model/mutation.ts:568-570`);
  - it is still sent, and the server judges it independently (likely `NOT_FOUND`, **UNVERIFIED**).
- **Base-value leak (inferred from code).**
  - A later `increment` captured its base value from an overlayed view that *included* the now-rejected batch (`src/local/local_store_impl.ts:362-385`).
  - Recompute applies that stored base first (`src/model/mutation_batch.ts:105-121`).
  - So the rejected effect stays inside the later counter's local view until that later batch is acked.
- **Ack path** (`localStoreAcknowledgeBatch`, `src/local/local_store_impl.ts:428-466`): the server result enters the remote cache **only if** the cached version is older (`:1137-1170`); overlays are removed and recalculated only for keys with transform results (`:450-460`, `:469-482`). An acked patch whose precondition fails locally turns the doc into an `UnknownDocument` for Watch to fill (`src/model/mutation.ts:540-546`).
- **No flicker:** the view suppresses the local-to-committed change event (`src/core/view.ts:330-343`); a watch doc at the same version replaces a `hasPendingWrites` cache entry (`src/local/local_store_impl.ts:744-755`).

### 7.7 Idempotency and dedup

- There is **no client mutation id on the wire**. `batchId` stays local (§7.1). The stream token is persisted nowhere, because the `DbMutationQueue.lastStreamToken` field is "deprecated and no longer used" (`src/local/indexeddb_schema.ts:107-118`). Resumption is unsupported (`src/remote/persistent_stream.ts:859-861`).
- So a batch that the server committed but whose response was lost is **resent** after reconnect (`src/remote/remote_store.ts:982-990`). For plain `set`/`patch` that is harmless (idempotent). For `increment` and `arrayRemove` after concurrent changes it may double-apply. Whether the server dedups is **UNVERIFIED**.
- **Transactions avoid this** by being online-only RPCs (§7.9).

### 7.8 Writes made directly to the backend database

- Admin SDK or console writes bypass rules (**UNVERIFIED**). They reach clients only through Watch, as ordinary remote changes, and a pending overlay keeps showing on top until the client's own batch settles (`src/local/local_documents_view.ts:229-283`).

### 7.9 Transactions and preconditions

- **Online only.** `runTransaction` goes straight to the `Datastore` RPCs `BatchGetDocuments` and `Commit`, bypassing the mutation queue and cache (`src/core/firestore_client.ts:626-642`; `src/remote/datastore.ts:194-222`).
- **Reads before writes**, or `INVALID_ARGUMENT` (`src/core/transaction.ts:62-72`). Reading the same doc twice at different versions is `ABORTED` (`:132-140`).
- **Writes get OCC preconditions** from the read set: `updateTime(v)`, or `exists: false` for a doc that was read as missing (`:150-161`). Updating a doc read as missing fails locally (`:166-185`).
- **Docs read but not written** get a `VerifyMutation` carrying the read precondition (`:103-113`; `src/model/mutation.ts:741-760`).
- **Retry:** up to `maxAttempts` (default 5, `src/core/transaction_options.ts:21`) with backoff, on `aborted`, `failed-precondition`, `already-exists` or any transient code (`src/core/transaction_runner.ts:103-127`).

## 8. Conflict resolution and merge

- **Server-side last write wins, in commit order.**
  - `setDoc` without merge is a whole-document `SetMutation`; `setDoc(..., {merge})` and `updateDoc` are `PatchMutation`s with a field mask (`src/lite-api/user_data_reader.ts:126-143`, `:160`). So the granularity is **field**, by mask path, for patches, and **document** for sets.
  - Server ordering is **UNVERIFIED**.
- **Client rebase:** a pending overlay is re-applied on top of whatever remote version arrives.
  - A patch overlay keeps only the masked fields (`src/model/mutation.ts:229-286`); a set or delete overlay replaces the doc.
  - If a doc's existence changes underneath a patch overlay, the overlay is recomputed from the queue, because preconditions may now match (`src/local/local_documents_view.ts:241-254`).
- **Transforms are server-evaluated operations, not values.** They are sent as `updateTransforms` (`src/remote/serializer.ts:712-716`).
  - `increment(n)`: local sum over the stored base value (`src/model/transform_operation.ts:235-286`). The server returns the result (`:86-105`). Concurrent increments commute on the server.
  - `arrayUnion` / `arrayRemove`: set-like add-if-absent and remove-all-equal (`:179-212`). The server returns `null`, so the client recomputes the result locally on ack (`:91-98`).
  - `maximum` / `minimum` also exist (`:309-343`).
  - There is no list CRDT and no text type.
- **Latency-compensated server timestamps:** locally a sentinel map `{__type__: "server_timestamp", __local_write_time__, __previous_value__}` (`src/model/server_timestamps.ts:30-90`), whose previous value collapses to the oldest non-sentinel so chains don't nest (`:76-87`). Readers pick `serverTimestamps: 'estimate' | 'previous' | 'none'` (default `none` → `null`) (`src/api/snapshot.ts:335`; `src/lite-api/user_data_writer.ts:250-266`); the ack replaces the sentinel.
- **Preconditions:** `exists` and `updateTime` are the only conditional primitives (`src/model/mutation.ts:108-165`). They are checked again locally on every recompute, so a pending write whose precondition no longer holds disappears from the view.

## 9. Sync protocol

- **Two streams.** `Listen` carries reads and `Write` carries writes. Both share the persistent-stream machinery: 60 s idle close, 10 s health timer, backoff (`src/remote/persistent_stream.ts:145-148`, `:362-405`).
- **Listen:** the client adds targets (a query or doc keys) with `resumeToken` and `expectedCount` when it has them (`src/remote/serializer.ts:1170-1195`; `src/remote/remote_store.ts:462-495`); the server streams `targetChange` (`NoChange | Added | Removed | Current | Reset`, `src/remote/watch_change.ts:87-93`), document changes, deletes, removes and existence filters.
- **Global consistency point:** a snapshot is raised only on a `targetChange` with **empty `targetIds` and a `readTime`** (`src/remote/serializer.ts:666-683`), never older than the last (`src/remote/remote_store.ts:645-655`); per-target `CURRENT` plus that read time give `fromCache = false`.
- **Resume tokens:** kept per target with the snapshot version (`src/remote/remote_store.ts:738-746`); persisted to IDB only when documents changed or the token is over 5 min stale (`src/local/local_store_impl.ts:106`, `:783-815`); the in-memory copy serves reconnects.
- **Gap detection:** the existence filter `count` is compared with the local target size; on mismatch a **bloom filter** of server keys identifies removed docs (`src/remote/watch_change.ts:467-500`), else the target is reset with an empty resume token and re-listened in full (`src/remote/remote_store.ts:752-785`).
- **Limbo documents:**
  - a doc is in limbo when the local view has it in a query result, the server's synced set for that target doesn't, and it has no local mutations (`src/core/view.ts:452-471`);
  - limbo is computed only once the view is `current` (`:494-522`);
  - the primary tab opens a single-doc listen per limbo key, at most 100 concurrently (`MAX_CONCURRENT_LIMBO_RESOLUTIONS`, `src/core/firestore_client.ts:110`; `src/core/sync_engine_impl.ts:1016-1065`);
  - limbo docs keep `fromCache = true` (`src/core/view.ts:390-395`); a rejected limbo listen is treated as a delete (§4).
- **Write stream:** §7.2. Tokens are opaque checkpoints, echoed in every request (`src/remote/persistent_stream.ts:766-774`, `:878-881`).
- **Compaction:** acked batches are deleted (`src/local/local_store_impl.ts:1169`). The document cache is LRU-collected (40 MB default, `src/local/lru_garbage_collector.ts:39`). The server keeps no per-client queue state the client relies on, apart from targets.

## 10. Storage

- IndexedDB stores (or memory, via `memoryLocalCache`): `mutations` + `documentMutations` (queue), `documentOverlays` (squashed per-doc overlay), `remoteDocumentsV14`, `targets`, `owner`/`clientMetadata` (multi-tab); state, not log (`src/local/indexeddb_sentinels.ts:45-70`, `:358-363`; `src/api/cache_config.ts:244-288`).

## 11. Offline and durability

- Writes and reads work offline indefinitely, and the queue persists across restarts, though promises don't (§7.5). Multi-tab:
  - one **primary** tab holds an IDB lease (`owner` store), refreshed every 4 s; a lease is valid for 5 s, and a foreground tab is preferred (`src/local/indexeddb_persistence.ts:81-98`, `:539-570`);
  - only the primary owns the network, acks, rejects and remote events (`readwrite-primary`, `src/local/local_store_impl.ts:435`, `:494`, `:578`);
  - secondaries write to the shared queue and learn outcomes via localStorage `firestore_mutations_<key>_<batchId>[_<uid>]` (`src/local/shared_client_state_schema.ts:59-71`; `src/core/sync_engine_impl.ts:1293-1333`).

## 12. Transports

- gRPC-shaped bidi streams over WebChannel in browsers (`src/platform/browser/webchannel_connection.ts:19-31`), plus REST/fetch for one-shot RPCs; backoff 1 s → 60 s ×1.5 with jitter (`src/remote/backoff.ts:27-39`); offline is declared after 1 watch failure or 10 s (`src/remote/online_state_tracker.ts:31-37`); no P2P.

## 13. Presence, ephemeral state and blobs/files

- n/a — no presence or ephemeral channel in Firestore; blobs live in Cloud Storage (separate `packages/storage`).

## 14. Errors, observability and devtools

- `FirestoreError {code, message}` with gRPC-derived codes (`src/remote/rpc_error.ts:112-180`); `setLogLevel`; no inspector, and no API to list pending writes (only `waitForPendingWrites`).

## 15. Testing

- `connectFirestoreEmulator` plus `@firebase/rules-unit-testing` (`initializeTestEnvironment`, `assertFails`/`assertSucceeds`, `packages/rules-unit-testing/src/util.ts:121-160`); no fake server or time control is exported.

## 16. Public API catalog

- n/a in full — about 140 exports in `src/api.ts`; the relevant ones are `setDoc`, `updateDoc`, `deleteDoc`, `addDoc`, `writeBatch`, `runTransaction`, `waitForPendingWrites`, `onSnapshot`, `onSnapshotsInSync`, `increment`, `arrayUnion`, `arrayRemove`, `serverTimestamp`, `persistentLocalCache`, `persistentMultipleTabManager`, `memoryLocalCache` (`src/api.ts:51-204`).

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

**Steal**

- **An explicit permanent-versus-transient code table, used by the queue (§7.3, §7.4).**
  - Permanent: the queue advances, and backoff is inhibited because the server is fine.
  - Transient: retry. `RESOURCE_EXHAUSTED` goes to maximum backoff. `UNAUTHENTICATED` refreshes credentials.
  - The same code (`ABORTED`) can be transient on one path and permanent on another, and the table encodes that.
- **Rollback is a recompute from the remote base plus the remaining queue, in one storage transaction (§7.6).** A squashed per-document overlay, tagged with `largestBatchId`, makes the common case cheap: no overlay is touched unless its newest contributing batch leaves.
- **"Settled" watermark (§7.5).** `waitForPendingWrites` snapshots the highest pending id and resolves on ack *or* reject. It is a cheap, honest "my queue has drained" primitive that doesn't pretend everything was accepted.
- **Preconditions carried inside the write (§7.9, §8).**
  - `exists` and `updateTime(v)` make the authority's verdict a pure function of the stored doc.
  - The same predicates are re-checked locally on every recompute, so a dependent write silently becomes a no-op when its base is refused.
  - `VerifyMutation` puts a read-only dependency on the wire.
- **Server timestamps as typed sentinels with a previous value and a local estimate, and three render modes (§8).** This is the right shape for "the authority stamps this cell".
- **Limbo resolution plus purge-on-denied (§4, §9).** A cached doc the server stops vouching for is re-checked individually. If access is denied, it is deleted from cache, not kept stale.
- **Ack-to-watch flicker suppression (§7.6).** A document that goes from local to committed raises no extra event.

**Avoid**

- **Rejections reported only through an in-memory promise (§7.5).** After a restart, a queued write's refusal reaches nobody. Store the outcome durably and replay it to a listener.
- **No mutation id on the wire and no stream resumption (§7.7).** A lost ack plus a resend can double-apply non-idempotent transforms. Use `(author, seq)` dedup at every receiver.
- **Base-value snapshots for counters (§7.1, §7.6).** Storing `increment`'s base value lets a rejected earlier write leak into a later counter's local view. Model counters as per-author contributions.
- **Unbounded head-of-line retry on transient errors (§7.4).** One batch that keeps getting `ABORTED` stalls the whole FIFO pipeline forever.
- **No client-side rule evaluation (§4).** Every doomed write is shown optimistically and then reverted.

**Open questions**

- (§3) Firestore keeps a signed-out user's pending writes and resumes them on the next sign-in. Should a device's unsent events survive a grant or account switch, and under whose grant are they judged?
- (§7.6) Firestore does not cascade. It relies on each dependent write's own precondition failing at the server. Is a computed `Cascade` verdict at peers worth its cost if events carry `old`-version preconditions instead?
- (§9) Existence filter plus bloom filter detects a missing delete without a full log. Is there a mesh analogue: a partition digest plus a bloom filter of the row keys in a checkpoint?
