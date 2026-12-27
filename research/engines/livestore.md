# LiveStore — engine dossier

- **Engine:** LiveStore (event-sourced, SQLite-materialized, client-first sync)
- **Repo:** https://github.com/livestorejs/livestore
- **Commit:** `c943d9bda6fc1bb8a7ccebc453a85a32913af3b6`
- **Clone root (all `path:line` citations are relative to it):** `/Users/jeffersonchukwuka/Developer/playground/livestore`
- **Version:** `@livestore/livestore` `0.4.0-dev.26` (`packages/@livestore/livestore/package.json:3`). `@livestore/common`, `adapter-web`, `adapter-node`, `adapter-cloudflare`, `adapter-expo`, `sync-cf`, `sync-electric`, `sync-s2`, `react`, `utils`, `webmesh` and `devtools-expo` all report the same `0.4.0-dev.26` (`packages/@livestore/sync-cf/package.json:3`, `packages/@livestore/common/package.json`, etc.).
- **Storage format versions:** client eventlog and state file format `liveStoreStorageFormatVersion = 6` (`packages/@livestore/common/src/version.ts:39`). Cloudflare server tables `PERSISTENCE_FORMAT_VERSION = 7` (`packages/@livestore/sync-cf/src/cf-worker/shared.ts:134`). Electric server tables `PERSISTENCE_FORMAT_VERSION = 6` (`packages/@livestore/sync-electric/src/make-electric-url.ts:130`).

Conventions. "Leader" means the leader-thread sync processor (`LeaderSyncProcessor`). "Session" means the client-session sync processor inside a `Store` (`ClientSessionSyncProcessor`). "Backend" means a sync provider (`SyncBackend`). Docs under `docs/` and `contributor-docs/` were only used to find code. The one docs snippet named below is labelled as such and is not used as evidence.

---

## 1. Topology and roles

**Shape: a star with a two-level hierarchy on the client.** Each client process has one **leader** and N **sessions**. The leader is the only part that talks to the backend. The backend is a linear, append-only event log for each `storeId`.

```
 tab/session A ─┐                         ┌─ client B leader ─ sessions…
 tab/session B ─┼─ leader (1 per client) ─┼─ sync backend (1 log per storeId)
 tab/session C ─┘                         └─ client C leader ─ sessions…
```

- **Who is authoritative.** The backend is authoritative only for **total order**. It accepts a batch only when the batch's first `parentSeqNum` equals its current head (`packages/@livestore/sync-cf/src/cf-worker/do/push.ts:72-82`). It never executes business logic or materializers, and it does not know the app schema: the wire event's `args` is `Schema.Any` (`packages/@livestore/common/src/schema/LiveStoreEvent/global.ts:19-26`). State is derived on every client by running materializers (§2). The leader is authoritative for the sessions of its own client. Sessions push to it and can be rejected with `LeaderAheadError` (`packages/@livestore/common/src/leader-thread/LeaderSyncProcessor.ts:1061-1091`).
- **The model is a linear upstream chain.** `SyncState` is defined as `pending`, `upstreamHead` and `localHead` relative to exactly one upstream (`packages/@livestore/common/src/sync/syncstate.ts:7-56`). The session's upstream is the leader. The leader's upstream is the backend.
- **Processes, web** (`packages/@livestore/adapter-web/src/web-worker/client-session/persisted-adapter.ts:205-375`):
  - **Session (main thread).** Holds an **in-memory** SQLite copy of state. It is imported from a snapshot at boot (`persisted-adapter.ts:440-443`), and queries run against it synchronously.
  - **Dedicated leader worker.** Spawned only by the tab that holds the Web Lock `livestore-tab-lock-${storeId}` (`persisted-adapter.ts:205`, `292`, `302-356`). It owns the OPFS state and eventlog databases (`packages/@livestore/adapter-web/src/web-worker/leader-worker/make-leader-worker.ts:140-166`).
  - **SharedWorker.** A proxy: every tab sends requests to it, and it forwards them to the current leader's `MessagePort` (`packages/@livestore/adapter-web/src/web-worker/shared-worker/make-shared-worker.ts:148-233`).
  - **Fallbacks.** `makeSingleTabAdapter` is used when `SharedWorker` is missing (`persisted-adapter.ts:161-175`). `makeInMemoryAdapter` keeps everything in-thread (`packages/@livestore/adapter-web/src/in-memory/in-memory-adapter.ts:106-109`).
- **Processes, other adapters.**
  - **Node.** The leader is single-threaded in-process (`makeAdapter`) or runs in a worker thread (`makeWorkerAdapter`) (`packages/@livestore/adapter-node/src/client-session/adapter.ts:129-134`, `168-172`).
  - **Expo.** The leader runs in the same JS runtime (`packages/@livestore/adapter-expo/src/index.ts:186`, `271`).
  - **Cloudflare client.** A LiveStore client runs *inside a Durable Object* and syncs to the sync DO over DO RPC (`packages/@livestore/adapter-cloudflare/src/create-store-do.ts:95-132`). This is how you get "server-side" LiveStore code: it is just another client.
- **Server (sync-cf).** A Cloudflare Worker `fetch` handler checks the payload, then forwards the request to the Durable Object `idFromName(storeId)` (`packages/@livestore/sync-cf/src/cf-worker/worker.ts:247-259`). There is **one DO per storeId**. It serves WebSocket, HTTP and DO-RPC transports (`packages/@livestore/sync-cf/src/cf-worker/do/durable-object.ts:88-246`). Other providers: Electric (Postgres plus an Electric shape stream, behind a user-written proxy) and S2 (a stream service, behind a user-written proxy) (§7.9).
- **Devtools** connect through a separate mesh, `webmesh` (§14).

## 2. Data model and schema

**Events are the source of truth. Tables are a derived read model.**

- **Events.** `Events.synced({ name, schema })` and `Events.clientOnly({ name, schema })` both wrap `defineEvent` and set `clientOnly` (`packages/@livestore/common/src/schema/EventDef/define.ts:178-183`, `212-217`, `105-148`). Calling an event creator validates its args with `Schema.validateEither` and throws if they are invalid (`define.ts:113-119`). Other options: `facts`, marked experimental (`define.ts:43-58`); `derived` (`define.ts:71`); `deprecated` (`define.ts:86`).

  ```ts
  todoCreated: Events.synced({
    name: 'v1.TodoCreated',
    schema: Schema.Struct({ id: Schema.String, text: Schema.String }),
  }),
  ```
  (example: `examples/web-todomvc-sync-cf/src/livestore/schema.ts:24-27`)

- **Tables.** `State.SQLite.table({ name, columns, indexes? })` (`packages/@livestore/common/src/schema/state/sqlite/table-def.ts:150-190`).
  - Column types: `text`, `integer`, `real`, `blob` (`packages/@livestore/common/src/schema/state/sqlite/db-schema/dsl/field-defs.ts:126-129`).
  - Specialized columns: `json` (stored as text), `datetime` (text), `datetimeInteger`, `boolean` (integer) (`field-defs.ts:222-240`).
  - Each column carries an Effect `Schema` for decoding. Options include `primaryKey`, `nullable` and `default` (example: `examples/web-todomvc-sync-cf/src/livestore/schema.ts:5-13`).
  - **There are no foreign keys or relationships in the DSL.** A grep for `foreignKey`/`references` in `table-def.ts` and `db-schema/dsl` returns nothing. Relations are left to SQL.
- **Client documents.** `State.SQLite.clientDocument({ name, schema, default: { id, value } })` creates a table `{ id text pk, value json }`. It also derives a `${name}Set` event that is `clientOnly: true, derived: true` and has an auto-generated materializer (`packages/@livestore/common/src/schema/state/sqlite/client-document-def.ts:39-137`, especially `72-77` and `101-103`). `makeState` registers those derived materializers (`packages/@livestore/common/src/schema/state/sqlite/mod.ts:49-56`). `SessionIdSymbol` is replaced at runtime with the session id (`packages/@livestore/common/src/adapter-types.ts:117`; `packages/@livestore/common/src/materializer-helper.ts:150-175`).
- **Materializers.** A materializer is `(args, { query, event, eventDef, currentFacts }) => QueryBuilder | sql string | {sql, bindValues, writeTables} | array` (`packages/@livestore/common/src/schema/EventDef/materializer.ts:47-103`).
  - It may read current state through `query` (`materializer.ts:71-76`; implementation at `packages/@livestore/common/src/materializer-helper.ts:46-63`).
  - `currentFacts` is always `new Map()`, with a `TODO properly implement this` (`materializer-helper.ts:69-70`).

  ```ts
  const materializers = State.SQLite.materializers(events, {
    'v1.TodoCreated': ({ id, text }) => tables.todos.insert({ id, text, completed: false }),
  ```
  (example: `examples/web-todomvc-sync-cf/src/livestore/schema.ts:48-49`)

- **Schema object.** `makeSchema({ events, state, unknownEventHandling?, devtools? })` builds `eventsDefsMap` and rejects duplicate event names (`packages/@livestore/common/src/schema/schema.ts:98-143`). `makeState` computes `state.sqlite.hash` **from table ASTs only** (`packages/@livestore/common/src/schema/state/sqlite/mod.ts:58-61`).
- **IDs.**
  - **Row ids** are generated by the app (for example `nanoid()`, which is re-exported at `packages/@livestore/livestore/src/mod.ts:25`). The engine never mints row ids.
  - **Event identity** is the composite sequence number `{ global, client, rebaseGeneration }` plus `clientId` and `sessionId` (`packages/@livestore/common/src/schema/EventSequenceNumber/client.ts:42-50`). See §6 and §9.
  - **clientId** in web is `nanoid(5)` persisted in `localStorage`; **sessionId** is `nanoid(5)` persisted in `sessionStorage` (`persisted-adapter.ts:249-251`, `575-600`). Node defaults `clientId` to the hostname and `sessionId` to `'static'` (`adapter-node/src/client-session/adapter.ts:51`, `189`). Expo defaults `sessionId` to `'static'` (`adapter-expo/src/index.ts:65-66`, `136`).
- **Schema evolution, state side.**
  - The state DB file name embeds the table-schema hash: `state${hash}.db` (`packages/@livestore/adapter-web/src/web-worker/common/persisted-sqlite.ts:119-123`; Node `packages/@livestore/adapter-node/src/leader-thread-shared.ts:69`, `129`; Expo `adapter-expo/src/index.ts:362-365`; CF `packages/@livestore/adapter-cloudflare/src/make-adapter.ts:58-65`).
  - A new table hash therefore means a new, empty file. The leader sees no state tables (`packages/@livestore/common/src/leader-thread/make-leader-thread-layer.ts:102-103`) and runs `recreateDb` (`make-leader-thread-layer.ts:159-162`). With `strategy: 'auto'`, `recreateDb` migrates the tables and **re-materializes the whole eventlog** (`packages/@livestore/common/src/leader-thread/recreate-db.ts:65-84`). With `'manual'`, it calls a user `migrate(oldDbBytes)` (`recreate-db.ts:85-99`).
  - **Changing only a materializer does not change the hash**, so it does not trigger a rebuild (the hash is over tables only, `mod.ts:58-61`).
