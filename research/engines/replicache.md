# Replicache — engine dossier

- **Engine:** Replicache (Rocicorp). It is the push/pull/poke and rebase ancestor of Zero, and Zero's client still embeds it.
- **Repo:** https://github.com/rocicorp/mono (`packages/replicache`; docs in `packages/replicache-doc`)
- **Commit:** `89787f827fe27e451ff9f927e4096620cb8d5624` (2026-10-05)
- **Clone root:** `/tmp/zero-rocicorp-20261005` — every `path:line` below is relative to it.
- **Main package:** `replicache` **15.2.1** (`packages/replicache/package.json:2-3`).

**Evidence caveat.** Replicache is **client-only**. It ships no server ("Bring Your Own Backend"). Every claim below about server behaviour comes from the protocol contract in `packages/replicache-doc/docs/reference/server-{push,pull}.md` and the sample server code embedded in `packages/replicache-doc/docs/byob/remote-mutations.md`. Those are docs, not shipped code, so they are marked **(contract)**. Client behaviour is cited from source.

---

## 1. Topology and roles

- Client/server star. Each browser profile runs Replicache instances that form a **client group**: tabs share IndexedDB, and each tab has its own `clientID` (`src/persist/clients.ts:402-445`).
- **Your server is authoritative.** It exposes two HTTP endpoints, push and pull, plus an optional "poke" channel (WebSocket, SSE or anything else) that tells clients to pull now.
- There is no Replicache server process (contract: `docs/concepts/how-it-works.md:31`, "A poke is a contentless hint delivered over pubsub").
- The client pulls on a timer as well: `pullInterval` defaults to 60 s (`src/replicache-impl.ts:545`; watchdog in `src/connection-loop-delegates.ts:32`).

## 2. Data model and schema

- **Key/value**: string key → JSON value (`ReadonlyJSONValue`).
  - `WriteTransaction.set(key, value)` / `del(key)` (`src/transactions.ts:291-302`).
  - `ReadTransaction.get` / `has` / `isEmpty` / `scan({prefix, start, limit, indexName})` (`transactions.ts:66-94`).
- Optional secondary **indexes** over JSON paths: `ReplicacheOptions.indexes` (`src/replicache-options.ts:213-215`, `src/index-defs.ts`).
- There are no tables, types or relationships. Structure lives in key prefixes chosen by the app.
- **IDs:** the app generates them on the client. Replicache generates only `clientID`, a random 18-character base32 string (`src/persist/make-client-id.ts`), and per-client sequential `mutationID`s (`src/db/commit.ts:62-71`).
- **Schema evolution:**
  - `schemaVersion` is an app-chosen string sent on push and pull (`src/sync/push.ts:58-70`, `src/sync/pull.ts:61-71`) and embedded in the IDB name `rep:${name}:${formatVersion}:${schemaVersion}` (`src/make-idb-name.ts`).
  - A new `schemaVersion` therefore opens a **new local database**.
  - Pending mutations in the old database are pushed by **mutation recovery**, which scans other client groups and databases every 5 min and when the client comes back online (`replicache-impl.ts:163`, `:855-856`, `:1101-1108`; `src/mutation-recovery.ts`).
  - Client groups are also keyed by **mutator names + index definitions**. A client whose code changes them forks or creates a new group (`persist/clients.ts:420-445`, `mutatorNamesEqual`, `indexDefinitionsEqual`).
  - The server can answer `{error:'VersionNotSupported', versionType?: 'pull'|'push'|'schema'}`, which fires `onUpdateNeeded` (`src/error-responses.ts:32-55`; `replicache-impl.ts:1254-1263`).
  - (contract) A mutator name must not be removed while it can still be replayed. If it is, rebase stubs a no-op and logs an error (`src/db/rebase.ts:56-72`).

## 3. Identity and auth

- **Credential:** `auth` string (`replicache-options.ts:27-31`), sent as `Authorization: <auth>` together with `X-Replicache-RequestID` on the default push and pull fetches (`src/call-default-fetch.ts:14-19`).
- **Who verifies:** your endpoints (contract `docs/reference/server-push.md:44-46`: "It is prudent to also verify that the `clientID` passed in the `PushRequest` in fact belongs to that user").
- **Refresh:** on HTTP 401 the client calls `getAuth()` and retries, up to `MAX_REAUTH_TRIES = 8` (`replicache-impl.ts:146`, `:1112-1183`).
- **Integrations:** none built in. Any token string works. Clerk and Better Auth: n/a — nothing in the repo.
- **Device identity:** random `clientID` and `clientGroupID`, no keys. `profileID` identifies the browser profile (`replicache.ts:279`).

