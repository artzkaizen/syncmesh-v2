# Turso sync (with libSQL embedded replicas and SQLSync) — engine dossier

- **Engine:** Turso's offline-write sync engine (`turso_sync_engine`): a local SQLite-compatible database that captures changes (CDC), pushes them as logical SQL and pulls the server's pages. libSQL's older frame-push embedded replica and SQLSync's reducer/rebase model are covered as contrasts.
- **Repos and commits:**
  - `turso:` https://github.com/tursodatabase/turso at `fc98dacd13a047feb7389f3abd67c4a4f0d0edc4`, clone root `/tmp/turso-20261005`.
  - `libsql:` https://github.com/tursodatabase/libsql at `d6c75af6353bb1c34985399608e37cd272a35aa1`, clone root `/tmp/libsql-20261005`.
  - `sqlsync:` https://github.com/orbitinghail/sqlsync at `7dc1af6b082023982fd2697f913f5b27453747f1`, clone root `/tmp/sqlsync-20261005`.
- **Main package:** `@tursodatabase/sync` **0.8.0** (`turso:bindings/javascript/sync/packages/native/package.json:2-3`); Rust crate `turso_sync_engine`, workspace version 0.8.0 (`turso:sync/engine/Cargo.toml:2-4`, `turso:Cargo.toml:102`). `libsql` 0.10.0-pre.4 (`libsql:Cargo.toml:28`); `sqlsync` 0.3.2 (`sqlsync:Cargo.toml:23`).

**Why Turso is the primary subject.** An open offline-write path exists: the client engine (`turso:sync/engine/src/`) and a reference server, `tursodb --sync-server` (`turso:cli/sync_server.rs`, wired at `turso:cli/main.rs:51-100`). The production server (Turso Cloud) is closed, so server behaviour is cited from the CLI server and from libSQL's `libsql-server`. libSQL's own offline push (`sync_offline`, `libsql:libsql/src/sync.rs:839`) is open on the client only: `libsql-server` has no `/sync/{gen}/{start}/{end}` push route (only a test mock matches it, `libsql:libsql/src/sync/test.rs:483`).

---

## 1. Topology and roles

- Star. Each client embeds a full local database. The server is authoritative and is plain SQL behind HTTP: `POST /v2/pipeline` and `POST /pull-updates` (`turso:cli/sync_server.rs:1352-1362`). The app drives sync: `push()`, `pull()` and `sync()` (`turso:sync/engine/src/database_sync_engine.rs:3165`, `:3201`, `:3209`). There is no background loop in the JS package.

## 2. Data model and schema

- Plain SQLite tables. DDL is captured and pushed like rows; `CREATE` is rewritten to `IF NOT EXISTS` and `ALTER TABLE ADD COLUMN` errors are ignored so two clients can push the same schema (`turso:sync/engine/src/database_sync_operations.rs:3095-3114`). There are no migrations and no schema versions.

## 3. Identity and auth

- **Credential:** `authToken?: string | (() => Promise<string>)` (`turso:bindings/javascript/sync/packages/common/types.ts:91`), sent as `Authorization: Bearer <token>`. A function is called for every request, which is the refresh path (`turso:bindings/javascript/sync/packages/native/promise.ts:107-121`). Remote-encryption keys ride as `x-turso-encryption-key`/`-cipher` headers on the same requests (`promise.ts:111-114`).
- **Who verifies:**
  - **Reference server:** nobody. `handle_connection` parses the method, path and body, and never reads a header (`turso:cli/sync_server.rs:218-270`).
  - **libsql-server:** EdDSA JWT. `exp` is *not* required (`validation.required_spec_claims.remove("exp")`, `libsql:libsql-server/src/auth/user_auth_strategies/jwt.rs:113-115`). Claims are `a` (`ro`/`rw`/`roa`) or a per-namespace map `p` (`jwt.rs:117-126`). Several keys are tried in order (`jwt.rs:94-106`).
  - **Turso Cloud:** **UNVERIFIED** (closed source).