- **Schema evolution, event side.**
  - **Unknown events.** `resolveEventDef` returns `{ _tag: 'unknown' }` under the `warn` (default), `ignore` or `callback` strategies. Under `fail` it raises `UnknownEventError` (`packages/@livestore/common/src/schema/unknown-events.ts:44-131`).
  - The leader **still writes unknown events to the eventlog** with `schemaHash = -1` and skips materializing them (`packages/@livestore/common/src/leader-thread/materialize-event.ts:42-62`; `packages/@livestore/common/src/schema/schema.ts:15`). The session skips them too (`packages/@livestore/livestore/src/store/store.ts:222-230`). A client on schema N therefore keeps events from N+1 in its log.
  - **Replay after upgrade.** On rebuild, `rematerializeFromEventlog` skips events that are still unknown (`packages/@livestore/common/src/rematerialize-from-eventlog.ts:60-64`). It only *warns* on an event-schema hash mismatch (`rematerialize-from-eventlog.ts:68-72`). It **fails boot** if persisted args no longer decode (`rematerialize-from-eventlog.ts:75-86`).
  - **Code-traced caveat.** Replay only happens inside `recreateDb`. I found no path that replays rows with `schemaHash = -1` once the event definition arrives, unless the table hash also changes and forces a new state file. An upgrade that only adds an event plus a materializer for an existing table therefore leaves earlier unknown events unmaterialized. This is traced from `make-leader-thread-layer.ts:100-103`, `159-162` and `mod.ts:58-61`; I did not test it.
  - **Event-schema drift detection.** `validateSchema` records `Schema.hash(eventDef.schema)` for each event. When the hash changes it just overwrites the record; the compatibility check is commented out as a TODO (`packages/@livestore/common/src/schema-management/validate-schema.ts:32-61`).
- **Materializer purity check, dev only.** The leader and the session hash the SQL each materializer produces (`isDevEnv()` only). A mismatch raises `MaterializerHashMismatchError` (`materialize-event.ts:76-84`; `store.ts:241-254`; `packages/@livestore/common/src/errors.ts:29-37`).
- **Server-side storage formats.** Bumping `PERSISTENCE_FORMAT_VERSION` performs a "soft reset": new table names, and the old data becomes inaccessible (`packages/@livestore/sync-cf/src/cf-worker/shared.ts:118-134`).

## 3. Identity and auth

- **Credential.** An arbitrary JSON `syncPayload`, typed by an optional `syncPayloadSchema`. It is encoded once at `createStore` (`packages/@livestore/livestore/src/store/create-store.ts:355-358`) and handed to the adapter (`create-store.ts:360-370`). The leader decodes it and passes it to the backend constructor as `MakeBackendArgs.payload` (`packages/@livestore/common/src/leader-thread/make-leader-thread-layer.ts:90-91`, `107-110`; `packages/@livestore/common/src/sync/sync-backend.ts:23-27`).

  ```ts
  useStore({
    storeId, schema, adapter, batchUpdates,
    syncPayloadSchema: SyncPayload,
    syncPayload: { authToken: 'insecure-token-change-me' },
  })
  ```
  (example: `examples/web-todomvc-sync-cf/src/livestore/store.ts:19-27`)

- **Transport placement.**
  - **WS:** the payload is URI-encoded JSON in the WebSocket URL query (`?storeId=…&payload=…&transport=ws`) (`packages/@livestore/sync-cf/src/client/transport/ws-rpc-client.ts:73-80`; `packages/@livestore/sync-cf/src/common/mod.ts:10-15`). It is also repeated in every Pull/Push RPC body (`ws-rpc-client.ts:136-138`, `179-183`).
  - **HTTP:** in the URL query on every request, plus the body. Custom `headers` are allowed (`packages/@livestore/sync-cf/src/client/transport/http-rpc-client.ts:76-96`).
  - **DO-RPC:** the push body carries **no payload** (`packages/@livestore/sync-cf/src/client/transport/do-rpc-client.ts:127`).
- **Who verifies, and when (sync-cf).**
  - **Worker.** `validatePayload(payload, { storeId, headers })` runs in `handleSyncRequest` before the request is forwarded to the DO. If `syncPayloadSchema` is set, the payload is decoded first, and a decode failure returns HTTP 400 (`packages/@livestore/sync-cf/src/cf-worker/worker.ts:197-229`). A throw returns HTTP 400 with the error string (`worker.ts:215-227`).
  - **WS:** this happens **once, at the upgrade** (the comment says "This runs only at connection time, not for individual push events", `worker.ts:59-60`).
  - **HTTP:** each request is its own `fetch`, so validation runs **per request** (traced: `makeWorker.fetch`, then `matchSyncRequest`, then `handleSyncRequest`, `worker.ts:82-115`).
  - **DO-RPC:** never passes through the Worker, so `validatePayload` **never runs** (`packages/@livestore/sync-cf/src/cf-worker/do/durable-object.ts:214-223`).
  - **DO.** `onPush`/`onPull` receive `{ storeId, payload?, headers? }` (`packages/@livestore/sync-cf/src/cf-worker/shared.ts:21-32`). Headers reach them only if `forwardHeaders` is configured (`shared.ts:64`, `190-211`). For WS the headers and payload are frozen into the hibernation attachment (`durable-object.ts:173-175`).
  - **Inconsistency:** the HTTP push handler calls `makePush({ payload: undefined, … })` (`packages/@livestore/sync-cf/src/cf-worker/do/transport/http-rpc-server.ts:47`), so `onPush` sees no payload over HTTP. DO-RPC passes `headers: undefined` (`packages/@livestore/sync-cf/src/cf-worker/do/transport/do-rpc-server.ts:53-54`, `72-73`).
- **Token refresh: none in code.** The payload is fixed for the store's lifetime. The web SharedWorker even enforces `syncPayloadEncoded` as an invariant across leader transitions and throws `UnknownError('Store invariants changed across leader transitions')` if it differs (`packages/@livestore/adapter-web/src/web-worker/shared-worker/make-shared-worker.ts:135-169`). A grep for `setSyncPayload|updateSyncPayload|refreshToken` across `packages/@livestore` finds nothing. Expiry has to be enforced per request by the server; on WS that means only at reconnect.
- **Third-party integrations.** None in shipped code. A grep for clerk/better-auth across `packages/` and `examples/` returns nothing.
  - The shipped examples use a static shared secret (`examples/web-todomvc-sync-cf/src/cf-worker/index.ts:15-20`; `examples/web-linearlite/src/server.ts:17-22`):
    ```ts
    const validatePayload = (payload: { authToken: string } | undefined, context: { storeId: string }) => {
      if (payload?.authToken !== 'insecure-token-change-me') {
        throw new Error('Invalid auth token')
      }
    }
    ```
  - A `jose.jwtVerify` pattern exists only as a docs snippet (`docs/src/content/_assets/code/patterns/auth/pass-auth-payload.ts:18-53`). It is located through docs, is not shipped code, and is cited here only to say where it lives.
- **Electric and S2.** The push body is `{ storeId, batch }` with **no payload** (`packages/@livestore/sync-electric/src/api-schema.ts:4-7`; `packages/@livestore/sync-s2/src/api-schema.ts:13-16`). Only pulls carry `payload` (`sync-electric/src/api-schema.ts:9-19`; `sync-s2/src/api-schema.ts:6-11`). Push auth has to come from cookies or ambient HTTP auth in the user's proxy. The Electric example checks the token on GET only; its POST handler has no auth check (`examples/web-todomvc-sync-electric/src/routes/api/electric.ts:27-31` vs `46-57`).
- **Device identity and keys.** `clientId`/`sessionId` are random strings that the client asserts (§2). They are not signed, and the server does not check them against the payload ("TODO handle clientId unique conflict", `packages/@livestore/sync-cf/src/cf-worker/do/push.ts:70`). There is no key material anywhere.

## 4. Permissions

**There is effectively no permission system. Isolation exists only between stores.**

- **Per-store isolation.** Each `storeId` maps to its own DO (`worker.ts:247-248`). The client validates `storeId` against `^[a-zA-Z0-9_-]+$` (`packages/@livestore/livestore/src/store/create-store.ts:447-457`).
- **Hooks.** Everything you can enforce is imperative TypeScript:
  - `validatePayload` at the connection or request (§3).
  - `onPush(message, ctx)` / `onPull(message, ctx)` in the DO. Throwing makes the request fail with `UnknownError` (`push.ts:51-61`; `packages/@livestore/sync-cf/src/cf-worker/do/pull.ts:33-43`).
  - `onPushRes` / `onPullRes` observers (`shared.ts:30`, `32`).
  - **No declarative rules, no rule language, no row or field filtering, no query rewrite.**
- **Read/write asymmetry.**
  - **Writes:** `onPush` sees the whole batch, including `clientId`/`sessionId`/`name`/`args`, and can veto all of it. The consequences of vetoing are in §7.4. **No per-event partial accept.**
  - **Reads:** `onPull` can only veto the *initial* pull request. Live updates are broadcast by the push path straight to **every WebSocket on the DO**, without calling `onPull` (`push.ts:95-167`, especially `149-162`). So once a socket is subscribed it receives every later event in the store. There is no per-subscriber filtering. `onPullRes` is only called once per chunk as an observer (`push.ts:144-146`).
- **Default.** Allow. With no `validatePayload` and no `onPush`, anyone who knows the URL and a `storeId` can read and write (`worker.ts:197` only validates if the hook is supplied).
- **Rule context.** `storeId`, the raw `payload` JSON and forwarded headers (`shared.ts:21-26`; `worker.ts:24-28`). There is no user object. Any token decoding happens in your own code.
- **Client-side "rules".** A materializer gets `event.clientId`/`sessionId` (`materializer.ts:100-101`), so it *could* ignore events from unwanted clients. But those ids are unauthenticated (§3), and different client versions could then disagree on state.
- **Reusable building blocks.** None beyond plain functions.

## 5. Reads and lookups

- **APIs.**
  - `store.query(queryable)` runs synchronously against the session's in-memory SQLite (`packages/@livestore/livestore/src/store/store.ts:611-683`).
  - `queryDb(queryBuilder | { query, schema, bindValues }, { map?, label?, deps? })` creates a `LiveQueryDef` (`packages/@livestore/livestore/src/live-queries/db-query.ts:75-120`).
  - `computed(fn, { label?, deps? })` (`packages/@livestore/livestore/src/live-queries/computed.ts:61-67`).
  - `signal(default, { label? })` with `store.setSignal` (`packages/@livestore/livestore/src/live-queries/signal.ts:51-56`; `store.ts:700-715`).
  - `store.subscribe(queryable, cb, opts?)`, or an `AsyncIterable` form when no callback is given (`store.ts:465-575`).
  - React: `useQuery` / `useQueryRef` (`packages/@livestore/react/src/useQuery.ts:30-148`) and `useClientDocument` (`packages/@livestore/react/src/useClientDocument.ts:24-29`, `137-147`).
- **Query builder.** `select`, `where` (with ops), `count`, `orderBy`, `offset`, `limit`, `first`, `insert`, `onConflict`, `update`, `delete`, `returning` (`packages/@livestore/common/src/schema/state/sqlite/query-builder/api.ts:221-405`). Lookup by id is `where({ id }).first()` or `clientDocument.get(id)`. **There is no relation or join API.** Joins mean raw SQL in `queryDb({ query, schema })` (example in the JSDoc at `db-query.ts:55-63`). Pagination is `limit`/`offset` only; there are no cursors.
- **Live-query mechanism.**
  - The store keeps one reactive `Ref` per **table** (`store.ts:325-371`, with the comment "TODO generalize the `tableRefs` concept to allow finer-grained refs" at `325`).
  - Each `queryDb` thunk finds the tables its SQL reads through SQLite's `tables_used()` table-valued function (`packages/@livestore/livestore/src/SqliteDbWrapper.ts:60-62`, `135-160`) and depends on those table refs (`db-query.ts:367-381`).
  - On commit or pull, the materializer's `writeTables` set those refs dirty (`store.ts:820-839`, `305-313`). The query result cache is invalidated per table as well (`SqliteDbWrapper.ts:193`).
  - **Granularity: table-level.** Any write to a table re-runs every query that touches it.