## 4. Permissions

n/a — Replicache has no permission system. All read filtering happens in the app's pull handler, which decides what goes into each client's view, and all write authorization in the app's push handler (contract `docs/reference/server-push.md`). On the client every write is allowed.

## 5. Reads and lookups

- **One-shot:** `rep.query(tx => tx.get(key) | tx.scan({prefix}).toArray())` (`src/replicache.ts:466`).
- **Live:** `rep.subscribe(body, {onData, onError, onDone})` re-runs `body` when any key it read changes. It "tracks the keys that `body` accesses each time it runs" and "only re-fires `onData` in the case that a result changes by deep equality" (`replicache.ts:400-432`).
- `rep.experimentalWatch(cb, {prefix, initialValuesInFirstDiff})` delivers raw key diffs (`replicache.ts:449-459`). Zero builds its IVM on top of it.
- **Joins, ordering, pagination:** only key order, index scans with `start` and `limit` (`src/scan-options.ts`), and app code.
- **Lookup by id:** `tx.get(key)`.
- **Partial replication:** whatever the pull handler returns for that client group (the "Client View"). Replicache stores a full local replica of that view, and the server chooses the shape (contract `docs/byob/design-client-view.md`, `docs/strategies/*`).

## 6. Writes

- Mutators are registered at construction (`ReplicacheOptions.mutators`, `replicache-options.ts:174`) and called as `rep.mutate.name(args)`.
- `#mutate` creates a **local commit** on the main head, assigns `mutationID = lastMutationID+1` for this client, runs the mutator with `reason: 'initial'`, commits, kicks the push loop and fires subscriptions (`replicache-impl.ts:1978-2068`).
- If the mutator throws, nothing is committed or queued and the promise rejects (`:2049-2056`).
- **Return value:** `Promise<R>`, the mutator's own return value from the *local* run. There is no server acknowledgement on this path. Zero adds `{client, server}` only through its `zero` hook (`replicache-impl.ts:1940-1958`).
- **Transactions:** one mutator call is one atomic local commit.
- **Batching:** pushes send *all* pending local commits in order (`src/sync/push.ts:120-160`). `pushDelay` defaults to 10 ms (`replicache-impl.ts:542`).

## 7. Backend ingest, rejection and rollback

### 7.1 How the server receives a write

- **Transport:** HTTP `POST pushURL` with JSON body `PushRequestV1` (`src/sync/push.ts:58-78`):
  ```ts
  type PushRequestV1 = { pushVersion: 1; schemaVersion: string; profileID: string;
                         clientGroupID: ClientGroupID; mutations: MutationV1[] };
  type MutationV1   = { id: number; name: string; args: ReadonlyJSONValue; timestamp: number; clientID: ClientID };
  ```
- The pending list is every local commit between the base snapshot and the main head, in mutation-id order. The client pushes it *in full* on every push (`push.ts:122-160`).
- In a client group, that includes **other tabs' clientIDs** once they have been refreshed into this tab (`commitIsLocalDD31`, `src/db/commit.ts:112-128`).
- A custom `pusher(req, requestID) => Promise<PusherResult>` can replace HTTP entirely (`replicache-options.ts:199`; `src/pusher.ts:14-24`).

### 7.2 Validation order on the server (contract — app-implemented)

From `docs/reference/server-push.md:132-202` and the sample at `docs/byob/remote-mutations.md:43-160`:

1. Reject an unexpected `pushVersion` (`server-push.md:202`).
2. Verify `Authorization` and that `clientID` belongs to the user (`:44-46`).
3. For **each mutation, in its own transaction** (or a batch transaction, `:161-163`):
   - a. Read the client's `lastMutationID`, locking with `SELECT … FOR UPDATE` on a version row in the sample (`remote-mutations.md:92`).
   - b. `mutation.id < lmid+1` → **skip**, already processed (`remote-mutations.md:104-109`; `server-push.md:189-190`).
   - c. `mutation.id > lmid+1` → **abort** with an error; "can never happen" if the client is correct (`remote-mutations.md:114-118`; `server-push.md:191-192`).
   - d. Run the server-side mutator.
   - e. Set `lastMutationID = id` **in the same transaction** as the effects (`server-push.md:155-159`, "must be revealed atomically").