- **Integrations:** none. Any token string works; Better Auth and Clerk: n/a — nothing in the repos.
- **Device identity:** `client_unique_id = format!("{}-{}", opts.client_name, uuid::Uuid::new_v4())` (`turso:sync/engine/src/database_sync_engine.rs:1007`). The id is **self-asserted, unsigned and unbound to the token**. It becomes the primary key of the server's `turso_sync_last_change_id` row (`database_sync_operations.rs:2441-2447`), so any holder of a write token can read or overwrite any other client's cursor through `/v2/pipeline`.
- **SQLSync:** the demo coordinator accepts any WebSocket with no auth (`sqlsync:demo/cloudflare-backend/src/coordinator.rs:65-67`, `:124-135`). Timeline ids are random 128-bit `JournalId`s (`sqlsync:lib/sqlsync/src/journal/journalid.rs:35`).

## 4. Permissions

- **Granularity: the whole database.** libsql-server classifies each statement in a program. Reads, `BEGIN`/`COMMIT` and savepoints need `Read`; `DDL | Write` need `Write` on the namespace (`libsql:libsql-server/src/connection/program.rs:356-370`). The rights matrix is in `libsql:libsql-server/src/auth/permission.rs:1-26`.
- **Default allow.** A legacy JWT without `a` gets `Permission::Write` (`jwt.rs:124`). The reference server has no permission checks at all (`turso:cli/sync_server.rs:301-337`).
- **Read asymmetry is total.** Pulls ship raw database pages (`turso:cli/sync_server.rs:614-690`), so a reader holds every row. Row or column read rules are impossible on this wire. "Partial sync" lazily fetches pages, by byte prefix or by the pages a SQL query touches (`turso:bindings/javascript/sync/packages/common/types.ts:166-179`). It is a bandwidth feature, not an authorization boundary.
- **Write rules** can only live in server-side SQL: constraints, triggers (`RAISE`) and CHECKs. They run when the replayed statements execute (§7.2). The rule context is the row only. There is no author, because the pushed SQL carries no identity beyond the token.
- **The `transform` hook is not a permission.** It runs on the author's device, before push and before local replay (`turso:sync/engine/src/database_sync_operations.rs:3020-3024`, `database_sync_engine.rs:2080-2105`).
- **SQLSync:** the reducer receives only the mutation bytes, `async fn reducer(mutation: Vec<u8>)` (`sqlsync:demo/demo-reducer/src/lib.rs:18-19`; `sqlsync:lib/sqlsync/src/reducer.rs:38-40`). It has no author and no session, so it can't authorize anything. Default allow.

## 5. Reads and lookups

- Plain SQL on the local database (`prepare`/`all`/`exec`, `turso:bindings/javascript/sync/packages/native/promise.test.ts:584-586`). There are no live queries in the sync package; `pull()` returns `true` when something changed (`promise.ts:168-182`). The replica is full, or lazily paged (§4).

## 6. Writes

- Ordinary SQL against the local database, captured by CDC into `turso_cdc` (`turso:sync/engine/src/database_tape.rs:30-33`). Writes are synchronous and local, with no per-write handle or promise of server acceptance. `stats().cdcOperations` counts what is pending (`types.ts:184`).

## 7. Backend ingest, rejection and rollback

### 7.1 How the server receives a write

- **First, read the server cursor.** `fetch_last_change_id` sends `SELECT pull_gen, change_id FROM turso_sync_last_change_id WHERE client_id = ?` over `/v2/pipeline` (`turso:sync/engine/src/database_sync_operations.rs:2808-2893`).
  - `target_pull_gen > source_pull_gen` is a protocol error (`:2884-2886`).
  - A lower `pull_gen` means "resend everything since the last rebase", that is `change_id = 0` (`:2887-2891`).
- **Then push one Hrana batch per group of CDC transactions** (`send_push_batch`, `:3007-3232`). Each batch is a single JSON `POST /v2/pipeline` containing:
  1. `BEGIN IMMEDIATE` (`:3041-3052`);
  2. `CREATE TABLE IF NOT EXISTS turso_sync_last_change_id` (`:3053`);
  3. one replayed DML statement per captured row change: an `INSERT … ON CONFLICT(pk) DO UPDATE`, an `UPDATE … WHERE pk`, or a `DELETE … WHERE pk` (§8);
  4. an upsert of `(client_id, pull_gen, change_id)` (`:3196-3215`);
  5. `COMMIT` (`:3217`).
- Every step after `BEGIN` carries `condition: Not(IsAutocommit)`, so it is skipped if the transaction has already ended (`:3026-3039`).
- **Batching:** `push_operations_threshold` splits batches only on CDC transaction boundaries (`:2964-2984`; option doc `turso:sync/engine/src/database_sync_engine.rs:65-71`). A test confirms that a failed second batch leaves the server on a transaction boundary (`promise.test.ts:1282-1331`).