- **Reactive graph.** Eager, topologically ordered refresh with equality cutoff at each thunk (`packages/@livestore/livestore/src/reactive.ts:16-22`). `queryDb` equality is `Schema.equivalence(resultSchema)` (`db-query.ts:323-337`). Effects are wrapped in the `batchUpdates` the app supplies (`reactive.ts:472-480`). `useQuery` additionally `deepEqual`s before calling `setState` (`useQuery.ts:123`).
- **Identity preservation: none.** Results are re-decoded on every recompute (`db-query.ts:397`, `421`). Re-renders are prevented by the equality checks, not by structural sharing.
- **First delivery: synchronous.**
  - `store.subscribe` calls `effect.doEffect` immediately, before it returns (`store.ts:519-543`). `skipInitialRun` still runs the effect to register dependencies but suppresses the callback (`store.ts:535-539`).
  - `useQuery` computes the initial result synchronously in `useMemo` (`useQuery.ts:101-107`).
  - Store creation itself is async. `useStore` suspends through `React.use(promise)` (`packages/@livestore/react/src/useStore.ts:70-72`).
- **Replication scope: a full replica per storeId.**
  - There are no shapes, buckets or subscriptions. Pull is "all events after cursor" (`pull.ts:49-51`; `packages/@livestore/sync-cf/src/cf-worker/do/sync-storage.ts:247-250`). Partitioning means splitting data across `storeId`s (there is an example directory `examples/web-multi-store`).
  - Electric uses one shape per store event table (`packages/@livestore/sync-electric/src/make-electric-url.ts:89`), not a partial-data shape.
- **Event-log reads.** `store.events(options)` / `eventsStream` stream **confirmed** events only, with filters for event name, clientIds and sessionIds (`store.ts:864-941`).

## 6. Writes

- **API.** `store.commit(...events)`, `store.commit(txnFn)` or `store.commit(options, ...)`, where options are `{ label?, skipRefresh?, spanLinks?, otelContext? }` (`store.ts:769-786`; `packages/@livestore/livestore/src/store/store-types.ts:257-262`).

  ```ts
  store.commit(events.todoCreated({ id: nanoid(), text: 'Buy milk' }))
  ```
  (JSDoc at `store.ts:724`)

- **Return value: `void`** (`store.ts:770-785`). There is no promise, no handle and no event id returned.
- **Pipeline** (`store.ts:786-861`):
  1. Replace `SessionIdSymbol` in the args (`798-799`).
  2. `encodeEvents` assigns sequence numbers from the session's `localHead` (`packages/@livestore/common/src/sync/ClientSessionSyncProcessor.ts:266-290`).
  3. Materialize synchronously into the in-memory DB. Multiple events go into one SQLite transaction (`store.ts:807-816`). Each event's effect is captured as a SQLite session changeset (`ClientSessionSyncProcessor.ts:292-312`; `packages/@livestore/livestore/src/SqliteDbWrapper.ts:114-127`).
  4. `syncProcessor.push` merges into the session `SyncState` as `local-push` and enqueues the events for the leader (`ClientSessionSyncProcessor.ts:314-342`).
  5. Set the table refs, which triggers one reactive refresh (`store.ts:820-839`).
  - If anything throws, the **store shuts down** (`Effect.catchAllCause((cause) => Effect.fork(this.shutdown(cause)))`, `store.ts:858`).
- **Optimistic.** Yes. Local state changes before the leader or backend sees the event.
- **Transactions and batching.**
  - Session: a multi-event commit is atomic locally (`store.ts:811-813`).
  - Leader: applies up to `localPushBatchSize` (default 10) events per DB transaction across the state and eventlog DBs (`LeaderSyncProcessor.ts:163`, `622-651`).
  - Backend: there is **no cross-request atomicity**. Pushes are split into `backendPushBatchSize` (default 50, `LeaderSyncProcessor.ts:164`) and then into ≤100 events / ≤900 KB chunks per RPC (`packages/@livestore/sync-cf/src/common/constants.ts:9-18`; `ws-rpc-client.ts:169-191`). The interface says "TODO support transactions" (`packages/@livestore/common/src/sync/sync-backend.ts:65`). A multi-event commit can therefore be partly accepted by the server.
- **Session to leader backpressure.** The web leader handles `PushToLeader` with `waitForProcessing: true`, so the session's push RPC resolves only after the leader has materialized the events (`packages/@livestore/adapter-web/src/web-worker/leader-worker/make-leader-worker.ts:224-231`).
- **ID generation.** Row ids belong to the app. The sequence number is `nextPair`: global events take `global + 1, client 0`; client-only events take the same global and `client + 1` (`packages/@livestore/common/src/schema/EventSequenceNumber/client.ts:228-257`).
- **Sync status.** `store.syncStatus()` / `useSyncStatus` report the **session to leader** state (`pendingCount` = events not yet applied by the leader), not backend confirmation (`store.ts:965-977`; `packages/@livestore/livestore/src/store/store-types.ts:437-451`). Backend-level pending is the leader's `syncState`, exposed on `clientSession.leaderThread.syncState` (`packages/@livestore/common/src/ClientSessionLeaderThreadProxy.ts:38`).

## 7. Backend ingest, rejection and rollback

### 7.1 How the server receives a write

The **sync-cf** server exposes three transports. All three end in the same `makePush` (`packages/@livestore/sync-cf/src/cf-worker/do/push.ts:26-209`).

| Transport | Entry | Frame / schema |
|---|---|---|
| WebSocket | `GET ?storeId&payload&transport=ws` with Upgrade. The Worker validates and forwards to the DO (`worker.ts:251-259`). The DO accepts a hibernating socket and stores `{storeId,payload,pullRequestIds,headers}` in the attachment (`durable-object.ts:168-193`). Messages are routed by `setupDurableObjectWebSocketRpc` (`durable-object.ts:112-145`). | Effect RPC JSON. `SyncWsRpc.Push` payload is `{ storeId, payload?, batch: Global.Encoded[], backendId: Option<string> }`. Success is `PushAck = {}`. Errors are `UnknownError \| ServerAheadError \| BackendIdMismatchError` (`packages/@livestore/sync-cf/src/common/ws-rpc-schema.ts:26-34`; `packages/@livestore/sync-cf/src/common/sync-message-types.ts:50-59`). |
| HTTP | `POST …/http-rpc?storeId&payload&transport=http` (`packages/@livestore/sync-cf/src/cf-worker/do/transport/http-rpc-server.ts:54`). There is a 10 s handler timeout (`http-rpc-server.ts:24-26`). | Effect RPC over HTTP JSON. `SyncHttpRpc.Push` has the same payload and errors (`packages/@livestore/sync-cf/src/common/http-rpc-schema.ts:24-32`). |
| DO RPC | `stub.rpc(Uint8Array)` from another DO, i.e. `adapter-cloudflare` (`durable-object.ts:214-223`). | `SyncDoRpc.Push` `{ batch, backendId, storeId, payload? }` (`packages/@livestore/sync-cf/src/common/do-rpc-schema.ts:41-48`). |

Wire event shape: `{ name, args: any, seqNum: int, parentSeqNum: int, clientId, sessionId }` (`packages/@livestore/common/src/schema/LiveStoreEvent/global.ts:19-26`). The client's `rebaseGeneration` and `client` components are stripped before sending (`.toGlobal()` at `LiveStoreEvent/client.ts`, called in `LeaderSyncProcessor.ts:892`).

### 7.2 Exact validation order (sync-cf)

1. **Worker, before the DO.**
   - `matchSyncRequest` parses `storeId`, `payload` and `transport` from the URL. If they don't parse, the request is not treated as sync (`packages/@livestore/sync-cf/src/cf-worker/shared.ts:144-154`).
   - **`syncPayloadSchema` decode** fails → 400 (`worker.ts:203-209`).
   - **`validatePayload`** throws → 400 (`worker.ts:211-227`).
   - Missing DO binding → 424 (`worker.ts:233-241`).
   - `transport=ws` without an Upgrade header → 426 (`worker.ts:251-257`).
   - All of this is skipped for DO-RPC.
2. **DO `fetch`.** The transport must be enabled, otherwise it throws, which becomes a 500 (`durable-object.ts:157-159`, `201-205`).
3. **RPC decode.** The Effect RPC schema decodes the request, including `LiveStoreEvent.Global.Encoded`. `args` is `Schema.Any`, so **event args are never validated against the app schema** (`global.ts:21`).
4. **`makePush`** (`push.ts`):
   ```ts
   if (pushRequest.batch.length === 0) return SyncMessage.PushAck.make({})                // 47-49
   if (options?.onPush !== undefined) yield* Effect.tryAll(() => options.onPush!(pushRequest, {…}))
     .pipe(UnknownError.mapToUnknownError)                                                // 51-61
   if (pushRequest.backendId._tag === 'Some' && pushRequest.backendId.value !== backendId)
     return yield* new BackendIdMismatchError({ expected: backendId, received: … })      // 63-65
   // inside ctx.blockConcurrencyWhile:                                                    // 68-92, 214-224
   const firstEventParent = pushRequest.batch[0]!.parentSeqNum
   if (firstEventParent !== currentHead)
     return yield* new ServerAheadError({ minimumExpectedNum: currentHead, providedNum: firstEventParent })
   yield* storage.appendEvents(pushRequest.batch, createdAt)                               // 87
   updateCurrentHead(pushRequest.batch.at(-1)!.seqNum)                                     // 89
   ```
   Then it **forks** the broadcast. The broadcast sends the batch as `PullResponse` chunks to **every** WebSocket on the DO, the pusher included ("we're also sending the pullRes chunk to the pushing ws client as confirmation", `push.ts:148`), and to DO-RPC subscribers (`push.ts:95-189`). It calls `Effect.yieldNow()` (`192`), returns `PushAck` (`194`), runs `onPushRes` on success only, since it is an `Effect.tap` (`196-202`), and maps all other errors to `UnknownError` (`203-207`).
5. **Storage constraints.**
   - `seqNum INTEGER PRIMARY KEY` (`packages/@livestore/sync-cf/src/cf-worker/do/sqlite.ts:15`). A duplicate seqNum raises a SQL error, which becomes `UnknownError` (`packages/@livestore/sync-cf/src/cf-worker/do/sync-storage.ts:288-316`).
   - D1 inserts in separate chunks of 14 rows with no transaction (`sync-storage.ts:158-191`). **Code-traced:** a mid-batch failure can leave a partial batch while `currentHead` is not advanced.

**Not validated by the server:**
- The order of events after the first one in a batch. Only `batch[0].parentSeqNum` is checked; `seqNum` values are trusted, and the new head is simply `batch.at(-1).seqNum` (`push.ts:72-89`).
- That `clientId`/`sessionId` belong to the authenticated principal (`push.ts:70` TODO).
- The event name and args against any schema.
- Consistency between the head and the eventlog: "TODO do concistency check with eventlog table" (`packages/@livestore/sync-cf/src/cf-worker/do/layer.ts:83`).

Order caveat: `onPush` runs **before** the backendId and head checks, and **outside** `blockConcurrencyWhile` (`push.ts:51-68`). It runs, with any side effects it has, on batches that are then rejected as `ServerAheadError`. It also runs concurrently with other pushes.

### 7.3 Can it reject? What triggers it?

| Rejection | Trigger | Error on the wire |
|---|---|---|
| Ordering conflict | `batch[0].parentSeqNum !== currentHead` | `ServerAheadError { minimumExpectedNum, providedNum }` (`packages/@livestore/common/src/sync/errors.ts:21-26`) |
| Backend was reset | the client's cached `backendId` ≠ the DO's `backendId` (a nanoid created once per DO, `layer.ts:85-86`) | `BackendIdMismatchError { expected, received }` (`errors.ts:14-19`) |
| Business / auth veto | `onPush` throws, `validatePayload` throws (HTTP), `onPull` throws | `UnknownError` (push/pull), or HTTP 400 at the Worker |
| Storage failure | SQL error, e.g. PK collision | `UnknownError` |

**There is no distinct "rejected for business reasons" error type.** `onPush` failures are indistinguishable from transient server faults (`push.ts:59`).