4. Respond with any body; **the body is ignored** (`server-push.md:128-130`). The client inspects only `ClientStateNotFound` and `VersionNotSupported` (`src/get-default-pusher.ts:38-43`; `src/pusher.ts:22-24`).
5. Optionally poke the other clients (`remote-mutations.md:73`).

### 7.3 Can it reject? What triggers it?

- **Permanent rejection** (contract): "If a mutation is invalid or cannot be handled, the server must still mark the mutation as processed by updating the `lastMutationID`. Otherwise, the client will keep trying to send the mutation and be blocked forever" (`server-push.md:167-169`).
  - The sample implements this as **catch → re-run the transaction in "error mode"**, which skips the effects and only bumps the LMID (`remote-mutations.md:53-64`, `:120-140`, `:144-150`). Zero copied exactly this pattern (see `zero.md` §7.3).
- **Temporary rejection** (contract): abort without bumping the LMID and return an error status. "Replicache will consider the server offline and try again later." The docs warn that "Temporary errors block synchronization" (`server-push.md:171-183`).
- **Whole-group rejection:** `{error:'ClientStateNotFound'}` → `disableClientGroup()` + `onClientStateNotFound` (default reload) (`replicache-impl.ts:1244-1246`, `:1684-1691`). `{error:'VersionNotSupported'}` → `onUpdateNeeded` (`:1242-1243`).

### 7.4 What the author sees

- **Nothing per mutation.** `rep.mutate.x()` resolved when the local commit landed (`replicache-impl.ts:2038-2066`). No API reports "the server rejected mutation 42".
- The only signal is **state**: the next pull or poke advances `lastMutationIDChanges[clientID]` past 42 with a patch that lacks its effects. The app's subscriptions re-fire with the server's state.
- If the app needs reasons, it must write them into the Client View itself. The sample has a TODO: "You can store state here in the database to return to clients" (`remote-mutations.md:131-133`). Zero's `mutations` result table is that idea made first-class.
- **Connectivity signal:** `onOnlineChange(false)` when push or pull throws (`PushError`/`PullError`, `replicache-impl.ts:1072-1106`). `onSync(syncing)` reports in-flight sync (`replicache.ts:175-182`).
- **Introspection:** `experimentalPendingMutations()` lists what is still unacknowledged (`replicache.ts:478`; `src/pending-mutations.ts`).

### 7.5 How the client rolls back or rebases

Rebase on every pull or poke (`src/sync/pull.ts`, `src/replicache-impl.ts:979-1036`):

1. `handlePullResponseV1` checks that the response's base cookie still equals the local base snapshot's cookie (else `CookieMismatch`), that no `lastMutationID` goes backwards, and that the cookie only moves forward (`pull.ts:203-263`).
2. It writes a **new snapshot commit** on the `sync` head: the old snapshot's `lastMutationIDs` merged with `lastMutationIDChanges`, plus the patch (`put`/`del`/`clear`) (`pull.ts:286-300`; patch ops in `src/patch-operation.ts:15-48`).
3. `maybeEndPull` collects local commits on `main` whose `mutationID > syncHead.lastMutationIDs[clientID]` (`pull.ts:356-382`). If there are any, it replays them on the sync head with `reason: 'rebase'` (`replicache-impl.ts:1009-1035`; `src/db/rebase.ts:38-144`), then loops.
4. With nothing left to replay, the `main` head is set to the sync head and diffs fire to subscribers (`pull.ts:405-435`; `replicache-impl.ts:1000-1005`).
5. **A rejected mutation disappears at step 3**, because the server bumped the LMID past it, so it is not replayed. **An accepted mutation** disappears the same way, but its effects are now in the snapshot.
6. If a mutator throws **during rebase**, only its prediction is abandoned, and the mutation stays pending and is still pushed (`rebase.ts:118-141`).
7. `rebaseMutation` asserts the replayed mutation's id equals `basis.getNextMutationID(clientID)`, and throws "Inconsistent mutation ID" otherwise (`rebase.ts:76-85`).

### 7.6 The client queue after a rejection

- **Permanent (LMID bumped):** the queue advances. The mutation drops out on the next pull.
- **Temporary (non-200 or network error):**
  - the push loop retries **forever with exponential backoff**: delay doubles from `minDelayMs` 30 ms up to `maxDelayMs` 60 s (`src/connection-loop.ts:8-9`, `:175-200`, `:295`);
  - the request is identical each time, the full pending list in order;
  - so **one permanently failing mutation blocks every later mutation from that client** unless the server bumps its LMID. That is the deadlock the docs warn about (`server-push.md:193-201`).