### 7.2 Validation order on the server

1. **Transport and auth.** libsql-server checks the token, then classifies every statement in the program before any of them runs (`libsql:…/connection/program.rs:356-370`). A denial fails the whole program, so nothing commits. The reference server skips this step.
2. **Statement execution, in order** (`turso:cli/sync_server.rs:454-496`). SQLite semantics apply: `UNIQUE`/`NOT NULL`/`CHECK`/FK constraints, and triggers that `RAISE`.
3. **Conditions.** `IsAutocommit` reads the live connection (`sync_server.rs:525`). A failure that ends the transaction skips every later step, including the cursor upsert and `COMMIT`.

### 7.3 Can it reject? What triggers it?

- Yes. Any SQL error inside the batch, a non-200 HTTP status (`wait_ok_status`, `database_sync_operations.rs:3858-3876`), or an auth failure.
- **The fate of the queue depends on the error class. This is inferred from code, not shown by any test: UNVERIFIED at runtime.**
  - **Statement-level abort.** Constraint violations and `RAISE(ABORT)` roll back only the failing statement; Turso core keeps SQLite's statement savepoints (`turso:core/vdbe/builder.rs:401`, `turso:core/vdbe/mod.rs:1615`). The transaction stays open, so the later steps run, **including the cursor upsert and `COMMIT`**. The server commits the rest of the batch and advances this client's cursor *past* the rejected row. The batch's transaction is applied partially.
  - **Transaction-level abort.** `RAISE(ROLLBACK)`, `SQLITE_FULL`/`BUSY`, or an HTTP or auth failure: nothing commits and the cursor stays put (§7.6).
- The one repo test only asserts the throw: `await expect(async () => await db2.push()).rejects.toThrow(/UNIQUE constraint failed: u.y/)` (`turso:bindings/javascript/sync/packages/native/promise.test.ts:617-633`). It does not check server state.

### 7.4 What the author sees

- `push()` rejects with `DatabaseSyncEngineError("failed to execute sql: {error:?}")` on the first step error (`database_sync_operations.rs:3720-3733`). The error is a string; there is no per-row verdict, no operation id, and no reason code.
- Local push metadata is updated only on success (`database_sync_engine.rs:3175-3184`).
- Nothing tells the author *which* captured change failed, or whether the server committed the rest of the batch.

### 7.5 How the client rolls back or rebases optimistic state

`apply_changes_internal` is a physical revert followed by a logical replay (`database_sync_engine.rs:2182-…`):

1. **Phase 1, revert to the last synced base.** Drop local WAL frames after the checkpoint watermark, then overwrite pages with the pre-images held in a separate *revert WAL* (`:2338-2369`).
2. **Phase 2, apply the server's pages or logical log** (`:2371-…`).
3. **Phase 4, read the client's own cursor row** from the *pulled* data (`:2690-2711`).
4. **Phase 5, collect local CDC changes above that floor** (`:2725-2769`).
5. **Phase 6, replay them on top.** Before replaying, set `pull_gen + 1, change_id 0`, because the replay re-captures the changes under new CDC ids (`:2780-2799`). The same `transform` hook may `skip` or `rewrite` each replayed change (`:2858-2890`).

- **A rejected row disappears locally** if the server advanced the cursor past it (statement-level case, §7.3), because it is below the replay floor. Otherwise it is replayed and stays visible locally while pending.
- The logical (MVCC) path raises the floor to the last *pushed* change id, so an already-pushed value never clobbers a newer remote write (`:2027-2043`).

### 7.6 What happens to the queue after a rejection

- **Statement-level abort:** the queue advances past the rejected row (§7.3). The row silently loses, and the author got one thrown error.
- **Transaction-level abort:** the next `push()` reads the same cursor and resends the same changes in the same order (`database_sync_operations.rs:2903-2934`). **It blocks forever** unless the app's `transform` returns `{ operation: 'skip' }` or rewrites the offending change (`types.ts:22-27`).
- Retries are opt-in through `fetch: retryFetch()`: 3 attempts with 500 ms doubling backoff, on 5xx/429 only (`turso:bindings/javascript/sync/packages/common/run.ts:125-175`).
- Push, pull and checkpoint are serialized by `SyncEngineGuards` locks (`run.ts:267-310`).