Electric and S2 (provider client code):
- **Electric:** push failures, non-2xx or `{success:false}`, all become `UnknownError` (`packages/@livestore/sync-electric/src/index.ts:366-380`). There is no `ServerAheadError` path. In the example server, ordering conflicts surface as a Postgres PK violation on `"seqNum" INTEGER PRIMARY KEY` (`examples/web-todomvc-sync-electric/src/server/db.ts:20-36`), which is an HTTP error and so an `UnknownError`.
- **S2:** pushes are blind appends. The proxy helper builds `POST /streams/{s}/records` with no `match_seq_num`/fencing (`packages/@livestore/sync-s2/src/s2-proxy-helpers.ts:159-178`; a grep finds `match_seq_num` only in the generated OpenAPI client). **Code-traced:** two clients can append the same LiveStore `seqNum`, because nothing on the S2 path checks order. Failures become `UnknownError` after a 2× / 100 ms retry (`packages/@livestore/sync-s2/src/sync-provider.ts:81`, `264-305`).

### 7.4 What the author sees

- `store.commit` returns `void` and has already applied the event locally (`store.ts:769-861`). **No backend outcome ever reaches the commit call site.** There is no promise, no callback, no per-event status and no error event.
- The only signals:
  - The leader's `syncState` keeps the event in `pending` (`ClientSessionLeaderThreadProxy.ts:38`).
  - OTEL span events `backend-push-error` / `backend-push-retry-success` (`LeaderSyncProcessor.ts:895-904`).
  - `networkStatus.isConnected` (`make-leader-thread-layer.ts:394-444`).
- `store.syncStatus()` goes to `isSynced: true` once the *leader* has the event. That is backend-agnostic (`store-types.ts:437-451`).
- `onSyncError: 'shutdown'` (the default is `'ignore'`, `packages/@livestore/common/src/sync/sync.ts:16-22`; `make-leader-thread-layer.ts:169`) sends non-retried errors to the shutdown channel. The store then shuts down (`LeaderSyncProcessor.ts:310-331`; the web client shuts down on that channel at `persisted-adapter.ts:255-264`).

### 7.5 How the client rolls back or rebases

**Rollback happens only as part of a rebase triggered by *pulling* newer upstream events. A rejected push is never rolled back.**

- **Leader, pull path** (`LeaderSyncProcessor.ts:700-817`):
  1. Take the push/pull mutex so local pushes pause (`713-717`).
  2. `SyncState.merge({ payload: upstream-advance(newEvents), ignoreClientEvents: true })` (`727-733`).
  3. In merge (`packages/@livestore/common/src/sync/syncstate.ts:240-364`): find the first pending event that differs from the incoming event at the same position (`findDivergencePoint`, `431-468`). Equality is `isEqualEncoded`: same global/client seqNum, name, clientId, sessionId and canonicalized args (`packages/@livestore/common/src/schema/LiveStoreEvent/client.ts:199-208`).
     - **No divergence → `advance`.** Matching pending events become `confirmedEvents`; the rest stay pending (`syncstate.ts:290-333`).
     - **Divergence → `rebase`.** `rollbackEvents = divergentPending`. The pending events are re-numbered on top of the new upstream head with `rebaseGeneration + 1` (`syncstate.ts:334-363`, `470-491`; `LiveStoreEvent/client.ts:135-147`).
  4. On `rebase`: `restartBackendPushing(rebasedPending)` clears the backend push queue, re-offers, and restarts the push fiber (`LeaderSyncProcessor.ts:751-755`, `364-375`). Then `rollback(...)` (`757-763`) **applies inverted SQLite session changesets in reverse order** and deletes those eventlog and changeset rows (`packages/@livestore/common/src/leader-thread/materialize-event.ts:169-223`; `invert().apply()` at `198`). The conflict handler force-replaces on DATA/CONFLICT and omits otherwise (`packages/@livestore/sqlite-wasm/src/make-sqlite-db.ts:237-262`).
  5. Broadcast `upstream-rebase { rollbackEvents, newEvents }` to the sessions (`LeaderSyncProcessor.ts:765-768`).
  6. Re-materialize the new and rebased events in one transaction (`804`), update the backend head (`741`), and trim changeset rows below the new backend head (`800`, `928-932`).
- **Session** (`packages/@livestore/common/src/sync/ClientSessionSyncProcessor.ts:143-263`): on `rebase`, interrupt the leader-push fiber, clear the leader push queue (`181-186`), apply each rolled-back event's in-memory `sessionChangeset` in reverse (`198-204`), re-enqueue the rebased pending events (`208`), restart pushing (`212`), materialize `newEvents` (`230-248`), and refresh the affected tables (`248`).
- **Semantics.** Rebase means "undo my effects, apply theirs, re-run my materializers on the new base". The args are unchanged. A materializer that reads state (`query`) may produce different SQL after the rebase. Nothing re-asks the user.

### 7.6 The client's queue after a rejection

`backgroundBackendPushing` (`LeaderSyncProcessor.ts:856-926`):

```ts
const pushResult = yield* syncBackend.push(queueItems.map((_) => _.toGlobal())).pipe(Effect.either)
…
if (error._tag === 'ServerAheadError') {
  // It's a core part of the sync protocol that the sync backend will emit a new pull chunk alongside the ServerAheadError
  return yield* Effect.never
}
return yield* error
}).pipe(
  Effect.retry({
    schedule: Schedule.exponential(Duration.seconds(1)).pipe(
      Schedule.modifyDelay((_, delay) => Duration.min(delay, Duration.seconds(30)))),
    while: (error) => error._tag === 'IsOfflineError' || error._tag === 'UnknownError',
  }),
```
(`LeaderSyncProcessor.ts:892-921`)

- **`ServerAheadError` → the push fiber parks forever.** It is unblocked only when the pull path calls `restartBackendPushing` (`LeaderSyncProcessor.ts:755`, `780`), which happens only for a non-empty pull chunk (`706-711`).
  - With `livePull: false`, the pull fiber exits after its first drain (`852-853`). **Code-traced:** a `ServerAheadError` then stalls pushing until restart.
  - `createStoreDo` defaults to `livePull = false` (`packages/@livestore/adapter-cloudflare/src/create-store-do.ts:106`), so DO-hosted clients are exposed to this. The test at `tests/package-common/src/leader-thread/LeaderSyncProcessor.test.ts:520-551` documents the "parks (Effect.never)" behaviour and unblocks it with `advance`.
- **`UnknownError` / `IsOfflineError` → retry forever** with exponential backoff from 1 s, capped at 30 s (`916-921`; test "recovers from backend push errors", `LeaderSyncProcessor.test.ts:600-628`).
  - **An `onPush` veto is therefore retried forever.** The batch, and everything queued behind it (FIFO `BucketQueue`, `871`), is **blocked**.
  - It can only drain if some later pull produces a rebase that renumbers the events. That is not a rejection: the same events are retried with new seqNums, and the veto fires again.
  - Local state keeps the vetoed event's effects indefinitely. The store never learns it was rejected.
- **`BackendIdMismatchError` → `onBackendIdMismatch`** (default `'reset'`). `'reset'` clears the eventlog/sync-status rows and drops every state table, then shuts down with `IntentionalShutdownCause('backend-id-mismatch')` (`LeaderSyncProcessor.ts:1097-1160`; `packages/@livestore/common/src/sync/sync.ts:23-42`). **Unsynced local events are deleted** (`clearLocalDatabases`, `1147-1160`). `'shutdown'` and `'ignore'` are the alternatives. Tests: `LeaderSyncProcessor.test.ts:631-790`.
- **Pull-side errors.**
  - The pull fiber retries only on `IsOfflineError` (`LeaderSyncProcessor.ts:385-390`). Anything else (`UnknownError` from an `onPull` veto, `MaterializeError` from a poison event pushed by another client) goes to `maybeShutdownOnError`.
  - Under the default `'ignore'`, that just returns (`310-325`). **Live pulling stops silently** for that client. Pushes continue but will eventually hit `ServerAheadError` and park.
  - The same applies to the local-push fiber: a `MaterializeError` in the leader ends `backgroundApplyLocalPushes` (`333-348`). Because sessions push with `waitForProcessing: true` (§6), **code-traced:** session pushes then hang.
- **Intra-client rejection (session → leader).**
  - The leader validates every incoming batch: monotonic order (`NonMonotonicBatchError`) and `batch[0] > pushHead` (`LeaderAheadError`) (`LeaderSyncProcessor.ts:1061-1091`; error classes at `packages/@livestore/common/src/leader-thread/RejectedPushError.ts:24-106`).
  - Queued items with an older `rebaseGeneration` are dropped and failed with `StaleRebaseGenerationError` (`LeaderSyncProcessor.ts:480-514`).
  - A `reject` merge fails that batch and every queued item of the same generation (`538-578`).
  - The session catches any `RejectedPushError`, **clears its leader push queue** and waits. The leader's next pull payload makes it rebase and re-push (`ClientSessionSyncProcessor.ts:125-138`, `168-212`).
  - All other leader-push failures shut the session down (`ClientSessionSyncProcessor.ts:137`).

### 7.7 Idempotency and dedup

- **There are no mutation ids or idempotency keys.**
- **Dedup by order.** A retried batch whose first parent is no longer the head gets `ServerAheadError` (`push.ts:72-82`). The DO's PK on `seqNum` rejects exact re-inserts (`sqlite.ts:15`).
- **Dedup by content on pull.** If a push succeeded but the ack was lost, the retry gets `ServerAheadError`. The next pull returns the same events, the pusher being a broadcast target (`push.ts:148`). `isEqualEncoded` then matches them against pending and confirms them (`syncstate.ts:290-333`; `LiveStoreEvent/client.ts:199-205`).
- **Leader push head guard.** `pushHeadRef` stops two sessions from pushing the same seqNum twice before the queue drains (`LeaderSyncProcessor.ts:188-200`, `209-211`).
- **Pull dedup.** `upstream-advance` events at or below `upstreamHead` are a `dieDebugger` (`syncstate.ts:269-277`), i.e. treated as a bug, not skipped.

### 7.8 Writes made directly to the backend database

- **sync-cf, DO SQLite.** Not externally queryable (`shared.ts:73-75`). A write from inside the DO class that bypasses `makePush` would skip `currentHeadRef` and the broadcast, since the head is cached in memory and in `context_7` (`layer.ts:77-101`).
- **sync-cf, D1.** The eventlog is in D1 but `currentHead` lives in DO SQLite (`layer.ts:72-75`, `88-94`). **Code-traced consequence:** an external `INSERT` of `seqNum = head + 1` is not broadcast. The next client push passes the parent check and then collides on the PK, giving `UnknownError` and an endless retry.
- **Electric.** Rows inserted directly into the event table flow to clients like any other event. `UPDATE`/`DELETE` on the event table make the client fail with `InvalidOperationError` ("This results from directly mutating the event log…", `packages/@livestore/sync-electric/src/index.ts:20-23`, `272-283`). The pull stream then errors with `UnknownError` (`295-297`).
- **Supported way to write server-side.** Run a LiveStore client on the server (`createStoreDo`, `create-store-do.ts:95-132`) and `commit` events. Those events go through the same ordering check and rebase as any other client.

### 7.9 Summary (one line per provider)

| Provider | Order check | Business reject | Client outcome |
|---|---|---|---|
| sync-cf | `parentSeqNum === head`, under `blockConcurrencyWhile` (`push.ts:68-92`) | `onPush` throws → `UnknownError` | infinite backoff retry; the queue is blocked |
| sync-electric | only whatever your proxy does (example: PK) | proxy returns non-2xx / `success:false` → `UnknownError` (`index.ts:366-380`) | infinite backoff retry |
| sync-s2 | none (blind append) | proxy non-2xx → `UnknownError` after 2 quick retries (`sync-provider.ts:302`) | infinite backoff retry at the leader |
| mock (tests) | `batch[0].seqNum > head` (`packages/@livestore/common/src/sync/validate-push-payload.ts:7-18`) | `failNextPushes` | as configured |

## 8. Conflict resolution and merge