- **401:** reauth up to 8 times, then the push counts as failed (`replicache-impl.ts:1153-1183`).
- `rep.push({now: true})` bypasses delay and backoff (`replicache.ts:358`).

### 7.7 Idempotency and dedup

- `mutationID` is sequential per `clientID`, assigned locally from the commit chain (`db/commit.ts:62-71`).
- The server stores `lastMutationID` per client and ignores ids at or below it (contract `server-push.md:187-192`).
- The whole pending list is resent until the LMID covers it, so pushes are naturally at-least-once and the LMID makes them exactly-once.
- Several tabs in one group can push the same mutations concurrently. The server's skip rule deduplicates them.

### 7.8 Writes made directly to the backend database

- Allowed and invisible to Replicache until a pull. The pull handler must notice them through its versioning strategy, for example row versions or a global version, and include them in the patch (contract `docs/strategies/*.md`, `docs/reference/server-pull.md:151-167`).
- `clear` + `put`s rebuilds a client from scratch when a diff can't be computed (`server-pull.md:191-196`).

## 8. Conflict resolution and merge

- **Server re-execution plus client rebase**, the same as Zero. Your server mutator decides the outcome against current server state. The client discards its optimistic history and replays pending mutations on the authoritative snapshot.
- Granularity is whatever the app's KV layout and server logic choose; the default effect is per-key last write wins.
- No CRDTs. For text the docs suggest sending Yjs documents through mutations and pull (`docs/howto/text.md`).

## 9. Sync protocol

- **Push:** HTTP POST of `PushRequestV1` (§7.1). The response body is ignored except for two error shapes.
- **Pull:** HTTP POST `{pullVersion:1, schemaVersion, profileID, cookie, clientGroupID}` (`src/sync/pull.ts:61-71`) → `{cookie, lastMutationIDChanges: Record<ClientID, number>, patch: PatchOperation[]}` | `ClientStateNotFound` | `VersionNotSupported` (`src/puller.ts:42-67`).
- **Cookie:** `null | string | number | {order: number|string, …}`, opaque to the client and ordered (`src/cookies.ts:22-26`, `compareCookies` `:38`). The client rejects a response cookie lower than its own (`pull.ts:254-263`) or an LMID that moves backwards (`pull.ts:238-252`).
- **Poke:** in the classic protocol, a contentless hint to pull (contract `docs/concepts/how-it-works.md:31`, `docs/byob/poke.md`). There is also `rep.poke(poke)`, which applies a pushed pull response directly given `{baseCookie, pullResponse}` and throws on base-cookie mismatch (`replicache.ts:389`; `replicache-impl.ts:1312-1361`). This is what Zero uses.
- **Initial versus live:** the first pull with `cookie: null` returns the full view. Later pulls return deltas since the cookie. Resumption is a pull from the last persisted cookie.
- **Compaction and GC:**
  - local commits disappear once acknowledged, since the snapshot replaces them;
  - clients inactive for 24 h are GC'd (`src/persist/client-gc.ts:19`, `clientMaxAgeMs` option `replicache-options.ts:228`);
  - client groups with no clients and no pending mutations are GC'd (`src/persist/client-group-gc.ts:43-46`);
  - heartbeats run every 60 s (`src/persist/heartbeat.ts:14`).
  - Server-side GC: app-defined.

## 10. Storage

- **Client:** a content-addressed DAG of commits, each holding a B-tree map (`src/dag/*`, `src/btree/*`).
  - Snapshot commits carry `cookieJSON` and `lastMutationIDs`. Local commits carry `mutationID`, `mutatorName`, `mutatorArgsJSON`, `clientID`, `timestamp` and `originalHash` (`src/db/commit.ts:257-299`).
  - Heads are `main` and `sync` (`db/commit.ts:26`, `src/sync/sync-head-name.ts:1`).
  - Persisted state = the latest snapshot plus the pending local-mutation log.
  - Backends: IndexedDB (`src/kv/idb-store.ts`), memory (`kv/mem-store.ts`), and SQLite (`kv/sqlite-store.ts`, `/expo-sqlite`, `/op-sqlite`, `/sqlite` exports, `package.json:36-46`).
  - The in-memory "memdag" is periodically persisted to the shared IDB "perdag" (`replicache-impl.ts:148-152`, `:1405-1440`).