### 7.7 Idempotency and dedup

- The server stores a high-water mark per `client_unique_id`, `(pull_gen, change_id)`. It is upserted **in the same transaction as the replayed rows** (`database_sync_operations.rs:3196-3217`).
- A lost response is reconciled by *reading* that mark before the next push (§7.1), never by blind resend.
- Change ids must strictly increase within a push (`:3071-3075`).
- The key is self-asserted (§3), so dedup is not a security boundary.

### 7.8 Writes made directly to the backend database

- Allowed, and first-class. `/v2/pipeline` *is* the database API, and pulls ship pages, so any direct write is in the next pull with no capture step (`turso:cli/sync_server.rs:614-690`). Direct writes win against any pending local change that later replays only the columns it touched.

### 7.9 libSQL embedded replica `sync_offline` (contrast)

- The client pushes **physical WAL frames**, `POST {url}/sync/{generation}/{start}/{end}[/{baton}]` (`libsql:libsql/src/sync.rs:201-221`), when its local frame count exceeds the server's durable frame (`:880-883`). Otherwise it pulls frames (`:955-…`).
- The server answers `{status: "ok"|"conflict", generation, max_frame_no}` (`:363-372`). `"conflict"` → `SyncError::InvalidPushFrameConflict` (`:235-239`), a terminal error with no merge and no rebase. A lower `max_frame_no` → `InvalidPushFrameNoLow`, retried once (`:846-853`). A network failure is swallowed as "0 frames synced" (`:860-875`).
- So libSQL offline writes are single-writer: two offline writers conflict and one must discard. The turso engine's logical push replaced this; the legacy path is still selectable (`turso:sync/engine/src/database_sync_operations.rs:2389-2439`).

### 7.10 SQLSync (contrast)

- **Write.** `mutate(m)` runs the WASM reducer locally *first* and appends the mutation to the client's timeline journal only if it succeeds (`sqlsync:lib/sqlsync/src/timeline.rs:52-61`; `local.rs:99-109`).
- **Ingest.** Frames `{id, lsn, len}` arrive over WebSocket (`replication.rs:13-23`). The journal accepts only the next contiguous LSN (`journal/memory.rs:141-149`). The coordinator queues LSN ranges (`coordinator.rs:74-87`).
- **Apply.** `step()` pops a range and replays it through the *same* reducer in one transaction, then records `__sqlsync_timelines(id, lsn)` in that transaction (`timeline.rs:99-155`; `coordinator.rs:99-125`).
- **Rejection.** A reducer error rolls back that transaction. The range has already been popped from the queue, so it is gone (`coordinator.rs:101`). The backend only logs: `console_error!("error stepping: {:?}", e); continue;` (`demo/cloudflare-backend/src/coordinator.rs:104-107`). No verdict goes back to the client.
- **Queue after rejection.** The LSN is not advanced. The *next* range from that timeline is trimmed only below the applied LSN (`lsn.rs:144-160`), so it applies **past the gap**. The failed mutation is silently dropped, and no dependants are re-checked.
- **Client rollback.** `rebase()` resets storage to the server-committed pages, drops the timeline prefix the server has applied, and re-runs the rest through the reducer (`local.rs:111-122`; `timeline.rs:63-97`). Until a later mutation moves the server's LSN, the failed mutation keeps being re-applied locally.
- **Idempotency** is `(timeline id, lsn)`, trimmed by the applied LSN (`timeline.rs:111-123`).
- **Direct writes:** `mutate_direct` on the coordinator (`coordinator.rs:89-97`).

## 8. Conflict resolution and merge

- **Last push wins, per row operation, by replay.** The server executes whatever arrives last (`turso:bindings/javascript/sync/packages/native/promise.test.ts:566-589`, `last-push-wins`).
  - **Insert** becomes a full-row upsert, `INSERT … ON CONFLICT(pk) DO UPDATE SET` every column (`turso:sync/engine/src/database_replay_generator.rs:514-600`). A key with a NULL component is pre-deleted, because `ON CONFLICT` can't fire on it (`database_sync_operations.rs:3125-3153`).
  - **Update** sets **only the columns the local statement changed**, keyed by the *before* primary key (`database_replay_generator.rs:451-509`; the bitmap of changed columns is `create_row_update`, `:137-162`). This makes it effectively per-column LWW for updates and per-row LWW for inserts.
  - **Delete** goes by primary key (`:605-650`). A delete beats an earlier update; a later upsert resurrects the row.