- **Model: rebase of an event log on a server-ordered total order.** The first writer to extend the head wins. Everyone else rebases their pending events on top (`syncstate.ts:191-425`). This is git `push --ff-only` plus `pull --rebase`, at **event granularity**.
- **There is no LWW, no CRDT and no field merge in the engine.** "Merge" is whatever the materializers do when they are re-applied in the new order. For example, two `update(...).where({id})` on the same row resolve to the last one applied, so the effect is LWW by server order at whatever granularity the materializer writes (row or column).
- **Re-execution happens on clients, not the server.** Rebased events re-run their materializers locally (`LeaderSyncProcessor.ts:804`; `ClientSessionSyncProcessor.ts:230-248`). The server never re-executes.
- **Determinism requirement.** Every client must produce the same SQL for the same event. This is checked only in dev, by hash (§2).
- **Counters, lists, text.** No primitives. You model them as events (`incremented`, `itemMoved`) whose materializers compute from current state through `query`. There is no text CRDT.
- **Facts / compaction DAG** (`packages/@livestore/common/src/sync/next/*`, including `compactEvents` at `packages/@livestore/common/src/sync/next/compact-events.ts:15`). This is **not wired into runtime**. It is exported only through `@livestore/common/sync/next`, a grep finds no runtime importer, and `currentFacts` is always empty (`materializer-helper.ts:69-70`).

## 9. Sync protocol

- **Messages (sync-cf).**
  - `PullRequest { cursor: Option<{ backendId, eventSequenceNumber }> }` → stream of `PullResponse { batch: [{ eventEncoded, metadata: Option<{ _tag, createdAt }> }], pageInfo: MoreUnknown | MoreKnown(remaining) | NoMore, backendId }` (`packages/@livestore/sync-cf/src/common/sync-message-types.ts:11-46`; `packages/@livestore/common/src/sync/sync-backend.ts:143-155`).
  - `PushRequest { batch, backendId: Option }` → `PushAck {}` (`sync-message-types.ts:50-59`).
  - WS `Pull` has an extra `live: boolean` (`ws-rpc-schema.ts:14-25`).
  - Admin messages (`AdminResetRoomRequest`, `AdminInfoRequest`) are defined (`sync-message-types.ts:71-96`) but not implemented ("TODO add admin RPCs" at `ws-rpc-schema.ts:36`, `do-rpc-server.ts:33`; "TODO implement admin requests" at `http-rpc-server.ts:40`).
- **Cursors and versions.**
  - **Global seqNum.** A dense integer assigned by the *client* (head + 1) and accepted by the server only if its parent is the head (§7.2).
  - **Client cursor.** `upstreamHead.global` is persisted in `__livestore_sync_status.head` (`packages/@livestore/common/src/schema/state/sqlite/system-tables/eventlog-tables.ts:53-60`; `packages/@livestore/common/src/leader-thread/eventlog.ts:195-201`). Per-event `syncMetadataJson` (CF `createdAt`, Electric `{offset,handle}`, S2 `{s2SeqNum}`) is stored in the eventlog and fed back as the cursor (`eventlog.ts:280-300`; `packages/@livestore/sync-electric/src/index.ts:145-149`; `packages/@livestore/sync-s2/src/types.ts:22-26`).
  - **backendId.** Server identity, persisted on the client (`packages/@livestore/common/src/sync/sync-backend-kv.ts:5-23`; `make-leader-thread-layer.ts:111-143`).
- **Initial catch-up vs live.**
  - The leader calls `syncBackend.pull(cursor, { live: livePull })` (`LeaderSyncProcessor.ts:819-850`).
  - **CF WS:** one RPC stream. The DO streams stored events in pages of 256 rows, chunked to ≤100 events / ≤900 KB per message (`pull.ts:49-63`; `sync-storage.ts:239-256`), with `pageInfo.remaining` (`pull.ts:64-76`). `live` keeps the stream open (`Stream.concat(Stream.never)`, `packages/@livestore/sync-cf/src/cf-worker/do/transport/ws-rpc-server.ts:18`). Later events arrive as RPC `Chunk` messages that the push path writes by hand, using request ids remembered in the hibernation attachment (`durable-object.ts:119-141`; `push.ts:152-162`).
  - **HTTP:** a 5 s polling loop (`http-rpc-client.ts:74`, `138-167`).
  - **Electric:** long-poll (`index.ts:262-266`).
  - **S2:** an SSE tail (`sync-provider.ts:130-248`).
  - **Initial blocking sync** is optional: `initialSyncOptions: { _tag: 'Blocking', timeout }` holds boot until `NoMore` or the timeout (`make-leader-thread-layer.ts:304-349`, `374-384`).
- **Gaps and resumption.**
  - A reconnect re-pulls from the persisted `upstreamHead` (`LeaderSyncProcessor.ts:819-820`). The server returns `seqNum > cursor`, so there are no gaps unless the server's own log has holes.
  - If the cursor's `backendId` ≠ the server's, the server fails with `BackendIdMismatchError` (`pull.ts:45-47`).
- **Compaction and GC.** **None for events.** The server keeps every event forever (`sync-storage.ts`; there is no delete apart from `resetStore` → `ctx.storage.deleteAll()` at `199-202`). The client eventlog is never trimmed. Only `__livestore_session_changeset` rows below the backend head are deleted (`LeaderSyncProcessor.ts:928-932`). The leader's in-memory pull-payload cache also grows without bound ("NOTE this could grow unbounded", `LeaderSyncProcessor.ts:952-953`).
- **Partial sync.** n/a. There is no partial-sync protocol; every client receives the whole store (§5).
- **Session ↔ leader protocol.** The leader sends `SyncState.PayloadUpstream` (`upstream-advance { newEvents }` | `upstream-rebase { rollbackEvents, newEvents }`) to each session's pull queue. New sessions are seeded from a cache filtered by cursor (`syncstate.ts:61-78`; `LeaderSyncProcessor.ts:948-1054`).

## 10. Storage

- **Client, per leader, two SQLite DBs.**
  - **Eventlog DB** (`eventlog.db` / `eventlog@6.db`). Table `eventlog`, with primary key `(seqNumGlobal, seqNumClient, seqNumRebaseGeneration)`, parent columns, name, argsJson, clientId, sessionId, `schemaHash` and `syncMetadataJson`. Table `__livestore_sync_status(head, backendId)` (`eventlog-tables.ts:21-60`).
  - **State DB** (`state${tableHash}.db`). The user tables, plus `__livestore_schema`, `__livestore_schema_event_defs`, and `__livestore_session_changeset(seqNumGlobal, seqNumClient, seqNumRebaseGeneration, changeset BLOB, debug)` for rollback (`packages/@livestore/common/src/schema/state/sqlite/system-tables/state-tables.ts:12-67`).
  - The leader writes both DBs inside paired `BEGIN/COMMIT` (`LeaderSyncProcessor.ts:627-651`). These are two separate transactions, not one atomic unit. **UNVERIFIED:** whether a crash between the two COMMITs can split them.
  - Old state files are cleaned up after schema changes (`make-leader-worker.ts:168-176`).
- **Web.** OPFS through a wa-sqlite `AccessHandlePoolVFS` ("Based on https://github.com/rhashimoto/wa-sqlite/…AccessHandlePoolVFS.js", `packages/@livestore/sqlite-wasm/src/browser/opfs/AccessHandlePoolVFS.ts:1`, `62`). Directory `livestore-${storeId}@6` (`persisted-sqlite.ts:102-117`). If OPFS is unavailable (e.g. private mode) it falls back to in-memory and emits a `BootStatus` warning (`make-leader-worker.ts:124-166`; `packages/@livestore/common/src/adapter-types.ts:63-91`). The session holds an in-memory copy loaded from a snapshot, read straight from OPFS on the fast path (`persisted-adapter.ts:229-246`, `426-443`).
- **Other clients.**
  - Node: files through `NodeFS` VFS (`packages/@livestore/sqlite-wasm/src/node/NodeFS.ts`).
  - Expo: `expo-sqlite` files (`adapter-expo/src/index.ts:362-365`).
  - Cloudflare client: the state DB goes through a DO-storage VFS; the eventlog is written straight to DO SQLite, where "SQL-level transaction control … is silently dropped" (`packages/@livestore/adapter-cloudflare/src/make-adapter.ts:58-83`).
- **Server (sync-cf).**
  - `eventlog_7_${storeId}` (`seqNum PK, parentSeqNum, name, args JSON, createdAt, clientId, sessionId`) and `context_7(storeId PK, currentHead, backendId)` (`packages/@livestore/sync-cf/src/cf-worker/do/sqlite.ts:11-38`).
  - Engine is DO SQLite (default) or D1 (`storage: { _tag: 'd1', binding }`) (`shared.ts:65-77`; `layer.ts:42-55`). With D1, the context table still lives in DO SQLite (`layer.ts:72-75`).
- **What is persisted.** **The log is the source of truth on both sides.** The client also persists materialized state, which can be rebuilt from the log (`recreate-db.ts:65-84`). The server persists only the log.

## 11. Offline and durability

- **Offline writes and reads.** Fully local. Commits materialize immediately. The leader's backend push fiber waits on `isConnected` (`LeaderSyncProcessor.ts:869`, `873`). The pull stream waits on `isConnected` between chunks (`LeaderSyncProcessor.ts:831`). Reads always work (§5).
- **Restart recovery.**
  - On boot, `getInitialSyncState` sets `upstreamHead` from `__livestore_sync_status.head` and `pending` = eventlog rows after it (`make-leader-thread-layer.ts:261-302`; `eventlog.ts:47-102`).
  - Pending global events are re-queued for push (`LeaderSyncProcessor.ts:293-305`).
  - If the backend head is greater than the local head at boot, that is `shouldNeverHappen` (`make-leader-thread-layer.ts:276-280`).
  - Unsaved changes: by default (`confirmUnsavedChanges = true`, `create-store.ts:282`), a `beforeunload` prompt fires if the session has events pending to the leader (`ClientSessionSyncProcessor.ts:105-121`).
- **Multi-tab (web).**
  - **Leader election** is the Web Lock `livestore-tab-lock-${storeId}`. It is resolved in a blocking way "so there's always a leader. Otherwise events could end up being dropped" (`persisted-adapter.ts:287-292`).
  - **Takeover.** When the leader tab closes, a waiting tab acquires the lock (`persisted-adapter.ts:359-375`), spawns a new dedicated worker, broadcasts `DedicatedWorkerDisconnectBroadcast` (`330`) and hands the new port to the SharedWorker (`332-347`). The SharedWorker tears down the old proxy and points all tabs at the new leader (`make-shared-worker.ts:110-125`, `151-212`). Requests in flight wait for the new worker (`make-shared-worker.ts:60-62`).
  - **Shared-worker lifetime.** The SharedWorker holds `livestore-shared-worker-termination-lock-${storeId}` for its lifetime (`make-shared-worker.ts:30-39`).
  - **Cross-tab ordering.** Same-client tabs are serialized through the leader's `pushHeadRef` and `LeaderAheadError` + rebase (§7.6). `clientOnly` events and client documents are synced across tabs but never to the backend (`LeaderSyncProcessor.ts:599-605`; `define.ts:185-217`).
  - **UNVERIFIED:** how the single-tab adapter handles two tabs without a SharedWorker. I did not read `single-tab-adapter.ts` beyond its entry point (`packages/@livestore/adapter-web/src/single-tab/single-tab-adapter.ts:145-148`).

## 12. Transports