- **Server:** app-defined. The contract needs per-client `lastMutationID` stored with the data (`server-push.md:155-159`), plus whatever versioning the pull strategy needs.

## 11. Offline and durability

- **Offline-first.**
  - Mutations always apply locally and queue in IDB, with no time limit and no refusal (contrast Zero, `zero.md` §11).
  - Push and pull back off up to 60 s and resume (`connection-loop.ts:9`).
  - Reads are fully local.
- **Restart:** pending commits are persisted and pushed on the next start.
- **Mutation recovery:** pending mutations from *other* client groups or old databases (for example after a schema bump) are pushed every 5 min and when the client comes online (`replicache-impl.ts:163`, `:855-856`, `:1101-1108`; `src/mutation-recovery.ts:255-280`).
- **Multi-tab:** one client group per profile and mutator set. Each tab has its own clientID and memdag, and tabs exchange commits through persist and refresh of the shared perdag (`src/persist/refresh.ts:61`).
- **Loss cases:**
  - the client group is GC'd or disabled after `ClientStateNotFound`, though disabled groups are excluded from pushes (`persist/client-groups.ts:60-63`, `:231-248`);
  - a client inactive for more than 24 h triggers `onClientStateNotFound` (`replicache-options.ts:225-228`).

## 12. Transports

- HTTP POST for push and pull, through the default fetch or custom `pusher`/`puller` functions.
- Poke over any app channel (WebSocket, SSE, Pusher).
- Exponential backoff in `ConnectionLoop` (`connection-loop.ts:8-9`, `:295`).
- Pull watchdog every `pullInterval` (60 s default).
- Online and offline status is inferred from push/pull exceptions (`replicache-impl.ts:1072-1106`).
- No P2P.

## 13. Presence, ephemeral state and blobs/files

- **Presence and ephemeral state:** none.
- **Blobs:** none. The docs suggest base64 in JSON or storing a URL to external storage (`docs/howto/blobs.md:6-30`).

## 14. Errors, observability and devtools

- **Errors:** `PushError`, `PullError` (`src/pusher.ts`, `src/sync/pull-error.ts`), `TransactionClosedError`, `IDBNotFoundError`, `StorageFailureError`, `ClientStateNotFoundError` (internal).
- **Callbacks:** `onSync`, `onOnlineChange`, `onUpdateNeeded`, `onClientStateNotFound`, `onStorageFailure` (`replicache.ts:175-318`).
- **Logging:** `logLevel` and `logSinks` (`replicache-options.ts:90-106`). Every request carries an `X-Replicache-RequestID` of the form `<clientid>-<sessionid>-<count>` (`docs/reference/server-push.md:50-56`).
- **Devtools:** no inspector. `experimentalPendingMutations()` is the main introspection hook.

## 15. Testing

- Exported: `TEST_LICENSE_KEY` (`src/mod.ts`), `kvStore: 'mem'`, custom `pusher`/`puller` for faking the server, and `pushDelay`/`pullInterval` to suppress sync.
- The docs recommend these instead of mocking (`docs/howto/unit-test.md:6-15`).
- No fake server and no time control are shipped. Internal helpers (`src/test-util.ts`, `src/fetch-mocker.ts`) are not exported.

## 16. Public API catalog