- **Local view.** Pending local changes are replayed on top of pulled state (§7.5), so the device sees its own unpushed writes win until it pushes.
- **Counters and other domain merges** come through `transform`. Rewrite the captured row into a delta statement, `UPDATE counter SET value = value + ? WHERE key = ?` with `m.after.value - m.before.value` (`promise.test.ts:966-998`). The same hook runs on local replay, so the device's view and the server agree.
- No CRDTs, no list or text merge, and no tombstones beyond SQLite's own.
- **SQLSync: server re-execution plus client rebase**, the Replicache model at the SQL level. The authority replays every mutation through the deterministic WASM reducer against its current state (`sqlsync:lib/sqlsync/src/timeline.rs:99-155`). Clients reset to server pages and replay their unacknowledged suffix (`local.rs:111-122`). Granularity is whatever the reducer writes. Determinism is the app's job: the demo reducer calls `datetime('now')` (`sqlsync:demo/demo-reducer/src/lib.rs:41-44`), so client and server disagree, and the server's value wins on rebase.

## 9. Sync protocol

- **Push:** the Hrana `PipelineReqBody` JSON batch from §7.1 (`turso:sync/engine/src/server_proto.rs:146-…`; `BatchCond` including `IsAutocommit` at `:226-241`). The only response the client reads is `step_errors` (`database_sync_operations.rs:3716-3736`).
- **Pull:** protobuf `POST /pull-updates` with `{server_revision, client_revision, long_poll_timeout_ms, server_pages_selector (roaring bitmap), server_query_selector, stream_kind, encoding}` (`server_proto.rs:16-41`).
  - The reference server returns, for WAL frames `client_revision+1 ..= server_revision`, only the newest image of each page, filtered by the selector (`turso:cli/sync_server.rs:614-690`).
  - **Revision** is opaque to the client and is the WAL `max_frame` on this server (`sync_server.rs:625-635`). It is persisted as `synced_revision` (`turso:sync/engine/src/types.rs:165-215`).
- **Stream kinds:**
  - `Pages` and `LegacyPages`;
  - `ReplaceBasePages`, a full re-base when the delta can't be served; local data is preserved through a backup guard and a follow-up logical pull (`database_sync_engine.rs:221`, `:2378-2560`);
  - an **MVCC logical log** of committed transactions. The client applies it while *excluding its own client id's transactions* (`database_sync_operations.rs:701-745`; `database_sync_engine.rs:2006-2012`).
  - The stream kind is auto-detected and persisted (`database_sync_engine.rs:83-90`).
- **Initial vs live:** bootstrap downloads the whole database or a partial page set (`database_sync_operations.rs:3345-3640`). Live updates come from long-poll pulls (`longPollTimeoutMs`, `types.ts:106-110`).
- **Generations and epochs:**
  - `pull_gen` is bumped on every rebase, and the server's cursor row is interpreted relative to it (§7.1, §7.5).
  - libSQL legacy uses a server `generation`. A server reporting a lower generation than the client's is a fatal `InvalidLocalGeneration` (`libsql:libsql/src/sync.rs:627-645`).
- **Compaction:** local `checkpoint()` moves WAL to the database file and keeps the revert WAL small (`database_sync_engine.rs:1460-1600`; test `promise.test.ts:635-659`). Server-side compaction: **UNVERIFIED** (Turso Cloud).
- **SQLSync:** three bincode messages over WebSocket, `RangeRequest{id, source_range}`, `Range{range}` and `Frame{id, lsn, len}`, with at most 100 outstanding frames (`sqlsync:lib/sqlsync/src/replication.rs:10-23`, `:72-100`). Clients send timeline frames up; the coordinator sends storage (page-journal) frames down (`local.rs:133-172`; `coordinator.rs:128-171`).

## 10. Storage

- **Client:** a local Turso/SQLite file plus `-wal`, a `-wal-revert` file of synced-base pre-images, a `-info` metadata JSON and the `turso_cdc` log table (`turso:sync/engine/src/database_sync_engine.rs:153-172`). **Server:** a SQLite database; the reference server runs Turso core (`turso:cli/sync_server.rs:51-74`).

## 11. Offline and durability