| Transport | Client | Reconnect / backoff | Liveness |
|---|---|---|---|
| CF WebSocket | `makeWsSync({ url, webSocketFactory?, ping? })` (`packages/@livestore/sync-cf/src/client/transport/ws-rpc-client.ts:28-69`) | `retryTransientErrors: Schedule.exponential('1 seconds').pipe(Schedule.union(Schedule.fixed('30 seconds')), Schedule.jittered)` (`97-103`). A socket error maps to `IsOfflineError` (`149-151`). | Ping every 10 s with a 10 s timeout, which flips `isConnected` (`95`, `117-128`). Server-side ping/pong is a DO WS auto-response, so it doesn't wake a hibernated DO (`durable-object.ts:182-187`). |
| CF HTTP | `makeHttpSync({ url, headers?, livePull.pollInterval?, ping? })` (`http-rpc-client.ts:28-67`) | each call is independent; push is serialized by a semaphore (`178`, `206`) | Ping every 10 s (`114-117`). Live pull polls every 5 s (`74`). Needs the `enable_request_signal` compat flag (`65`). |
| CF DO-RPC | `makeDoRpcSync({ syncBackendStub, durableObjectContext })` (`do-rpc-client.ts:31-48`) | `isConnected` is always `true` (`52`) | Live updates are server-to-client RPC callbacks (`emitStreamResponse`, `push.ts:170-183`) delivered to a module-global mailbox map (`do-rpc-client.ts:29`, `176-190`). The server stores **one** subscription per `storeId` (`rpcSubscriptions.set(req.storeId, …)`, `do-rpc-server.ts:43-51`), so a second DO client for the same store replaces the first. |
| Electric | `makeSyncBackend({ endpoint, ping? })` (`packages/@livestore/sync-electric/src/index.ts:110-143`, `194`) | HTTP long-poll. 409 "shape not found" is `notYetImplemented` (`239-250`). | HEAD ping every 10 s (`307-323`) |
| S2 | `makeSyncBackend({ endpoint, ping?, retry? })` (`packages/@livestore/sync-s2/src/sync-provider.ts:57-79`, `95`) | SSE that reconnects from the last item (`224-247`); 2× / 100 ms retry on pull and push (`81`, `195`, `302`) | HEAD ping every 10 s (`112-124`) |

- **Leader-level resilience.**
  - **Pull:** `Effect.retry({ until: e => e._tag !== 'IsOfflineError' })` with **no schedule**, so it retries immediately (`LeaderSyncProcessor.ts:385-390`). The delay comes from the transport's own reconnect schedule.
  - **Push:** 1 s → 30 s capped exponential (`916-921`).
- **Frame limits.** `MAX_TRANSPORT_PAYLOAD_BYTES = 900_000` ("frames just below 1MB can fail on hibernated DO WebSockets", `constants.ts:8-9`) and 100 events per message (`constants.ts:17-18`), enforced by `splitChunkBySize`. One event larger than the limit raises `OversizeChunkItemError` (`packages/@livestore/common/src/sync/transport-chunking.ts:30-90`).
- **P2P (BLE, WebRTC, LAN).** n/a for data sync. No sync provider is peer-to-peer. `webmesh` is a message-routing mesh between devtools, workers and tabs (§14), not a data plane.

## 13. Presence, ephemeral state and blobs/files

- **Presence.** n/a. There is no presence or awareness channel. A grep finds no presence or awareness API in `packages/@livestore/*/src`.
- **Ephemeral or local-only state.**
  - `Events.clientOnly` events and `State.SQLite.clientDocument` tables are **persisted** locally (in the eventlog and state DB) and synced across sessions of the same client, never to the backend (`define.ts:185-217`; `client-document-def.ts:15-22`, `101-103`; backend filter at `LeaderSyncProcessor.ts:599-605`).
  - `signal()` is purely in-memory per store (`signal.ts:51-63`).
- **Blobs/files.** n/a. A `blob` SQLite column type exists (`field-defs.ts:129`), but there is no file or attachment transport, no content-addressed store and no upload path. Large values are capped by the 900 KB frame limit (§12).

## 14. Errors, observability and devtools

- **Error types** (Effect `Schema.TaggedError`):
  - `UnknownError { cause, note?, payload? }`, the catch-all (`packages/@livestore/common/src/errors.ts:5-27`).
  - `MaterializeError` wrapping `MaterializerHashMismatchError | SqliteError | UnknownEventError` (`errors.ts:29-77`).
  - `IntentionalShutdownCause { reason: 'devtools-reset' | 'devtools-import' | 'adapter-reset' | 'manual' | 'backend-id-mismatch' }` (`errors.ts:39-43`).
  - `StoreInterrupted` (`errors.ts:45-49`).
  - Sync: `IsOfflineError`, `BackendIdMismatchError`, `ServerAheadError` (`packages/@livestore/common/src/sync/errors.ts:5-26`).
  - Leader push: `LeaderAheadError`, `NonMonotonicBatchError`, `StaleRebaseGenerationError` with the `isRejectedPushError` guard (`RejectedPushError.ts:14-106`).
  - Chunking: `OversizeChunkItemError` (`transport-chunking.ts:30-33`).
  - Providers: `InvalidOperationError` (Electric, `index.ts:20-23`), `S2LimitExceededError` (`packages/@livestore/sync-s2/src/limits.ts:24`).
- **Failure policy.**
  - `onSyncError: 'ignore' | 'shutdown'`, default `'ignore'` (`sync.ts:16-22`). Under `'ignore'`, a failed background fiber logs only in `LS_DEV` and then exits (`LeaderSyncProcessor.ts:316-325`).
  - Session failures call `clientSession.shutdown` (`ClientSessionSyncProcessor.ts:137`, `254`). Commit failures shut the store down (`store.ts:858`).
  - After shutdown, every Store method throws `UnknownError('Store has been shut down…')` (`store.ts:438-445`).
- **OTEL.**
  - `provideOtel({ otelTracer?, parentSpanContext? })` (`packages/@livestore/common/src/otel.ts:16-31`).
  - The Store opens `LiveStore:commits` / `LiveStore:queries` root spans (`store.ts:329-333`). Each commit gets a `LiveStore:commit` span with links (`store.ts:841-856`). Each query gets a `db:` span (`db-query.ts:341-433`). Leader spans and span events: `push:reject`, `pull:rebase[gen]`, `backend-push-error`, etc. (`LeaderSyncProcessor.ts:539-542`, `744-749`, `899-904`).
  - The sync DO can export OTLP (`otel: { baseUrl, serviceName }`) (`durable-object.ts:93-101`; `shared.ts:109-112`).
  - `TRACE_VERBOSE` adds full payloads (`LeaderSyncProcessor.ts:231`).
- **Devtools.**
  - Protocol messages are `LSD.Leader.*` and `LSD.ClientSession.*`, e.g. `ResetAllDataReq`, `SnapshotReq`, `EventlogReq`, `CommitEventReq`, `SyncHistorySubscribe`, `SyncHeadSubscribe`, `NetworkStatusSubscribe`, `VersionMismatch` (`packages/@livestore/common/src/devtools/devtools-messages-leader.ts:8-131`). Protocol version is 1 (`version.ts:10-20`).
  - Transport is `@livestore/webmesh`: named mesh nodes (`client-session-…`, `client-leader-…`, `devtools-instance-…`) with direct or proxied channels (`packages/@livestore/common/src/devtools/mod.ts:25-59`; `packages/@livestore/webmesh/src/node.ts:27-135`; WebSocket edge `packages/@livestore/webmesh/src/websocket-edge.ts:21-74`).
  - Web wiring goes through the SharedWorker (`make-shared-worker.ts:201-209`; `packages/@livestore/devtools-web-common/src/web-channel/index.ts:17-68`). Node has a devtools server and Vite middleware (`packages/@livestore/adapter-node/src/devtools/mod.ts:1-3`). Expo has Metro middleware (`packages/@livestore/devtools-expo/src/metro-config.cts:95-100`).
  - Devtools can **latch** pull/push to simulate offline (`syncBackendLatch`, `make-leader-thread-layer.ts:187-194`; `LeaderSyncProcessor.ts:702-704`, `875-877`; session latches at `ClientSessionSyncProcessor.ts:150-152`).
  - `store._dev` debug helpers (`store.ts:1103`). `globalThis.__debugLiveStore[storeId]` (`create-store.ts:428-430`).

## 15. Testing

- **`makeMockSyncBackend(options?)`** (`packages/@livestore/common/src/sync/mock-sync-backend.ts:10-220`, exported from `@livestore/common/sync`). It is an in-memory log with the real ordering check (`validatePushPayload`), `advance(...events)` to simulate other writers, `failNextPushes(n, errFn?)` / `failNextPulls(n, errFn?)`, `connect` / `disconnect`, and a `pushedEvents` stream. Its offline state only flips `isConnected` (`133-136`).
- **`makeInMemoryAdapter({ importSnapshot?, sync?, clientId?, sessionId? })`**: a full engine in one thread (`packages/@livestore/adapter-web/src/in-memory/in-memory-adapter.ts:36-109`). Node `makeAdapter({ storage: { type: 'in-memory' } })` is the equivalent (`adapter-node/src/client-session/adapter.ts:49-134`).
- **`EventFactory`**: builds encoded events with controllable seqNums and client identities (`packages/@livestore/common/src/testing/event-factory.ts:40-77`, exported as `@livestore/common/testing`). There are history-DAG fixtures at `@livestore/common/sync/next/test`.
- **`@livestore/livestore/internal/testing-utils`**: a TodoMVC fixture schema, OTEL helpers and the reactive graph (`packages/@livestore/livestore/src/utils/tests/mod.ts:1-3`). `@livestore/framework-toolkit/testing` provides `createTodoMvcStore` (`packages/@livestore/framework-toolkit/src/testing.ts:116-125`).
- **Fault injection.** `params.simulation.clientSessionSyncProcessor` inserts sleeps at five rebase steps (`ClientSessionSyncProcessor.ts:401-414`). The leader layer accepts `testing.syncProcessor.delays.localPushProcessing` (`make-leader-thread-layer.ts:64-70`).
- **Suites.**
  - `tests/sync-provider` runs one conformance suite against mock, CF WS, CF HTTP, CF DO-RPC, Electric and S2 (`tests/sync-provider/src/providers/registry.ts`).
  - `tests/package-common` covers the leader and session processors and unknown events (e.g. `tests/package-common/src/leader-thread/LeaderSyncProcessor.test.ts:520-790`).
- **Time control.** None exported. The tests use real `Effect.sleep` ("TODO replace this sleep…", `LeaderSyncProcessor.test.ts:541-543`).

## 16. Public API catalog

Signatures are abbreviated where generics are long. "barrel" means a re-export.