| package | export | signature (as declared) | purpose |
|---|---|---|---|
| `replicache` | `Replicache` | `class Replicache<MD> { constructor(options: ReplicacheOptions<MD>) }` (`src/replicache.ts:45`) | client |
| | `Replicache#mutate` | `get mutate(): MakeMutators<MD>` (`:105`) | call mutators |
| | `Replicache#query` | `query<R>(body: (tx: ReadTransaction) => Promise<R> \| R): Promise<R>` (`:466`) | one-shot read |
| | `Replicache#subscribe` | `subscribe<R>(body: (tx: ReadTransaction) => Promise<R>, options: SubscribeOptions<R> \| ((result: R) => void)): () => void` (`:427-432`) | live read |
| | `Replicache#experimentalWatch` | `experimentalWatch<Options extends WatchOptions>(callback, options?): () => void` (`:449-459`) | key diffs |
| | `Replicache#push` / `pull` | `push({now = false} = {}): Promise<void>`; `pull({now = false} = {}): Promise<void>` (`:358`, `:376`) | force sync |
| | `Replicache#poke` | `poke(poke: Poke): Promise<void>` (`:389`) | apply pushed pull response |
| | `Replicache#experimentalPendingMutations` | `(): Promise<readonly PendingMutation[]>` (`:478`) | pending queue |
| | `Replicache#close` | `close(): Promise<void>` (`:337`) | shutdown |
| | getters/setters | `pullURL`, `pushURL`, `auth`, `name`, `idbName`, `kvStore`, `schemaVersion`, `pullInterval`, `pushDelay`, `puller`, `pusher`, `requestOptions`, `profileID`, `clientID`, `clientGroupID`, `online`, `closed` (`:50-330`) | config/state |
| | callbacks | `onSync`, `onClientStateNotFound`, `onStorageFailure`, `onUpdateNeeded`, `getAuth`, `onOnlineChange` (`:175-315`) | hooks |
| | `ReplicacheOptions` | `{name; pushURL?; pullURL?; auth?; schemaVersion?; pullInterval?; pushDelay?; logLevel?; logSinks?; mutators?; requestOptions?; puller?; pusher?; licenseKey?; kvStore?; indexes?; clientMaxAgeMs?}` (`replicache-options.ts:20-228`) | options |
| | `getDefaultPusher`, `getDefaultPuller` | `getDefaultPusher(rep: {pushURL; auth}): Pusher` (`get-default-pusher.ts:12`) | HTTP impls |
| | `PullError`, `TransactionClosedError`, `IDBNotFoundError`, `StorageFailureError` | classes | errors |
| | `dropDatabase`, `dropAllDatabases`, `deleteAllReplicacheData`, `makeIDBName` | utils | storage mgmt |
| | `filterAsyncIterable`, `mergeAsyncIterables`, `makeScanResult`, `isScanIndexOptions`, `consoleLogSink`, `version`, `TEST_LICENSE_KEY` | utils | |
| | types | `PushRequest`, `Mutation`, `PullRequest`, `PullResponse`, `Pusher`, `Puller`, `PusherResult`, `PullerResult`, `PatchOperation`, `Cookie`, `ReadTransaction`, `WriteTransaction`, `ScanOptions`, `IndexDefinitions`, `KVStore`, `ClientStateNotFoundResponse`, `VersionNotSupportedResponse`, `Poke`, … (`src/mod.ts`) | |
| `replicache/impl` | `ReplicacheImpl` | (`src/impl.ts`) | internal impl used by Zero |
| `replicache/expo-sqlite`, `/op-sqlite`, `/sqlite` | SQLite KV stores | (`package.json:36-46`) | RN/native storage |

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

**Steal**

- **Unconditional local accept plus durable pending log (§6, §11).** This is the offline-first baseline Zero gave up. Pending commits persist and are replayed and pushed whenever possible, with mutation recovery for orphaned databases.
- **Per-client sequential `mutationID` and server `lastMutationID` committed atomically with the effects (§7.2, §7.7).** At-least-once delivery of the whole pending list becomes exactly-once application. Duplicates from many tabs, or from many relays, are harmless.
- **Snapshot plus replay rebase with explicit `reason: 'initial' | 'rebase'` (§7.5).** The id-consistency assert (`rebase.ts:76-85`) catches gaps early, and a throw during rebase drops only the prediction.
- **Cookie monotonicity and LMID-never-goes-backwards checks on every inbound state (§9).** These are cheap invariants that catch a misbehaving authority or a stale relay.

**Avoid**

- **No per-mutation rejection channel (§7.4).** The author learns of a rejection only by watching state change. Build a reason record into the protocol from the start, as Zero later did.
- **Blocking forever on a temporary error (§7.6).** One poison mutation stalls a client's whole queue under infinite backoff. Give the authority a mandatory "consume with error" path and the client a bounded retry with surfaced status.
- **Body-ignored push responses (§7.2).** All semantics ride on the next pull. That is simple, but it couples rejection latency to pull cadence.

**Open questions**

- (§7.2) With several peers relaying one device's mutations, the server's "`id > lmid+1` → abort" rule needs reordering buffers at the authority or the relay. Which side owns them?
- (§9) The cookie is a single ordered server version. What replaces it when a peer that holds a partial copy serves state?
- (§2) Mutator-name and index changes fork client groups, and mutation recovery pushes old groups. Is that enough for devices offline across several schema versions, given the server must still run the old mutator names?