- **Offline-first and unbounded.** Writes are local and CDC-logged. Restart keeps the pending log and pushes it later (`promise.test.ts:661-736`, `persistence-push`/`persistence-offline`). The URL may be deferred until online (`types.ts:78-86`). Multi-tab: n/a — one engine per file; the WASM package runs in a worker (`turso:bindings/javascript/sync/packages/wasm/worker.ts`).

## 12. Transports

- HTTP only (`fetch` override, `types.ts:150-161`): long-poll for pulls, no WebSocket, no P2P. SQLSync uses WebSocket (`sqlsync:demo/cloudflare-backend/src/coordinator.rs:65-67`).

## 13. Presence, ephemeral state and blobs/files

- n/a — none in any of the three; blobs are SQLite `BLOB` columns synced as pages.

## 14. Errors, observability and devtools

- A six-variant `Error` enum, with `DatabaseSyncEngineConflict` only on the legacy WAL push (`turso:sync/engine/src/errors.rs:1-15`); `stats()` exposes pending CDC count, WAL sizes, last push and pull times, revision and bytes (`types.ts:180-216`); logging is `tracing` (`types.ts:114`).

## 15. Testing

- A reference server binary (`tursodb --sync-server`, `turso:cli/sync_server.rs`), a JS fixture that spawns it via `LOCAL_SYNC_SERVER` (`turso:bindings/javascript/sync/packages/native/turso-server.ts:50-60`), and seeded deterministic runtimes for Rust tests (`turso:sync/engine/src/lib.rs:31-60`).

## 16. Public API catalog

- `@tursodatabase/sync`: `connect(opts: DatabaseOpts): Promise<Database>` (`promise.ts:345`); `Database#push()` / `pull(): Promise<boolean>` / `checkpoint()` / `stats()` / `close()` (`:168-215`, `:328`); types `DatabaseOpts`, `DatabaseRowMutation`, `DatabaseRowTransformResult`, `EncryptionOpts`; `retryFetch` (`:351-354`).

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

**Steal**

- **Commit the dedup cursor in the same transaction as the effects, and read it before resending (§7.1, §7.7).** A lost push response is resolved by reading the authority's cursor, not by resending and hoping. For syncmesh, a device or relay should ask for the authority checkpoint's `cursors[author]` before re-offering, rather than trusting `ahead`.
- **Rollback as base restore plus pending replay (§7.5).** The revert WAL holds the confirmed base's pre-image pages, so "recompute" costs the pages the pending overlay touched, not a fold of the whole log. This confirms the three-layer overlay in engine-complete §11.4 and gives it a cheap physical implementation.
- **Run one author-side rewrite hook on push *and* on local replay (§7.5, §8).** `transform` keeps the device's view and the server's result identical, for example counter deltas. It is the right shape for app-defined rebase of a pending op against new confirmed state.
- **Split batches only on transaction boundaries, and test that failure leaves the server on one (§7.1).**
- **Epoch the cursor whenever local ids are reissued (§9, `pull_gen`), or better, never reissue them.** Turso needs `pull_gen` because replay re-captures changes under new CDC ids.
- **SQLSync: re-execute the same deterministic code at the authority, gated by contiguous `(timeline, lsn)` (§7.10).**

**Avoid**

- **An error class that decides the queue's fate (§7.3, §7.6).** A statement-level abort silently half-applies a transaction and skips the row; a transaction-level abort blocks the queue forever. The author gets one string either way. Refusal must be per event, all or nothing, typed, and must never depend on SQLite's abort mode.
- **A self-asserted client id as the idempotency key, writable by any `rw` token (§3, §7.7).**
- **Page replication as the read path (§4, §9).** It rules out any read authorization finer than "the whole database", and partial sync looks like scoping but isn't.
- **Default-write tokens, and `exp` optional (§3, §4).**
- **SQLSync's drop-on-error (§7.10).** A failed mutation vanishes once a later one passes the gap, with no verdict, no cascade, and a reducer that can't see the author.

**Open questions**

- (§8) Turso's update replay is effectively column-level and insert replay row-level. Which granularity should syncmesh's `old`/`next` rules see when a pending update rebases onto a row a direct write changed?
- (§7.8) Turso treats direct database writes as first-class and free. engine-complete §10.1 refuses them with Postgres grants. Is CDC-as-authority-events always the better trade?
- (§7.10) Could an `.authority()` procedure body be a deterministic, sandboxed module like SQLSync's reducer, so peers could pre-run it, as long as it receives the author and grant?