| package · subpath | export | signature (as declared) | purpose |
|---|---|---|---|
| `@livestore/livestore` | `createStore` | `<TSchema, TContext, TSyncPayloadSchema>(opts: CreateStoreOptions) => Effect<Store<TSchema,TContext>, UnknownError, Scope \| OtelTracer>` (`store/create-store.ts:266-290`) | Boot a store (Effect) |
| `@livestore/livestore` | `createStorePromise` | `async (opts: CreateStoreOptionsPromise) => Promise<Store>` (`create-store.ts:235-243`) | Boot a store (Promise, `signal?`) |
| `@livestore/livestore` | `CreateStoreOptions` | `{ schema; adapter; storeId; context?; boot?; onBootStatus?; batchUpdates?; disableDevtools?; shutdownDeferred?; confirmUnsavedChanges?; syncPayloadSchema?; syncPayload?; params?; debug? }` (`create-store.ts:136-223`) | Store options |
| `@livestore/livestore` | `Store` | class: `commit`, `query`, `subscribe`, `subscribeStream`, `setSignal`, `events`, `eventsStream`, `syncStatus`, `syncStatusStream`, `subscribeSyncStatus`, `manualRefresh`, `shutdown`, `shutdownPromise`, `storeId`, `schema`, `clientId`, `sessionId`, `networkStatus`, `storageMode` (`store/store.ts:131-1175`) | Runtime store |
| `@livestore/livestore` | `Store#commit` | `(...events) => void \| (txnFn) => void \| (options, ...events) => void` (`store.ts:769-786`) | Optimistic write |
| `@livestore/livestore` | `queryDb` | `(QueryInputRaw \| QueryBuilder \| (get)=>…, { map?, label?, deps? }?) => LiveQueryDef<TResult>` (`live-queries/db-query.ts:75-103`) | Live SQL query |
| `@livestore/livestore` | `computed` | `(fn: (get) => T, { label?, deps? }?) => LiveQueryDef<T>` (`live-queries/computed.ts:61-67`) | Derived query |
| `@livestore/livestore` | `signal` | `(defaultValue: T, { label? }?) => SignalDef<T>` (`live-queries/signal.ts:51-56`) | In-memory reactive value |
| `@livestore/livestore` | `StoreRegistry`, `storeOptions`, `RegistryStoreOptions` | `class StoreRegistry { getOrLoad; getOrLoadPromise; retain … }`; `storeOptions(opts)` (`store/StoreRegistry.ts:47`, `145`, `412`) | Ref-counted store cache (used by React) |
| `@livestore/livestore` | `SqliteDbWrapper`, `emptyDebugInfo` | class (`SqliteDbWrapper.ts`) | Session DB wrapper |
| `@livestore/livestore` | `isLiveQueryDef`, `isLiveQueryInstance`, `isQueryable`, `makeShutdownDeferred`, `StoreInternalsSymbol`, types `LiveStoreContext*`, `OtelOptions`, `Queryable`, `QueryDebugInfo`, `RefreshReason`, `ShutdownDeferred`, `StoreInternals`, `SubscribeOptions`, `SyncStatus`, `Unsubscribe` | (`store/store-types.ts`) | Guards and types |
| `@livestore/livestore` | `exposeDebugUtils`, stack-info helpers | (`utils/dev.ts`, `utils/stack-info.ts`) | Debugging |
| `@livestore/livestore` | barrel of `@livestore/common/schema` | `Events.{synced,clientOnly,defineEvent}`, `State.SQLite.{table,clientDocument,materializers,makeState,text,integer,real,blob,boolean,json,datetime,…}`, `makeSchema`, `EventSequenceNumber`, `LiveStoreEvent`, `SystemTables`, `SqliteDsl`, `SqliteAst`, `resolveEventDef` (`packages/@livestore/common/src/schema/mod.ts:1-11`) | Schema DSL |
| `@livestore/livestore` | re-exports from common | `IntentionalShutdownCause`, `StoreInterrupted`, `SessionIdSymbol`, `sql`, `prepareBindValues`, `provideOtel`, `liveStoreVersion`, types `Adapter`, `ClientSession`, `BootStatus`, `SyncState`, `QueryBuilder`, `SqliteDb` … (`livestore/src/mod.ts:1-20`); `Schema` (effect), `nanoid`, `deepEqual` (`mod.ts:22-25`) | Convenience |
| `@livestore/livestore/effect` | `makeStoreContext`, `Store` (tag API), `StoreContext`, `StoreTagClass`, `StoreLayerProps`, `LiveStoreContextLayer`, `LiveStoreContextDeferred`, `DeferredStoreContext`, `LiveStoreContextRunning` | `makeStoreContext<TSchema>()(id)` … (`effect/LiveStore.ts:12-365`; `effect/mod.ts:1-19`) | Effect-layer integration |
| `@livestore/livestore/internal` | `LiveQueries`, `ReactiveGraph` | namespaces (`internal/mod.ts:1-2`) | Internals for frameworks |
| `@livestore/livestore/internal/testing-utils` | `RG`, fixture tables/events, otel helpers | (`utils/tests/mod.ts:1-3`) | Test fixtures |
| `@livestore/common` | barrel `index.ts` | adapter types (`Adapter`, `AdapterArgs`, `ClientSession`, `BootStatus`, `MigrationOptions`, `SessionIdSymbol`, `LockStatus`, `StorageMode`), errors, `makeClientSession`, materializer helpers, `provideOtel`, `rematerializeFromEventlog`, query builder, system tables, `migrateDb`/`migrateTable`, `SqliteDbHelper`, `RejectedPushError` family, sync barrel, `SyncState`, `liveStoreVersion`, `liveStoreStorageFormatVersion`, `Devtools`, `LogConfig` (`packages/@livestore/common/src/index.ts:1-19`) | Core contracts |
| `@livestore/common` (`./sync`) | `SyncBackend` namespace | `SyncBackend<TMeta> = { connect; pull(cursor, {live?}) => Stream<PullResItem>; push(batch) => Effect<void, IsOfflineError\|BackendIdMismatchError\|UnknownError\|ServerAheadError>; ping; isConnected; metadata; supports }` (`sync/sync-backend.ts:45-93`); `SyncBackendConstructor = (args: { storeId, clientId, payload }) => Effect<SyncBackend, UnknownError, Scope\|HttpClient\|KeyValueStore>` (`30-36`) | **Provider interface** |
| `@livestore/common` (`./sync`) | `SyncOptions` | `{ backend?; initialSyncOptions?; onSyncError?: 'shutdown'\|'ignore'; onBackendIdMismatch?: 'reset'\|'shutdown'\|'ignore'; livePull?: boolean }` (`sync/sync.ts:9-48`) | Leader sync config |
| `@livestore/common` (`./sync`) | `IsOfflineError`, `BackendIdMismatchError`, `ServerAheadError`, `BackendId` | tagged errors (`sync/errors.ts:5-26`) | Sync errors |
| `@livestore/common` (`./sync`) | `makeMockSyncBackend`, `MockSyncBackend` | `(opts?) => Effect<MockSyncBackend, UnknownError, Scope>` (`sync/mock-sync-backend.ts:38-40`) | Test backend |
| `@livestore/common` (`./sync`) | `makeClientSessionSyncProcessor`, `ClientSessionSyncProcessor`, `ClientSessionSyncProcessorSimulationParams` | (`sync/ClientSessionSyncProcessor.ts:42`, `377`, `405`) | Session sync |
| `@livestore/common` (`./sync`) | `validatePushPayload`, `splitChunkBySize`, `OversizeChunkItemError`, `NetworkStatus` | (`sync/validate-push-payload.ts:7`; `sync/transport-chunking.ts:30-37`; `sync/sync-backend.ts:98`) | Provider helpers |
| `@livestore/common` | `SyncState` namespace | `merge`, `SyncState`, `PayloadUpstreamAdvance`, `PayloadUpstreamRebase`, `PayloadLocalPush`, `MergeResult*`, `findDivergencePoint` (`sync/syncstate.ts`) | Merge and rebase core |
| `@livestore/common/leader-thread` | `makeLeaderThreadLayer`, `LeaderThreadCtx`, `makeMaterializeEvent`, `rollback`, `recreateDb`, `Eventlog`, `ShutdownChannel`, `InitialSyncOptions`, stream-events, connection helpers, devtools boot | (`leader-thread/mod.ts:1-9`) | Build custom adapters |
| `@livestore/common/schema` | see `@livestore/livestore` barrel | (`schema/mod.ts`) | Schema DSL |
| `@livestore/common/sql-queries` | SQL builders (`insertRow`, `updateRows`, …) | (`sql-queries/index.ts`) | Internal SQL |
| `@livestore/common/sync/next` (+`/test`) | `compactEvents`, history DAG, facts, `rebaseEvents` | (`sync/next/mod.ts:1-5`) | Experimental, not used at runtime |
| `@livestore/common/testing` | `EventFactory` | `makeFactory(config)`, `clientIdentity(label, session?)` (`testing/event-factory.ts:45`, `77`) | Test events |
| `@livestore/adapter-web` | `makePersistedAdapter` | `(options: WebAdapterOptions) => Adapter`, where options are `{ storage: { type: 'opfs', directory? }; worker; sharedWorker; resetPersistence?; clientId?; sessionId?; experimental? }` (`web-worker/client-session/persisted-adapter.ts:63-130`, `157-158`) | OPFS multi-tab adapter |
| `@livestore/adapter-web` | `makeSingleTabAdapter`, `SingleTabAdapterOptions` | `(options) => Adapter` (`single-tab/single-tab-adapter.ts:145-146`) | No-SharedWorker fallback |
| `@livestore/adapter-web` | `makeInMemoryAdapter` | `(options?: InMemoryAdapterOptions) => Adapter` (`in-memory/in-memory-adapter.ts:106-107`) | In-memory adapter |
| `@livestore/adapter-web` | `canUseSharedWorker`, `WorkerSchema` | `() => boolean` (`persisted-adapter.ts:54`); schema namespace (`index.ts:17`) | Helpers |
| `@livestore/adapter-web/worker` | `makeWorker`, `makeWorkerEffect`, `WorkerOptions` | `(options: { schema; sync?; syncPayloadSchema?; otelOptions? } & LogConfig) => void` (`web-worker/leader-worker/make-leader-worker.ts:38-59`) | Leader worker entry |
| `@livestore/adapter-web/shared-worker` | (module side effect) `makeWorker` | `(options?) => void`, auto-invoked (`make-shared-worker.ts:240-264`) | SharedWorker entry |
| `@livestore/adapter-web/worker-vite-dev-polyfill` | side-effect module | (`web-worker/vite-dev-polyfill.ts`) | Vite dev shim |
| `@livestore/adapter-node` | `makeAdapter`, `makeWorkerAdapter` | `(opts: NodeAdapterOptions & { sync?: SyncOptions }) => Adapter`; `(opts & { workerUrl: URL; workerExtraArgs? }) => Adapter` (`client-session/adapter.ts:49-90`, `129-134`, `168-172`) | Node adapter |
| `@livestore/adapter-node/worker` | `makeWorker`, `makeWorkerEffect`, `getWorkerArgs`, `WorkerOptions` | (`make-leader-worker.ts:26-44`) | Node leader worker |
| `@livestore/adapter-node/devtools` | `startDevtoolsServer`, `makeViteMiddleware`, `DevtoolsViteNotInstalledError`, `ViteDevtoolsOptions` | (`devtools/mod.ts:1-3`) | Devtools hosting |
| `@livestore/adapter-cloudflare` | `createStoreDo`, `createStoreDoPromise`, `CreateStoreDoOptions`, `Env`, `makeAdapter`, `ClientDoWithRpcCallback` | `createStoreDo({ schema, storeId, clientId, sessionId, durableObject: { ctx, env, bindingName }, syncBackendStub, livePull? = false, resetPersistence?, initialSyncOptions? = Blocking 500ms })` (`create-store-do.ts:14-132`); `makeAdapter({ storage, clientId, syncOptions, sessionId, resetPersistence? })` (`make-adapter.ts:24-37`) | LiveStore client inside a DO |
| `@livestore/adapter-cloudflare/polyfill` | side-effect | (`polyfill.ts`) | Runtime shims |
| `@livestore/adapter-expo` | `makePersistedAdapter`, `MakeDbOptions` | `(options?: { sync?; storage?: { directory?; subDirectory? }; clientId?; sessionId? = 'static'; resetPersistence? }) => Adapter` (`index.ts:46-73`, `118-120`) | Expo/RN adapter (New Architecture only, `index.ts:122-127`) |
| `@livestore/sync-cf/cf-worker` | `makeDurableObject` | `(options?: MakeDurableObjectClassOptions) => new (ctx, env) => DoObject<SyncBackendRpcInterface>` (`cf-worker/do/durable-object.ts:48-50`, `88`) | **Sync server DO** |
| `@livestore/sync-cf/cf-worker` | `MakeDurableObjectClassOptions` | `{ onPush?; onPushRes?; onPull?; onPullRes?; forwardHeaders?; storage?: {_tag:'do-sqlite'}\|{_tag:'d1',binding}; enabledTransports?; http?: { responseHeaders? }; otel? }` (`cf-worker/shared.ts:28-113`) | Server hooks and config |
| `@livestore/sync-cf/cf-worker` | `makeWorker` | `(options: { syncBackendBinding; syncPayloadSchema?; validatePayload?: (payload, { storeId, headers }) => void \| Promise<void>; enableCORS? }) => CFWorker` (`cf-worker/worker.ts:34-80`) | Worker fetch handler |
| `@livestore/sync-cf/cf-worker` | `handleSyncRequest` | `({ request, searchParams, env?, ctx, syncBackendBinding, headers?, validatePayload?, syncPayloadSchema? }) => Promise<Response>` (`worker.ts:171-195`) | Embed in a custom fetch |
| `@livestore/sync-cf/cf-worker` | `matchSyncRequest` | `(request) => SearchParams \| undefined` (`shared.ts:144`) | Route detection |
| `@livestore/sync-cf/cf-worker` | `PERSISTENCE_FORMAT_VERSION`, `encodeOutgoingMessage`, `encodeIncomingMessage`, `extractForwardedHeaders`, `headersRecordToMap`, `WebSocketAttachmentSchema`, types `Env`, `CallbackContext`, `ForwardedHeaders`, `ForwardHeadersOption`, `StoreId`, `RpcSubscription`, `SyncBackendRpcInterface`, `ValidatePayloadContext`, `MakeWorkerOptions`, `CFWorker`, `DoState`, `DoObject`, `MakeDurableObjectClass`, `CfTypes`, `CfDeclare` | (`shared.ts`, `worker.ts`, `durable-object.ts`, `cf-worker/mod.ts:1-5`) | Server helpers and types |
| `@livestore/sync-cf/client` | `makeWsSync`, `WsSyncOptions` | `(options: { url; webSocketFactory?; ping? }) => SyncBackendConstructor<SyncMetadata>` (`client/transport/ws-rpc-client.ts:28-70`) | WS provider |
| `@livestore/sync-cf/client` | `makeHttpSync`, `HttpSyncOptions` | `(options: { url; headers?; livePull?; ping? }) => SyncBackendConstructor` (`http-rpc-client.ts:28-68`) | HTTP provider |
| `@livestore/sync-cf/client` | `makeDoRpcSync`, `DoRpcSyncOptions`, `handleSyncUpdateRpc`, `SyncBackendRpcStub` | `({ syncBackendStub, durableObjectContext }) => SyncBackendConstructor`; `(payload: unknown) => Promise<void>` (`do-rpc-client.ts:25-49`, `176`) | DO-to-DO provider |
| `@livestore/sync-cf/common` | `SyncMessage`, `SyncHttpRpc`, `SearchParamsSchema`, `SearchParams`, `MAX_*` constants, `splitChunkBySize`, `OversizeChunkItemError`, `CfTypes` | (`common/mod.ts:1-17`; `constants.ts:9-18`) | Wire schemas |
| `@livestore/common-cf` (`.`, `./declare`) | `setupDurableObjectWebSocketRpc`, `layerRpcServerWebsocket`, `WsContext`, `layerProtocolDurableObject`, `toDurableObjectHandler`, `emitStreamResponse`, `ClientDoWithRpcCallback`, `HelperTypes`, `CfTypes`, `CfDeclare` | (`common-cf/src/mod.ts:1-4`; `ws-rpc/ws-rpc-server.ts:42-255`; `do-rpc/mod.ts:2-3`) | CF RPC plumbing |
| `@livestore/sync-electric` | `makeSyncBackend`, `SyncBackendOptions`, `syncBackendOptions`, `SyncMetadata`, `InvalidOperationError`, `ApiSchema`, `makeElectricUrl`, `toTableName`, `PERSISTENCE_FORMAT_VERSION` | `({ endpoint: string \| { push; pull; ping }; ping? }) => SyncBackendConstructor<SyncMetadata>` (`index.ts:20-26`, `108-151`, `194-196`; `make-electric-url.ts:10`, `89`, `130`) | Electric provider and proxy helpers |
| `@livestore/sync-s2` | `makeSyncBackend`, `SyncS2Options`, `ApiSchema`, `HttpClientGenerated`, limits (`MAX_RECORD_METERED_BYTES`, `MAX_BATCH_METERED_BYTES`, `MAX_RECORDS_PER_BATCH`, `S2LimitExceededError`, `chunkEventsForS2`, …), `makeS2StreamName`, `decodePullArgsFromSearchParams`, `S2SeqNum`, `SyncMetadata`, `s2SeqNum` | `({ endpoint; ping?; retry? }) => SyncBackendConstructor<SyncMetadata>` (`sync-provider.ts:57-97`; `mod.ts:1-8`) | S2 provider |
| `@livestore/sync-s2/s2-proxy-helpers` | `ensureBasin`, `ensureStream`, `buildPullRequest`, `buildPushRequests`, `getAuthHeaders`, `getSSEHeaders`, `getPushHeaders`, `emptyBatchResponse`, `sseKeepAliveResponse`, `successResponse`, `errorResponse`, `isLiteMode`, `getBasinUrl`, … | (`s2-proxy-helpers.ts:29-206`) | Build the S2 proxy |
| `@livestore/react` | `useStore` | `(options: RegistryStoreOptions) => Store & ReactApi` (suspends) (`useStore.ts:57-90`) | Get or load a store |
| `@livestore/react` | `useQuery`, `useQueryRef` | `(queryable, { store? }?) => Result`; `=> { valueRef, queryRcRef }` (`useQuery.ts:30-70`) | Live query hook |
| `@livestore/react` | `useClientDocument`, `UseClientDocumentResult` | `=> [row, setRow, id, query$]` (`useClientDocument.ts:24-29`, `62`) | useState-like client doc |
| `@livestore/react` | `useSyncStatus` | `({ store }) => SyncStatus` (`useSyncStatus.ts:22`) | Session to leader sync status |
| `@livestore/react` | `withReactApi`, `ReactApi`, `StoreRegistryProvider`, `StoreRegistryContext`, `useStoreRegistry`, `StoreRegistry`, `storeOptions`, `LiveList` (also `/experimental`), `captureStackInfo`, framework-toolkit types | (`react/src/mod.ts:1-9`) | React glue |
| `@livestore/devtools-web-common` (`/web-channel`, `/worker`) | `makeNodeName`, `connectViaWorker`, `makeSessionInfoBroadcastChannel`, `makeStaticClientSessionChannel`, `CacheService`, `CreateConnection`, schemas | (`web-channel/index.ts:11-68`; `worker/mod.ts:8-24`) | Browser devtools wiring |
| `@livestore/devtools-expo` | `addLiveStoreDevtoolsMiddleware` (CJS), `Options` | (`src/metro-config.cts:95-100`) | Metro devtools |
| `@livestore/webmesh` | `makeMeshNode`, `MeshNode`, `makeWebSocketEdge`, `connectViaWebSocket`, `WSEdge*`, `WebmeshSchema`, `EdgeAlreadyExistsError` | (`webmesh/src/mod.ts:1-4`; `node.ts:27`, `136`) | Devtools mesh |
| `@livestore/utils` (`.`, `/effect`, `/nanoid`, `/browser`, `/node`, `/bun`, `/cuid`) | Effect re-exports and extensions (`BucketQueue`, `Opfs`, `WebLock`, `RpcClient` socket protocol…), `nanoid`, `shouldNeverHappen`, `LS_DEV`… | (`packages/@livestore/utils/package.json` exports) | Shared runtime utilities |

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

LiveStore is a client-authoritative event-sourcing engine. Its "server" only enforces total order and is unaware of the application. Its strongest ideas are in the client-side rebase machinery. Its weakest area, for syncmesh, is exactly what syncmesh needs most: a server that can say **no** (an oRPC procedure throws before the mesh tx), and a client that hears that no and rolls back.

**Steal**
- **Parent-pointer fast-forward check as the ordering primitive** (§7.2, §9). The server's check is `batch[0].parentSeqNum === head`, done in a single critical section. It is O(1), needs no vector clocks, and doubles as idempotency for lost acks (§7.7). syncmesh's authority can do the same check *before* running the oRPC handler: reject stale bases cheaply, then run business logic only on fast-forward batches.
- **SQLite session-extension changesets for optimistic rollback** (§7.5, §10). Capture the changeset per event, invert and apply in reverse to undo, persist it in a side table, and trim it once the authority confirms. This is a precise, low-memory undo log that works with any materializer. It fits a SQLite-backed BLE/LAN node directly.
- **`rebaseGeneration` in the sequence number** (§7.6). It cheaply invalidates queued local pushes that were built on a superseded base (`StaleRebaseGenerationError`). Useful when a phone queues writes while a LAN peer or the server rebases it.
- **Content-equality confirmation** (`isEqualEncoded`, §7.7). This confirms your own events when they come back in the authoritative stream, even if the ack was lost. syncmesh can use an explicit mutation id for this, but the "confirm by matching the authority's echo" flow is the same.
- **`backendId` epoch** (§9, §7.6). It detects a server reset or restore and forces a defined client reaction instead of a silent fork.
- **Leader/session split with lock election** (§1, §11). One process per device owns durable storage and the network. UIs and tabs are thin sessions that rebase off the leader. This maps onto syncmesh's device-level mesh node with multiple app surfaces.
- **Unknown events kept in the log** (§2). A node on schema N relays and stores N+1 events it cannot materialize. That is essential in a mesh, where an old phone forwards new phones' events.
- **Byte-bounded chunking with an explicit oversize error** (§12). BLE MTUs make this mandatory.
- **A mock backend with `advance` / `failNextPushes`** and a provider conformance suite (§15).

**Avoid**
- **No rejection outcome** (§7.3-7.6). A business veto (`onPush` throws) becomes `UnknownError`. That error is retried forever with backoff, blocks every later event in FIFO order, never rolls back, and never reaches `store.commit` (which returns `void`). syncmesh needs:
  - a terminal `Rejected` result per mutation, distinct from transport errors;
  - automatic rollback of that mutation's optimistic effects (the changeset trick above);
  - per-mutation queue skipping instead of head-of-line blocking;
  - a promise or result at the call site.
- **Hook ordering** (§7.2). `onPush` runs before the ordering check and outside the critical section, so side effects fire for batches that are later rejected as stale. syncmesh's "throw before mesh tx" must sit inside the serialized section, after the base check.
- **Server ignorant of schema and identity** (§3, §4, §7.2). Args are `Schema.Any`, `clientId`/`sessionId` are unauthenticated, and only `batch[0]` is order-checked. One bad event poisons every client's pull fiber (§7.6). syncmesh's authority must decode against the schema and bind the author to the authenticated principal.
- **Read authorization only at subscribe** (§4). Live broadcast goes to every socket regardless of `onPull`. In a mesh, every relay must re-check read rights per event or per segment.
- **Silent failure defaults** (§7.6, §14). `onSyncError: 'ignore'` ends background fibers without telling anyone. `ServerAheadError` with `livePull: false` parks forever. `onBackendIdMismatch: 'reset'` deletes unsynced local events.
- **Table-level invalidation** (§5). Every write to a table recomputes all its queries. That is acceptable on desktop and costly on low-power devices.
- **No log compaction** (§9, §10). Logs grow without bound on both client and server. That is untenable for BLE-constrained devices.
- **Unknown events not replayed after upgrade** unless the table hash changes (§2). A forward-compatibility hole.
- **Frozen credentials** (§3). No token refresh. WS auth only at connect.

**Open questions for syncmesh**
1. **Linear upstream vs mesh** (§1, §8). LiveStore's `SyncState` assumes exactly one upstream. With P2P peers exchanging *unconfirmed* events before the authority sees them, what is "upstream head" for a peer? One option: treat peers as sessions of a virtual leader. Another: keep two layers, a provisional peer log and an authoritative log.
2. **Who assigns the global sequence** (§9)? LiveStore lets clients propose `head + 1` and lose races. Offline peers on BLE will race constantly. Should the authority assign numbers on accept, with clients holding provisional ids?
3. **Rejection plus rebase interaction** (§7.5). If the authority rejects event *k* in a peer-relayed chain, which dependent events (by other peers, built on *k*) must also be rolled back? LiveStore never faces this because it has no rejection.
4. **Materializer determinism across versions** (§2, §8). Rebase re-executes materializers on every node. Do syncmesh handlers produce deterministic state deltas, or should the authority ship the resulting changes (server re-execution) so that peers never re-run business logic?
5. **Ack-loss dedup in a mesh** (§7.7). Content-equality works with one upstream. With multiple relays, an explicit `(clientId, mutationId)` key seems mandatory. Confirm against the oRPC idempotency design.
