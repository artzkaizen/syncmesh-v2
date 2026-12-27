# TanStack DB: engine dossier

- **Engine:** TanStack DB (a reactive client store, plus adapters for other sync engines)
- **Repo:** https://github.com/TanStack/db
- **Commit:** `4c5a8de61843d6964a2580aded8a2d027b78e135`
- **Clone path (read-only):** `/Users/jeffersonchukwuka/Developer/kaitosec/.repos/tanstack-db`. Every `path:line` below is relative to this root.
- **Main package:** `@tanstack/db` **0.9.2** (`packages/db/package.json`)
- **Other package versions:**
  - `@tanstack/db-ivm` 0.1.22
  - `@tanstack/react-db` 0.4.1
  - `@tanstack/vue-db` 0.2.1
  - `@tanstack/solid-db` 0.2.45
  - `@tanstack/svelte-db` 0.4.1
  - `@tanstack/angular-db` 0.1.91
  - `@tanstack/query-db-collection` 1.2.15
  - `@tanstack/electric-db-collection` 0.4.10
  - `@tanstack/powersync-db-collection` 0.1.69
  - `@tanstack/rxdb-db-collection` 0.1.97
  - `@tanstack/trailbase-db-collection` 0.1.109
  - `@tanstack/offline-transactions` 1.0.56
  - `@tanstack/db-sqlite-persistence-core` 0.2.23, and the browser, capacitor, cloudflare-durable-objects, expo, node, react-native and tauri `*-db-sqlite-persistence` packages, all at 0.2.23
  - `@tanstack/electron-db-sqlite-persistence` 0.1.35
  - `@tanstack/react-router-with-db` 0.1.0
  - `@tanstack/db-collection-e2e`: private, no version

**Framing.** TanStack DB has **no server and no wire protocol of its own**. It keeps rows in memory in "collections" and runs live queries over them incrementally. Data reaches it in only two ways:

1. **Writes the application makes.** `collection.insert/update/delete`, `createTransaction().mutate()` and `createOptimisticAction()` apply optimistic state at once. They then call a user function (`onInsert`/`onUpdate`/`onDelete` or `mutationFn`). That function is the only thing that talks to "the backend".
2. **A sync source.** This is the `sync` function in the collection config. It calls `begin/write/commit/truncate/markReady` with authoritative rows. Adapters for Electric, TanStack Query, PowerSync, RxDB and TrailBase implement it, as do localStorage, local-only and SQLite persistence.

So "the server", "rejection" and "the protocol" below mean whatever these user functions and adapters do.

---

## 1. Topology and roles

- **A client-only library.** `@tanstack/db` exports collections, transactions, a query builder and a compiler. It has no server entry point (`packages/db/src/index.ts:1-100`). Its `package.json` has one export, `"."` (`packages/db/package.json`, `exports`).
- **The authority sits outside the library.** It is the backend behind the user's `mutationFn` or `onX` handlers, together with the adapter's sync source. A collection treats only rows written through the sync `write()` as authoritative (`syncedData`). Everything local is an overlay on top of them (`packages/db/src/collection/state.ts:84-101`, `:377-391`).
- **Shape per adapter.** These are all star topologies: client to the user's API, and client to the sync service. None is peer-to-peer.

  | Adapter | Write path | Read path |
  |---|---|---|
  | Electric | user HTTP API → Postgres | Electric `ShapeStream` (`packages/electric-db-collection/src/electric.ts:1861-1907`) |
  | Query | user API | TanStack Query refetch (`packages/query-db-collection/src/query.ts:2414-2426`) |
  | PowerSync | local SQLite inside PowerSync (`packages/powersync-db-collection/src/PowerSyncTransactor.ts:130-177`) | SQLite diff triggers (`packages/powersync-db-collection/src/powersync.ts:291-301`) |
  | RxDB | `bulkUpsert`/`incrementalPatch`/`bulkRemove` (`packages/rxdb-db-collection/src/rxdb.ts:294-339`) | RxDB `$` change stream (`:227-250`) |
  | TrailBase | `recordApi.createBulk/update/delete` (`packages/trailbase-db-collection/src/trailbase.ts:436-492`) | `recordApi.subscribe('*')` (`:325-337`) |
- **Processes and contexts.**
  - The app's JS realm runs one `TransactionScope` per `DbClient` plus one default scope (`packages/db/src/transactions.ts:22-133`, `packages/db/src/client.ts:324`).
  - Optional extras:
    - a "leader" tab for the offline outbox (`packages/offline-transactions/src/OfflineExecutor.ts:189-207`)
    - a leader tab or process for SQLite persistence (`packages/db-sqlite-persistence-core/src/broadcast-coordinator.ts:225-281`)
    - an Electron main process that hosts SQLite over IPC (`packages/electron-db-sqlite-persistence/src/index.ts`: `exposeElectronSQLitePersistence`)
    - a Cloudflare Durable Object adapter (`packages/cloudflare-durable-objects-db-sqlite-persistence/src/index.ts`)
- **Derived collections.** A live query is itself a collection. Its `sync` is driven by a D2 dataflow graph fed from source collections (`packages/db/src/query/live/collection-config-builder.ts:980-1105`). Inside one client this forms a DAG of derived stores.

## 2. Data model and schema

- **Collections.** `createCollection(config)` takes a `CollectionConfig`:
  - `id`, `schema`, `getKey` (required), `gcTime`, `startSync`, `autoIndex`, `defaultIndexType`, `compare`, `syncMode`, `onInsert/onUpdate/onDelete`, `defaultStringCollation`, `utils`, `sync`
  - These are declared at `packages/db/src/types.ts:688-974`.
- **Rows.** Rows are plain JS objects (`T extends object`). A row's value is whatever its schema outputs, and nothing serializes it in memory. Keys must be `string | number`. `generateGlobalKey` throws `UndefinedKeyError`/`InvalidKeyError` for anything else and builds `KEY::${collectionId}/${key}` (`packages/db/src/collection/mutations.ts:168-178`).
- **Schema.** Any Standard Schema v1 object (Zod, Valibot, ArkType, ...) works. It must expose `~standard`, otherwise `InvalidSchemaError` is thrown (`packages/db/src/collection/mutations.ts:88-95`).
  - **Validation is synchronous only.** A Promise result throws `SchemaMustBeSynchronousError` (`:123-126`).
  - **Updates validate the merged row.** `{...existing, ...changes}` is validated, then only the changed keys are taken back out, so schema transforms and defaults apply (`:107-145`).
  - **Inserts keep defaults out of `changes`.** `changes` is limited to the keys the caller passed, while `modified` keeps the defaults (`:220-232`).
  - **Validation runs only on local mutations** and on Query `writeInsert/...` (`packages/query-db-collection/src/manual-sync.ts:163-204`). Sync `write()` performs no validation (`packages/db/src/collection/sync.ts:158-248`).
- **Type inference.** `InferSchemaOutput` and `InferSchemaInput` split the insert type from the stored type (`packages/db/src/types.ts:47-62`; overloads at `packages/db/src/collection/index.ts:219-332`).
- **Ids.**
  - The client generates row keys. `getKey(item)` reads the key from the row, and an update cannot change it (`KeyUpdateNotAllowedError`, `packages/db/src/collection/mutations.ts:395-401`).
  - Transaction and mutation ids are `safeRandomUUID()`, which uses `crypto.randomUUID` with a `getRandomValues` fallback (`packages/db/src/utils/uuid.ts:11-36`; used at `transactions.ts:372` and `mutations.ts:221`).
  - **Server-generated keys.** A completed direct insert's temporary row is dropped at the next sync commit even when the server confirmed a different key (`packages/db/src/collection/state.ts:1235-1265`).
- **Relationships.** The schema has none. Relationships exist only in queries (`join`, nested `select`/`toArray`/`materialize` "includes"; `packages/db/src/query/index.ts:71-73`).
- **Schema evolution and migrations.**
  - **In memory:** n/a. Nothing is versioned. A client on schema N+1 that receives N-shaped rows from sync stores them as they are, because sync writes are not validated (`sync.ts:158-248`).
  - **SQLite persistence.** Each collection registry row stores a `schema_version` (`packages/db-sqlite-persistence-core/src/sqlite-core-adapter.ts:2468-2476`). On mismatch, `schemaMismatchPolicy` takes one of three values (`:49-51`, `:2356-2368`):
    - `sync-present-reset` (default, `:1084-1085`) drops the persisted collection and lets sync rebuild it
    - `reset`
    - `sync-absent-error` throws `InvalidPersistedCollectionConfigError`
  - **Offline outbox.** Records carry `version: 1` and a `valueEncoding` of 2 or 3 (`packages/offline-transactions/src/types.ts:59-74`). Mutations are deserialized against the current collection registry by registry key. If that collection is missing, the record throws (`packages/offline-transactions/src/outbox/TransactionSerializer.ts:165-188`) and is skipped with a warning without being deleted (`packages/offline-transactions/src/outbox/OutboxManager.ts:111-127`). There is no payload migration.
  - **Electric resume metadata.** It is versioned `version: 1` (`packages/electric-db-collection/src/electric.ts:112-116`).

```ts
const todos = createCollection({
  id: `todos`,
  getKey: (todo) => todo.id,
  schema,
  onInsert: async ({ transaction, collection }) => {
    await api.createTodo(transaction.mutations[0].modified)
  },
  sync: { sync: () => {} },
})
```
(from the JSDoc example at `packages/db/src/collection/index.ts:155-170`)

## 3. Identity and auth

- **n/a in the engine.** No package carries credentials, sessions, device identity or keys. A search of `packages/*/src` finds no auth code. Auth belongs to the user's handler and sync transport:
  - Electric passes `shapeOptions` straight to `@electric-sql/client`'s `ShapeStream` (`packages/electric-db-collection/src/electric.ts:353`, `:1861-1862`). Headers and params live there, and that is outside this repo: **UNVERIFIED** here.
  - Query uses whatever `queryFn` does (`packages/query-db-collection/src/query.ts:124-128`).
  - `DbClient` accepts arbitrary dependencies (`new DbClient({ queryClient })`, `packages/db/src/client.ts:326-340`). It is a DI bag, not an identity.
- **Better Auth integration in the repo.** It appears only in an example app, where it gates tRPC procedures that the collection handlers call:
  - `betterAuth({...})` at `examples/react/projects/src/lib/auth.ts:6-21`
  - session in the tRPC context: `examples/react/projects/src/routes/api/trpc/$.ts:23-25`
  - guard: `authedProcedure = procedure.use(isAuthed)`, which throws `TRPCError({ code: 'UNAUTHORIZED' })` (`examples/react/projects/src/lib/trpc.ts:16-28`)
  - the collection's `onInsert` calls `trpc.projects.create.mutate(...)` (`examples/react/projects/src/lib/collections.ts:50-58`)
- **Token refresh and device keys:** n/a, because nothing in the engine holds them.

## 4. Permissions

- **n/a in the engine.** There is no rule language, no evaluator and no enforcement point. The only client-side gate is schema validation (section 2). Permissions live in the user's backend. In the example they are SQL predicates and checks inside tRPC procedures:
  - `owner_id = ${ctx.session.user.id} OR ...` and `if (input.owner_id !== ctx.session.user.id) throw new TRPCError({ code: 'FORBIDDEN' })` (`examples/react/projects/src/lib/trpc/projects.ts`)
  - `arrayContains(todosTable.user_ids, [ctx.session.user.id])` (`examples/react/projects/src/lib/trpc/todos.ts:12`)
- **Read side.** Read-side scoping is whatever the sync source returns, for example an Electric shape `where` or a Query endpoint. For on-demand reads the client compiles the live-query predicate into the request (Electric `compileSQL`, `packages/electric-db-collection/src/sql-compiler.ts:27`). That predicate comes from the client, so the server must not trust it as authorization. This is a design inference, not something stated in code.
- **Write side.** A forbidden write surfaces only as the handler throwing (section 7).

## 5. Reads and lookups

- **Point reads.**
  - `collection.get(key)`, `has`, `size`, `keys/values/entries`, `state` (a Map), `toArray`, plus `stateWhenReady()`/`toArrayWhenReady()` (`packages/db/src/collection/index.ts:638-1026`).
  - Reads are synchronous over the merged view: an optimistic delete hides the row, then an optimistic upsert wins, then `syncedData` is used (`packages/db/src/collection/state.ts:377-391`, `:415-431`).
  - Lookup is by primary key only. Other fields go through indexes (`BasicIndex`, `BTreeIndex`, `ReverseIndex`, `createIndex`, `autoIndex: 'eager'`; `packages/db/src/index.ts:40-64`, `packages/db/src/types.ts:742-756`).
- **Query builder.** Methods on `BaseQueryBuilder` (`packages/db/src/query/builder/index.ts`):
  - `from` (`:250`), `unionAll` (`:276`)
  - `join`, default left (`:337-348`), plus `leftJoin/rightJoin/innerJoin/fullJoin` (`:407-485`)
  - `where` (`:524`), `having` (`:579`), `select` (`:645`), `orderBy` (`:704`), `groupBy` (`:780`)
  - `limit` (`:813`), `offset` (`:837`), `distinct` (`:858`), `findOne` (`:878`)
- **Operators and functions** (`packages/db/src/query/index.ts:39-74`):
  - comparisons and logic: `eq, gt, gte, lt, lte, and, or, not, inArray, like, ilike, isUndefined, isNull`
  - scalar functions: `upper, lower, length, concat, coalesce, caseWhen, add, subtract, multiply, divide`
  - aggregates: `count, avg, sum, min, max`
  - includes helpers: `toArray, materialize`
- **Query restrictions.**
  - Join conditions must be equalities (`JoinConditionMustBeEqualityError`, `packages/db/src/errors.ts:434`).
  - `limit`/`offset` require `orderBy` (`LimitOffsetRequireOrderByError`, `:519`).

```ts
query
  .from({ users: usersCollection })
  .join({ posts: postsCollection }, ({users, posts}) => eq(users.id, posts.userId))
```
(`packages/db/src/query/builder/index.ts:321-323`)

- **Live queries.**
  - `createLiveQueryCollection(q => ...)` or `createLiveQueryCollection({ query, startSync, gcTime, getKey, ... })` (`packages/db/src/query/live-query-collection.ts:128-163`; config at `packages/db/src/query/live/types.ts:73-121`).
  - Plus `queryOnce` (`packages/db/src/query/query-once.ts:59-134`), which builds, preloads, reads `toArray`, then cleans up.
  - Plus `createEffect` (`packages/db/src/query/effect.ts:42-149`), which emits `enter/exit/update` deltas to `onEnter/onUpdate/onExit/onBatch`.
- **How changes reach a subscriber** (D2 and differential dataflow):
  1. The live query subscribes to each source with `collection.subscribeChanges(cb, { whereExpression, includeInitialState, orderBy, limit })` (`packages/db/src/query/live/collection-subscriber.ts:248-277`).
  2. Each `ChangeMessage` becomes multiset diffs: insert `+1`, update `-1(old) +1(new)`, delete `-1` (`packages/db/src/query/live/utils.ts:99-122`). It is pushed into a D2 input with `RootStreamBuilder.sendData` (`packages/db-ivm/src/d2.ts:139-143`).
  3. The graph is drained to quiescence with `while (pendingWork()) run()` (`packages/db/src/query/live/collection-config-builder.ts:573-614`; `packages/db-ivm/src/d2.ts:46-63`).
  4. Output multiplicities are summed per key (`accumulateChanges`, `collection-config-builder.ts:1375-1408`), then turned back into one sync transaction on the live-query collection: `inserts && !deletes` gives insert, `inserts > deletes` or a balanced delta on an existing key gives update, `deletes > 0` gives delete (`:1107-1158`, flush at `:1015-1096`).
  5. The live-query collection then publishes through its own `subscribeChanges`, like any other collection.
- **db-ivm operators.**
  - `map, filter, negate, concat, consolidate, join` (inner/left/right/full/anti), `reduce, count, distinct, groupBy` (with `sum/count/avg/min/max/median/mode`), `topK`, `topKWithFractionalIndex`, `orderBy*`, `groupedOrderBy*`, `filterBy`, `keyBy/unkey/rekey`, `output`, `tap`, `debug` (`packages/db-ivm/src/operators/index.ts`).
  - `MultiSet` is an array of `[value, multiplicity]` with `negate`/`concat`/`consolidate` (`packages/db-ivm/src/multiset.ts:8-84`).
  - Joins keep left and right indexes and emit `ΔA⋈B_old + A_old⋈ΔB + ΔA⋈ΔB` (`packages/db-ivm/src/operators/join.ts:1-49`).
- **Granularity.** Delivery is per row: `ChangeMessage { key, value, previousValue?, type: insert|update|delete, metadata? }` (`packages/db/src/types.ts:526-535`).
  - **Events coalesce while a sync drain is pending.** Insert then delete cancels out. The earliest `previousValue` and the latest `value` are kept (`packages/db/src/collection/changes.ts:114-193`).
  - **Batched within a `tx.mutate`.** Graph runs triggered inside `tx.mutate` are scheduled per transaction id and flushed once when `mutate` returns (`packages/db/src/transactions.ts:78-92`; `packages/db/src/query/live/collection-config-builder.ts:649-713`).
- **First delivery.**
  - `subscribeChanges(cb, { includeInitialState: true })` first sends a snapshot of the current visible state as inserts (`packages/db/src/collection/changes.ts:327-333`).
  - `includeInitialState: false` marks all state as seen, so later deletes pass (`:334-338`).
  - A collection becomes `ready` only when the sync source calls `markReady()` (`packages/db/src/collection/lifecycle.ts:160-211`). A live query becomes ready after all sources are ready and the graph has drained (`collection-config-builder.ts:624-629`).
- **Identity preservation.**
  - Unchanged rows keep their object reference in `syncedData`.
  - Enriched rows (with virtual props) are cached in a `WeakMap` per source row (`packages/db/src/collection/state.ts:125-134`, `:270-308`).
  - `LiveQueryObserver` reuses the snapshot unless an entry's key or value reference changed (`packages/db/src/live-query-observer.ts:11-47`, `:470-479`). It exposes `layoutRevision` so order-only moves can be detected (`:30-39`).
  - React uses it through `useSyncExternalStore` (`packages/react-db/src/useLiveQuery.ts:848`).
- **Virtual props.** Every row read is enriched with `$synced` (no pending optimistic write), `$origin` (`'local' | 'remote'`), `$key` and `$collectionId` (`packages/db/src/collection/state.ts:186-220`; `packages/db/src/virtual-props.ts:22-135`).
- **Partial replication.** `syncMode` is `'eager' | 'on-demand'` in core (`packages/db/src/types.ts:686`, `:768-776`).
  - **On-demand requires `loadSubset`.** The sync function must return it, or `CollectionConfigurationError` is thrown (`packages/db/src/collection/sync.ts:356-362`).
  - **Predicate push-down.** Live queries push `where`, `orderBy`, `limit`, `offset` and a `cursor` into `loadSubset(LoadSubsetOptions)` (`packages/db/src/types.ts:321-359`; `packages/db/src/collection/sync.ts:835-863`). The subscription tracks each acquisition and `unloadSubset`s it symmetrically (`packages/db/src/collection/subscription.ts:150-161`, `:909-960`). `DeduplicatedLoadSubset` skips predicates that are already covered (`packages/db/src/query/subset-dedupe.ts`).
  - **Electric adds `progressive`.** It runs on-demand snapshots while the full shape buffers, then truncates and swaps everything in atomically at the first `up-to-date` (`packages/electric-db-collection/src/electric.ts:320-336`, `:1173-1175`, `:2312-2380`).
  - **Query maps subsets to per-predicate query keys.** `loadSubsetOptions` is passed in `meta` (`packages/query-db-collection/src/global.ts`; `query.ts:1470`). Row ownership is reference-counted per query key: `queryToRows`/`rowToQueries` (`query.ts:883-967`).
- **React hook.**

```ts
const { data, isLoading, isReady, status, collection } =
  useLiveQuery((q) => q.from({ todo: todos }).where(({ todo }) => eq(todo.completed, false)))
```
  - The return shape is at `packages/react-db/src/useLiveQuery.ts:359-374`.
  - The `deps` array is deprecated in favour of `useLiveQuery({ query, queryKey? })` (`:50-100`).
  - Live queries created by the hook use `gcTime: 1` (`:33`, `:259-283`).

## 6. Writes

- **API.**
  - `collection.insert(data | data[], { metadata?, optimistic? })`
  - `collection.update(key | keys, [config], draft => {...})`, which uses an Immer-like change-tracking proxy (`withChangeTracking`/`withArrayChangeTracking`, `packages/db/src/proxy.ts:993-1021`)
  - `collection.delete(key | keys, config?)`
  - All three are at `packages/db/src/collection/index.ts:843-961`, implemented at `packages/db/src/collection/mutations.ts:193-608`.
- **Synchronous validation order** (insert, `mutations.ts:193-253`):
  1. `validateCollectionUsable`: an error status throws `CollectionInErrorStateError`, and `cleaned-up` restarts sync (`packages/db/src/collection/lifecycle.ts:143-152`)
  2. `MissingInsertHandlerError`, if there is no ambient transaction and no `onInsert`
  3. schema validation for each item (`SchemaValidationError`)
  4. `getKey` and the duplicate check within the batch (`DuplicateKeyError`)
  5. `generateGlobalKey`
  6. a duplicate check against visible state, then `startSync()`, then the duplicate check again
- **Update and delete errors.**
  - `update` throws `UpdateKeyNotFoundError` if the key is not visible (optimistic rows count), and `KeyUpdateNotAllowedError` (`mutations.ts:344-401`).
  - `delete` throws `DeleteKeyNotFoundError` (`:533-536`).
  - An update callback that changes nothing returns an empty, already-committing transaction (`:441-451`).
- **Optimistic application.** Each mutation is a `PendingMutation`:

  ```
  { mutationId, original, modified, changes, globalKey, key, type, metadata,
    syncMetadata, optimistic, createdAt, updatedAt, collection }
  ```

  (`packages/db/src/types.ts:91-121`). After registering the transaction, the collection calls `recomputeOptimisticState(true)` (`mutations.ts:293-295`). This rebuilds `optimisticUpserts`/`optimisticDeletes` from every transaction that is neither completed nor failed, and emits events for the diff (`packages/db/src/collection/state.ts:506-771`). Passing `optimistic: false` records the mutation but does not overlay it (`state.ts:674-689`; flag at `types.ts:578-588`).
- **Transactions.**
  - `createTransaction({ id?, autoCommit = true, mutationFn, metadata? })` (`packages/db/src/types.ts:183-191`; `packages/db/src/transactions.ts:316-320`, `:364-383`). A missing `mutationFn` throws `MissingMutationFunctionError`.
  - `tx.mutate(cb)` registers the transaction as ambient only for the synchronous duration of `cb`. Collection calls inside `cb` call `ambientTransaction.applyMutations(...)` instead of creating their own transaction (`transactions.ts:442-473`; `mutations.ts:255-263`).
  - With `autoCommit`, `mutate` calls `commit()` itself.
  - **A throw inside `cb` leaves the earlier mutations applied and the transaction `pending`.** `mutate` has `try/finally` with no rollback (`transactions.ts:456-463`). The caller must call `tx.rollback()`.
- **States.** `pending | persisting | completed | failed` (`packages/db/src/types.ts:64`).
- **Merging within one transaction.** Mutations on the same `globalKey` merge (`packages/db/src/transactions.ts:173-262`, applied at `:493-527`):

  | Existing + incoming | Result |
  |---|---|
  | insert + update | insert with merged changes |
  | insert + delete | both removed |
  | update + delete | delete |
  | update + update | latest `modified`, first `original`, union of changes |
  | delete + delete, insert + insert | latest |
  | delete + insert | insert if no synced row; removed if it restores the synced row exactly; otherwise update |
- **`createOptimisticAction`.** `createOptimisticAction({ onMutate, mutationFn })` returns `(vars) => Transaction` (`packages/db/src/optimistic-action.ts:54-81`). `onMutate` must be synchronous, otherwise `OnMutateMustBeSynchronousError`.
- **Paced mutations.** `createPacedMutations({ onMutate, mutationFn, strategy })`:
  - It keeps one `autoCommit: false` transaction open and folds every call into it (key merging as above) until the strategy fires `commit()` (`packages/db/src/paced-mutations.ts:87-169`).
  - Strategies are `debounceStrategy({ wait, leading?, trailing? })`, `throttleStrategy(...)` and `queueStrategy({ wait?, maxSize?, addItemsTo?, getItemsFrom? })` (`packages/db/src/strategies/*.ts`; types at `packages/db/src/strategies/types.ts:30-111`). The types include a `BatchStrategy`, but no factory is exported (`strategies/index.ts:2-4`).
  - The queue strategy gives every call its own transaction and chains commits, waiting for each `isPersisted` before the next. A failure does not block later items (`packages/db/src/strategies/queueStrategy.ts:52-97`).
  - React wrapper: `usePacedMutations` (`packages/react-db/src/usePacedMutations.ts:93-98`).
- **Return value.** Every write returns a `Transaction` handle synchronously. `await tx.isPersisted.promise` resolves to the transaction or rejects with the handler's error (`packages/db/src/transactions.ts:342-354`).
- **Id generation.** See section 2. Keys come from the client. The engine provides only `safeRandomUUID`.

## 7. Backend ingest, rejection and rollback

### 7.1 How the "server" receives a write

There is no engine-owned endpoint, frame or transport. The engine calls a user function and waits for its promise.

1. **Direct collection ops.** `insert`/`update`/`delete` outside `tx.mutate` create a transaction tagged `metadata[DIRECT_TRANSACTION_METADATA_KEY] = true`. Its `mutationFn` calls `config.onInsert/onUpdate/onDelete({ transaction, collection })`.
   - Insert: `packages/db/src/collection/mutations.ts:264-297`; update `:466-499`; delete `:575-607`.
   - The transaction contains only that collection's mutations of one type: `TransactionWithMutations<T, 'insert'>` (`packages/db/src/types.ts:150-181`; `NonEmptyArray`, `:180`).
   - `commit()` is called **before** the transaction is registered in the collection's map. The handler therefore starts running synchronously, up to its first `await`, before the optimistic overlay is published. `markPendingLocalChanges` guards that window (`mutations.ts:180-188`, `:288-295`).
2. **Explicit transactions.** `createTransaction({ mutationFn })` / `tx.mutate(...)`: `mutationFn({ transaction })` receives every mutation across collections (`packages/db/src/transactions.ts:665-672`). Collection `onX` handlers are **not** called. Local-only and localStorage collections need `utils.acceptMutations(transaction)` inside `mutationFn` (`packages/db/src/local-storage.ts:521-556`; `packages/db/src/local-only.ts:250-276`).
3. **Adapter wrappers** around the user handler:
   - **Electric:** awaits the user handler, then, for the deprecated `{ txid }` return value, waits for each txid with `awaitTxId` (`packages/electric-db-collection/src/electric.ts:1196-1284`). The recommended pattern is calling `collection.utils.awaitTxId(txid)` inside the handler.
   - **Query:** awaits the handler, then calls `refetch()` unless it returned `{ refetch: false }`. The auto-refetch is deprecated (`packages/query-db-collection/src/query.ts:2766-2819`).
   - **PowerSync:** the handler *is* the adapter. It writes to local SQLite in `database.writeTransaction` and waits until the diff trigger has observed every operation (`packages/powersync-db-collection/src/powersync.ts:961-972`; `PowerSyncTransactor.ts:67-178`; `PendingOperationStore.ts:12-53`). Uploading to the PowerSync service is the PowerSync SDK's job. This package has no upload code (search for `uploadData|getCrudBatch|connector`: no hits).
   - **RxDB:** `bulkUpsert` and `bulkRemove` throw on `result.error` (`packages/rxdb-db-collection/src/rxdb.ts:298-337`). `onUpdate` uses `findOne().incrementalPatch()` and silently `continue`s if the doc is missing (`:315-323`).
   - **TrailBase:** `createBulk/update/delete`, then `awaitIds(ids)` waits for the record-subscription stream to echo those ids, with a 120 s timeout giving `TimeoutWaitingForIdsError` (`packages/trailbase-db-collection/src/trailbase.ts:140-170`, `:436-492`).
   - **localStorage:** validates JSON serializability, runs the user handler, writes storage, then confirms through sync (`packages/db/src/local-storage.ts:436-504`).
   - **Local-only:** runs the user handler, then confirms synchronously (`packages/db/src/local-only.ts:190-246`).
   - **SQLite `sync-absent` persistence:** runs the user handler, then `runtime.persistAndConfirmCollectionMutations` (`packages/db-sqlite-persistence-core/src/persisted.ts:3530-3576`).
4. **Offline outbox:** see 7.7.

### 7.2 Validation order (client side, before anything leaves)

1. **Collection usable** (`lifecycle.ts:143-152`).
2. **Handler present** (`mutations.ts:198-201`, `:323-326`, `:514-517`).
3. **Schema** (`mutations.ts:97-166`).
4. **Key checks:** duplicate, not found, key immutable (section 6).
5. **Inside `commit()`:** state must be `pending` (`TransactionNotPendingCommitError`, `transactions.ts:651-654`). It becomes `persisting`. An empty transaction completes immediately without calling `mutationFn` (`:656-663`).
6. **Adapter checks:**
   - localStorage serializability (`local-storage.ts:461-464`)
   - PowerSync waits until the collection is ready and rejects if it errors or is cleaned up (`PowerSyncTransactor.ts:97-127`)
   - TrailBase rejects with `ExpectedInsertTypeError` etc. (`trailbase.ts:442-444`)

Server-side validation order is n/a, because it is user code. In the example it is the tRPC input schema, then the auth middleware, then the procedure's own checks (`examples/react/projects/src/lib/trpc.ts:16-28`; `examples/react/projects/src/lib/trpc/projects.ts`).

### 7.3 Can it reject, and what triggers it

- **Rejection means the `mutationFn`/`onX` promise rejects** (`transactions.ts:670-690`). Anything that throws counts: an HTTP error the user rethrows, a tRPC error, or:
  - Electric `TimeoutWaitingForTxIdError` / `TimeoutWaitingForMatchError`, default 15 s (`electric.ts:988-1053`), and `StreamAbortedError` when the collection is cleaned up mid-wait (`:924-942`)
  - Electric `ExpectedNumberInAwaitTxIdError` (`:996-998`)
  - TrailBase `TimeoutWaitingForIdsError`
  - RxDB storage write errors
  - Query `refetch()` failure, if `throwOnError` is set (`query.ts:2414-2426`)
- **Timeouts and rejections look the same.** An `awaitTxId` timeout rolls back the optimistic write **even if the server committed it**. When the row later arrives through sync it reappears as a remote write. No code tells "server rejected" apart from "confirmation slow".
- **Manual rollback.** `tx.rollback()` also fails the transaction (`transactions.ts:567-593`). It works in `pending` and in `persisting`. In `persisting`, the later `mutationFn` result is ignored (`:674`, `:692`).

### 7.4 What the author sees

- **The promise.** `tx.isPersisted.promise` rejects with the **original error object**. Non-`Error` throws are wrapped by `normalizeError`: `new Error(String(e))` (`packages/db/src/utils/error.ts:1-8`; `transactions.ts:677-689`).
- **The transaction.** `tx.error = { message, error }` is set and `tx.state === 'failed'` (`transactions.ts:680-686`, `:574`). `await tx.commit()` rethrows the same error (`:689`).
- **Direct ops** fire `commit().catch(() => undefined)`, so the only channel is `isPersisted.promise` (`mutations.ts:289-290`).
- **Error types.**
  - Synchronous pre-flight errors are thrown from `insert/update/delete` themselves (section 6). All extend `TanStackDBError` (`packages/db/src/errors.ts:2-7`).
  - `SchemaValidationError` carries `type` and `issues[{ message, path }]` (`errors.ts:18-42`).
  - There is no structured "rejected by server" type. The handler's error passes through unchanged.
- **Secondary rollbacks reject with `undefined`.** A transaction rolled back by a conflict has no `this.error`, so `this.isPersisted.reject(this.error?.error)` rejects with `undefined` (`transactions.ts:115`, `:589`; deferred at `packages/db/src/deferred.ts:35-38`). The same holds for a manual `rollback()`.

### 7.5 How optimistic state is rolled back or rebased

- **No inverse operations.** Optimistic state is never written into `syncedData`. Rollback is "mark failed, recompute the overlay":
  1. `rollback()` sets `failed`, so the scope drops the transaction (`transactions.ts:385-391`, `:574`).
  2. It rejects the promise, then calls `touchCollection()` for each touched collection: `onTransactionStateChange()` and, if sync is queued, `commitPendingTransactions()` (`:589-610`).
  3. `onTransactionStateChange` decides whether to batch events with a pending sync drain, captures pre-sync visible state, and recomputes (`packages/db/src/collection/state.ts:1638-1656`).
  4. `recomputeOptimisticState` clears `optimisticUpserts/Deletes`, re-applies only non-completed, non-failed transactions, diffs against the previous overlay, and emits `delete`/`insert`/`update` events that bring back the synced value (`state.ts:613-703`, `:791-855`).
- **Failed transactions stay** in the collection's `transactions` map for reference. The cleanup `.catch` keeps them (`state.ts:1577-1595`). They are filtered from the overlay (`:658-662`).
- **Cascade.** A primary rollback calls `rollbackConflictingTransactions`. It rolls back every **other transaction in state `pending`** that shares any `globalKey` (`transactions.ts:103-118`, `:576-586`).
  - Transactions already **`persisting` are not cascaded.** With `autoCommit`, a direct op is `persisting` synchronously, because `setState('persisting')` runs before the first `await` (`:656`).
  - So in the common path the cascade only reaches unsent manual or paced transactions.
  - A second write already in flight, whose `modified` snapshot was computed from the now-rolled-back optimistic value (`update` reads `state.get(key)`, `mutations.ts:344-351`), **stays visible until it settles**.
- **Holding the optimistic state until the source confirms.** Success is the dangerous edge.
  - On `completed`, a transaction leaves the "active" set (`state.ts:656-662`). Its optimistic values move to `pendingOptimisticUpserts/Deletes` (`:526-588`). They stay visible only while one of two things holds (`:618-654`):
    1. a queued sync transaction touches the key (`pendingSyncKeys`), or
    2. the transaction was a **direct** collection op (`pendingOptimisticDirectUpserts`).
  - Otherwise they are dropped at once, so a `createTransaction`/`createOptimisticAction` whose `mutationFn` returns before the sync echo **flickers back to the old value**. The JSDoc says so (`packages/db/src/optimistic-action.ts:14-17`).
  - Direct-op values are retired at the **next applied sync commit of any kind**, whether or not that commit touched the key (`state.ts:1235-1279`). A sync write to the key clears all pending markers (`:1163-1207`).
- **Sync is parked while any transaction persists.** `commitNextPendingTransactionBatch` applies committed sync transactions only when no transaction in the collection is `persisting`, unless a batch is `truncate` or `immediate` (`state.ts:934-994`). This is the mechanism behind "hold until confirmed":
  - **Electric:** the shape stream's commit is queued while the handler awaits `awaitTxId`. Txid evidence is published **before** the parked receipt is applied, so `awaitTxId` resolves, the handler returns, and `touchCollection` drains the queued sync in the same step without flicker (`packages/electric-db-collection/src/electric.ts:2425-2443`; `transactions.ts:694-701`).
  - **Query:** `refetch()` resolves on fetch completion. Applying the result commits a sync transaction and waits for its receipt (`query.ts:1713-1769`). The receipt is parked until the handler's transaction completes. Direct `writeInsert/...` use `begin({ immediate: true })` to bypass the gate (`packages/query-db-collection/src/manual-sync.ts:156-158`).
  - **PowerSync:** the diff trigger echo is awaited **inside** the handler (`PowerSyncTransactor.ts:160-177`). Its sync commit waits for the transaction like any other.
- **Truncate** (Electric `must-refetch`, Query reset, persistence reset):
  - Sync `truncate()` snapshots the current optimistic overlay (`packages/db/src/collection/sync.ts:300-335`).
  - Applying it then (`state.ts:1069-1133`, `:1290-1391`):
    1. emits deletes for all visible rows
    2. clears `syncedData`
    3. applies the new base
    4. re-applies the optimistic snapshot plus still-active transactions on top

  Local intent survives a server reset.
- **Remote changes made while a local write is active.** The optimistic row is a **full snapshot** (`modified`). It is never rebased field by field onto newer synced data (`state.ts:857-867`). A concurrent remote change to another field is hidden until the local transaction leaves the overlay.

### 7.6 What happens to the client's queue after a rejection

- **Core has no queue.** Every transaction commits independently and concurrently. A rejection affects only (a) the cascade to `pending` transactions on the same keys and (b) the sync gate. Once no transaction is `persisting`, `touchCollection` drains the queued sync (`transactions.ts:596-610`).
- **`queueStrategy`** serializes commits, but a failure is swallowed in the chain and the next item runs (`packages/db/src/strategies/queueStrategy.ts:61-72`). Debounce and throttle simply start a new transaction for the next call (`paced-mutations.ts:131-139`).
- **Offline executor:** see 7.7. It is FIFO and blocks the head of the queue during retries.

### 7.7 Offline transactions (`@tanstack/offline-transactions`)

**Setup.** `startOfflineExecutor({ collections, mutationFns, storage?, leaderElection?, onlineDetector?, beforeRetry?, onUnknownMutationFn?, onLeadershipChange?, onStorageFailure?, jitter?, maxConcurrency? })` (`packages/offline-transactions/src/types.ts:94-113`; `OfflineExecutor.ts:644-646`).

- **Storage.** It probes IndexedDB, then localStorage. If both fail, it runs in `online-only` mode and calls `onStorageFailure(diagnostic)` (`OfflineExecutor.ts:113-187`, `:269-295`).

**Write path (leader tab).** `executor.createOfflineTransaction({ mutationFnName, idempotencyKey?, autoCommit?, metadata? })` or `executor.createOfflineAction({ mutationFnName, onMutate })` (`OfflineExecutor.ts:369-435`).

1. The leader wraps the call in `OfflineTransaction`. It creates a core transaction `{ id: offlineId, autoCommit: false }` whose `mutationFn` does the following (`packages/offline-transactions/src/api/OfflineTransaction.ts:35-79`):
   - builds `{ id, mutationFnName, mutations, keys: globalKeys, idempotencyKey, createdAt: new Date(), retryCount: 0, nextAttemptAt: now, metadata, version: 1 }`
   - races `persistTransaction` (outbox `add`, then `executor.execute`) against the completion promise, then **awaits the per-id completion deferred**
2. The core transaction therefore stays **`persisting` until the outbox entry finally succeeds or fails permanently**, which may be hours if the device is offline. Section 7.5 showed that while any transaction is `persisting`, a collection applies no non-immediate sync transaction (`packages/db/src/collection/state.ts:934-994`). An in-session offline write **freezes that collection's incoming sync**, including Electric shape updates, until it settles. This is derived from those two code paths. No test was found that asserts it either way.
3. **Restart.** `loadPendingTransactions` reads the outbox and filters it through `beforeRetry` (dropped entries are deleted and rejected with `NonRetriableError('Transaction excluded by beforeRetry')`). It then restores optimistic state with a **restoration transaction**: `createTransaction({ id, autoCommit: false, mutationFn: async () => {} })` with `applyMutations` and registration in every touched collection (`packages/offline-transactions/src/executor/TransactionExecutor.ts:240-359`). Restoration transactions stay `pending`, never `persisting`, so they do **not** block sync. They **are** reachable by `rollbackConflictingTransactions` (`packages/db/src/transactions.ts:107-117`): a rollback of any other transaction on the same key wipes the restored overlay, while the outbox entry remains and will still execute. This is derived from code.

**Execution** (`TransactionExecutor.ts:41-137`).

- `executeAll` runs one transaction at a time. `KeyScheduler.getNext()` returns only the **head** of a list sorted by `createdAt`. If the head is not yet due (`Date.now() < nextAttemptAt`) nothing runs (`packages/offline-transactions/src/executor/KeyScheduler.ts:33-63`).
- The retry timer is keyed on the head's `nextAttemptAt` (`TransactionExecutor.ts:398-407`).
- **`maxConcurrency` is declared but never read.** A search finds it only at `types.ts:98`.
- Despite the class name, nothing runs in parallel per key.
- Execution needs `isOfflineEnabled && isOnline()` (`TransactionExecutor.ts:416-420`; `OfflineExecutor.ts:357-359`).

**Calling the user function.**

- `mutationFn({ transaction: { id, mutations, metadata }, idempotencyKey })` (`TransactionExecutor.ts:139-164`).
- An unknown `mutationFnName` becomes `NonRetriableError` and calls `onUnknownMutationFn` (`:142-150`).

**Retry policy.** `DefaultRetryPolicy(Infinity, jitter)` is hard-wired. `OfflineConfig` has no field for injecting a `RetryPolicy` (`TransactionExecutor.ts:34-37`; `types.ts:94-113`). `shouldRetry` returns false for (`packages/offline-transactions/src/retry/RetryPolicy.ts:18-40`):

- `error instanceof NonRetriableError`, meaning **offline-transactions' own class** (`types.ts:166-171`)
- `name === 'AbortError'`
- a `message` that *contains* the substrings `401`, `403`, `422` or `400`

Two consequences:

- **`@tanstack/db` exports a different `NonRetriableError`** (`packages/db/src/errors.ts:10-15`, extending `TanStackDBError`), and `@tanstack/react-db` re-exports it (`export * from '@tanstack/db'`, `packages/react-db/src/index.ts:16`). Throwing that one **retries forever**.
- Matching on message substrings is fragile. Any message with "400" in it, such as an id, stops retries.

**Backoff.** `min(1000·2^retryCount, 60000) · (1 + rand·0.3)` (`packages/offline-transactions/src/retry/BackoffCalculator.ts:8-12`).

**On retry** (`TransactionExecutor.ts:206-235`):

- The transaction is updated with `retryCount+1`, `nextAttemptAt` and `lastError {name, message, stack}`, persisted with `outbox.update`, and stays at the head.
- **Every later transaction waits (head-of-line blocking).**
- Coming back online calls `resetRetryDelays()`, setting `nextAttemptAt = now` for all, and runs `executeAll()` (`OfflineExecutor.ts:232-266`).
- During that drain, every collection gets `collection.deferDataRefresh = barrierPromise`. Query collections postpone refetch application until the outbox drains (`OfflineExecutor.ts:236-256`; `packages/query-db-collection/src/query.ts:1408`, `:1501`, `:1591`, `:1903-1907`).

**On permanent failure** (`TransactionExecutor.ts:185-203`):

1. `outbox.remove(id)`, `markCompleted`, `console.warn('... failed permanently')`.
2. `rejectTransaction(id, error)` rejects the per-id deferred. The live `OfflineTransaction`'s `mutationFn` rethrows. Core `commit()` rolls the transaction back (section 7.5), and `isPersisted.promise` rejects with the error (`OfflineTransaction.ts:69-74`).
3. A restored-after-restart transaction has no awaiting caller. The executor rolls back its restoration transaction (`OfflineExecutor.ts:511-546`). There is **no `onPermanentFailure` hook**; the only signal is the warning log (`OfflineConfig`, `types.ts:94-113`).
4. The queue then advances to the next transaction.

**On success.** `outbox.remove`, then `resolveTransaction`. That resolves the deferred and marks the restoration transaction `completed` and removes it. "The sync will provide authoritative data" (`TransactionExecutor.ts:112-124`; `OfflineExecutor.ts:499-569`).

**Idempotency.**

- `idempotencyKey` defaults to `safeRandomUUID()` once per `OfflineTransaction`. It is stored in the outbox record and resent on every retry and replay (`OfflineTransaction.ts:29`, `:42-54`; `TransactionExecutor.ts:160-163`).
- The server must dedupe. Nothing in TanStack checks it.
- The **non-leader** path calls the function directly with a fresh `idempotencyKey` and no persistence (`OfflineExecutor.ts:379-391`, `:410-423`).
- Core collections and transactions send no mutation id to the server unless the user's handler forwards `mutation.mutationId` or `transaction.id`.

**Leader election.**

- `WebLocksLeader` (default) asks for `navigator.locks.request(name, { ifAvailable: true })`. If it gets the lock, it holds a second exclusive request forever (`packages/offline-transactions/src/coordination/WebLocksLeader.ts:12-72`). A tab that does not get the lock returns `false` and does not queue for it.
- `OfflineExecutor` asks for leadership once, at init (`OfflineExecutor.ts:307-308`). From these two files, a follower tab never becomes leader when the leader closes. This is **UNVERIFIED** at runtime, and `BroadcastChannelLeader`'s heartbeat path was not traced.
- Losing leadership calls `executor.pause()` (`:217`).

**Ordering.** FIFO by `createdAt = new Date()` taken at commit time (`OfflineTransaction.ts:48`; `KeyScheduler.ts:24-27`). That is wall-clock time and the device clock decides the order.

**Other outbox behaviour.**

- Corrupt outbox records are skipped with a warning and never deleted (`OutboxManager.ts:111-127`).
- Telemetry spans are no-ops (`packages/offline-transactions/src/telemetry/tracer.ts:9-24`).

### 7.8 Idempotency and dedup (summary)

- **Inside a transaction:** writes to the same key merge (section 6).
- **Across mesh, server and client:** nothing in core. Electric matches on Postgres **txid** (`awaitTxId`), and its evidence also covers Postgres snapshots (`isVisibleInSnapshot`, `electric.ts:970-977`). TrailBase matches on record **ids**. PowerSync matches on `(table, op, id, timestamp)` (`PendingOperationStore.ts:39-52`).
- **Sync-side dedup:** an `insert` from sync for a key already in `syncedData` with a deep-equal value, or a hydration-seed key, becomes an `update`. A different value throws `DuplicateKeySyncError` (`packages/db/src/collection/sync.ts:186-219`). Electric turns its own duplicate inserts into updates (`electric.ts:2015`, `:2034-2035`).
- **SQLite persistence:** records `applied_tx (collection_id, term, seq, tx_id, row_version, ...)` for multi-tab replay, pruned at 1,000 rows or 24 h (`packages/db-sqlite-persistence-core/src/sqlite-core-adapter.ts:83-90`, `:2491-2503`). A commit that crosses a leader change throws `IndeterminateCommitError { code: 'INDETERMINATE_COMMIT', previousLeaderId, previousTerm, currentLeaderId, currentTerm }` (`packages/db-sqlite-persistence-core/src/errors.ts:92-129`).

### 7.9 Writes made directly to the backend database

They arrive like any other sync data, through the adapter's `begin/write/commit`:

- Electric shape stream (`electric.ts:2161-2295`)
- Query refetch diff: rows missing from the new result are deleted only when no other query key owns them, changed rows are updated (`deepEquals`), and new rows are inserted (`query.ts:1648-1758`)
- PowerSync diff trigger, RxDB `$`, TrailBase subscription, and the localStorage `storage` event (`local-storage.ts:707-779`)

Effects on local state:

- The data lands in `syncedData`, origin `'remote'` unless the key had pending local changes (`state.ts:1141-1155`).
- If a local transaction is `persisting`, the whole batch is held until it settles (section 7.5).
- If an active optimistic mutation exists on the key, the overlay still wins (`state.ts:1303-1340`).
- `rowUpdateMode: 'partial'` (default) shallow-merges sync updates into the existing row. `'full'` replaces it (`packages/db/src/types.ts:452-459`; `state.ts:1175-1185`).
- Electric `must-refetch` becomes `truncate()` and a full reload (`electric.ts:2262-2295`).

## 8. Conflict resolution and merge

- **Remote state:** the authority wins by construction. Sync writes replace or partially merge rows in `syncedData` per `rowUpdateMode` (`state.ts:1162-1208`). There is no CRDT, no vector clock and no server re-execution.
- **Local versus remote while a write is pending:** the local optimistic **whole-row snapshot** wins for display until the transaction leaves the overlay. Nothing rebases it (`state.ts:857-867`). After that the server value shows.
- **Local versus local:** same-key mutations merge within a transaction (section 6). Across transactions, active ones are re-applied in `createdAt`/sequence order (`transactions` is a `SortedMap` by `compareCreatedAt`, `state.ts:153-156`; `transactions.ts:712-719`), so the last created wins.
- **Granularity:** row level for the overlay. Field-level `changes` are kept on the mutation for the handler to send (`mutations.ts:405-418`).
- **Counters, lists, text:** n/a. There are no special types and arrays and strings are plain values.

## 9. Sync protocol

- **Engine-level contract.** This is not a wire format. It is the `SyncConfig.sync(params)` callback (`packages/db/src/types.ts:396-460`; implementation at `packages/db/src/collection/sync.ts:136-338`).
  - `begin({ immediate? })` opens a pending sync transaction.
  - `write({ type, value | key, metadata?, previousValue? })` has two rules:
    - an insert onto an existing key is checked (section 7.8)
    - a delete may pass only a key (`ChangeMessageOrDeleteKeyMessage`)
  - `commit(signal?)` returns `true` if the batch has already been applied, otherwise a receipt promise. Aborting the signal before application cancels the batch with `SyncTransactionAbortedError` (`sync.ts:249-288`; `state.ts:1535-1572`).
  - `truncate()`, `markReady()`, `markError(err)`.
  - `metadata.row/collection.{get,set,delete,list}` for resume cursors, written atomically with the batch (`sync.ts:453-552`).
- **The sync function's return value.** It may return a cleanup function or `{ cleanup, loadSubset, unloadSubset }` (`types.ts:389-395`).
- **Cursors and versions.** Each adapter owns them:
  - **Electric:** `offset` + `handle` (shape id) resume state, `seenTxids`, Postgres snapshots (`electric.ts:96-122`, `:1861-1881`). Control messages:
    - `up-to-date` commits and finishes the progressive swap
    - `subset-end` commits
    - `must-refetch` truncates
    - `snapshot-end` records a snapshot

    Tagged move-in and move-out messages handle rows entering or leaving the shape (`:555-570`, `:2156-2295`). Resume metadata is persisted through `exportSyncMeta`/`importSyncMeta`/`mergeSyncMeta` (`types.ts:436-450`).
  - **Query:** no cursor. Each fetch is a full result per query key, diffed against owned rows (section 7.9). `createCursorPager` supports cursor pagination (`packages/query-db-collection/src/cursor-pagination.ts`).
  - **PowerSync, RxDB, TrailBase:** their own change feeds (section 1).
- **Initial catch-up versus live.** `markReady()` marks the end of catch-up. On-demand Electric starts with `offset: 'now'` and `log: 'changes_only'`, and gets history only through `loadSubset` snapshots (`electric.ts:1861-1877`).
- **Gaps and resumption.** Electric restarts from the persisted offset when resume keys are available. Otherwise it invalidates resume and takes a full snapshot (`electric.ts:2184-2193`, `:2447-2476`). Core has no gap detection.
- **Compaction and GC:** n/a in core. Collection GC is in section 10. Electric's match buffer is capped at 1,000 messages (`electric.ts:1061-1108`).
- **Partial-sync protocol:** `loadSubset(LoadSubsetOptions)` / `unloadSubset` (section 5).

## 10. Storage

- **Default:** memory only. `syncedData` is a `SortedMap`, plus optimistic maps (`state.ts:84-101`).
- **Collection GC.**
  - With no subscribers, a collection is cleaned up after `gcTime` (default 300000 ms, `lifecycle.ts:253-275`; at least 50 ms if sync started without a subscriber, `:21-30`, `:237-239`) during idle time (`:294-364`).
  - Cleanup clears synced and optimistic state and moves status to `cleaned-up` (`state.ts:1662-1686`). Any later read or write restarts sync (`lifecycle.ts:147-150`; `changes.ts:362-374`).
  - The `transactions` map is not cleared.
- **localStorage collection.**
  - Stores `{ [encodedKey]: { versionKey: uuid, data } }` as one JSON blob under `storageKey` (`local-storage.ts:41-47`, `:400-418`).
  - A Map is used when `window` is missing (`:195-212`, `:366-371`).
  - Cross-tab sync works by `storage` event, then reload, then a diff on `versionKey` (`:669-779`).
- **SQLite persistence** (`persistedCollectionOptions({ persistence, schemaVersion, ... })`, `packages/db-sqlite-persistence-core/src/persisted.ts:3383-3600`). It has two modes:
  - **`sync-present`** (`sync` key present) wraps the adapter's sync and persists **synced rows only**. Optimistic mutations are not persisted.
  - **`sync-absent`** is a persisted local-only collection that persists its own mutations.

  Tables (`sqlite-core-adapter.ts:2239-2262`, `:2468-2594`):
  - per collection: `key TEXT PK, value TEXT, metadata TEXT, row_version INTEGER`, plus a tombstone table `(key, value, row_version, deleted_at)`
  - global: `collection_registry`, `persisted_index_registry`, `applied_tx`, `collection_version`, `collection_expected_keys`, `collection_metadata`, `leader_term`, `schema_version`, `collection_reset_epoch`

  What is stored is **state plus a short replay log** (`applied_tx.replay_json`), not an operation log.
- **Platform drivers:**
  - browser: wa-sqlite on OPFS, `openBrowserWASQLiteOPFSDatabase`
  - capacitor, expo, react-native (op-sqlite), tauri, node (better-sqlite3)
  - electron: main-process host over IPC
  - Cloudflare Durable Object storage

  Exports are listed in section 16.
- **Offline outbox:** IndexedDB or localStorage, under the keys `tx:<id>` (`OutboxManager.ts:12-27`).
- **SSR.** `DbClient.dehydrate()` snapshots `syncedData` and sync meta per collection, plus live-query results. `hydrate()` seeds them as provisional "hydration seed" rows (`packages/db/src/client.ts:521-598`; `sync.ts:201-206`).
- **Server storage:** n/a.

## 11. Offline and durability

- **Offline reads:** in memory for the session. They survive a restart only with SQLite persistence (`sync-present`) or localStorage.
- **Offline writes in core:** optimistic only. A handler that throws because of the network rolls the write back. Nothing in core retries.
- **Offline writes with `offline-transactions`:**
  - mutations are persisted to the outbox before the call, retried forever with backoff, and replayed after restart with a restored optimistic overlay (section 7.7)
  - single leader tab, strict FIFO, head-of-line blocking
  - **sync for the touched collections is frozen while an in-session offline transaction waits** (section 7.7, point 2)
- **Restart recovery.** `executor.waitForInit()` resolves after the outbox has loaded and optimistic state is restored (`OfflineExecutor.ts:361-367`). SQLite persistence hydrates synced rows. Electric can resume from the persisted offset (section 9).
- **Multi-tab.**
  - Offline outbox: Web Locks or BroadcastChannel leader. Non-leaders call functions directly with no outbox (section 7.7).
  - SQLite persistence: `BroadcastCollectionCoordinator` with a BroadcastChannel `tsdb:coord:<db>`, Web Locks leadership, a 3 s heartbeat, terms, and RPCs to the leader (`applyLocalMutations`, `applyCommittedTx`, `pullSince`). It raises `IndeterminateCommitError` when leadership changes mid-commit (`packages/db-sqlite-persistence-core/src/broadcast-coordinator.ts:40`, `:225-281`, `:764-818`; `packages/db-sqlite-persistence-core/src/persisted.ts:425-463`).
  - localStorage: `storage` events (section 10).
- **Durability of a "completed" transaction.** `isPersisted` means only that `mutationFn` returned (`transactions.ts:342-354`).

## 12. Transports

- **n/a in core.** Transports belong to the adapters:
  - Electric: HTTP long-poll `ShapeStream` from `@electric-sql/client`. On-demand snapshots force a refresh with a bounded wait (`electric.ts:751-800`).
  - Query: whatever `queryFn` uses.
  - PowerSync: its SDK.
  - TrailBase: `recordApi.subscribe` stream.
  - RxDB: its replication plugins.
- **Inter-tab and inter-process:** BroadcastChannel, Web Locks, Electron IPC (sections 7.7 and 11).
- **Reconnect and backoff.**
  - Electric: the stream retries inside `@electric-sql/client` (**UNVERIFIED** here). `onError` marks the collection errored only during initial load, and otherwise keeps "the last ready snapshot" (`electric.ts:1882-1906`).
  - Query: TanStack Query `retry`/`retryDelay` (`query.ts:153-166`). Errors show as `utils.isError/lastError/errorCount/clearError()` (`query.ts:271-318`, `:389-406`).
  - Offline executor: reacts to `online` and `visibilitychange` (`packages/offline-transactions/src/connectivity/OnlineDetector.ts:9-41`), or `ReactNativeOnlineDetector`.
- **P2P (BLE, WebRTC, LAN):** none.

## 13. Presence, ephemeral state and blobs/files

- n/a. There is no presence, awareness or blob API in any package. A search for presence and blob found only unrelated uses, such as `new Blob([data]).size` for localStorage size (`local-storage.ts:431-434`). A local-only collection (`localOnlyCollectionOptions`, `packages/db/src/local-only.ts:151-276`) can hold ephemeral UI state, but it does not sync.

## 14. Errors, observability and devtools

- **Error hierarchy** (`packages/db/src/errors.ts`). Everything extends `TanStackDBError`. The families:

  | Family | Classes |
  |---|---|
  | Configuration | `CollectionConfigurationError` (invalid schema, sync config, persistence capability) |
  | Collection state | `CollectionStateError` (`CollectionInErrorStateError`, `InvalidCollectionStatusTransitionError`, ...) |
  | Operations | `CollectionOperationError` (`DuplicateKeyError`, `DuplicateKeySyncError` with join and distinct guidance at `:193-231`, `UpdateKeyNotFoundError`, `DeleteKeyNotFoundError`, `KeyUpdateNotAllowedError`, `UndefinedKeyError`, `InvalidKeyError`) |
  | Missing handlers | `MissingHandlerError` |
  | Transactions | `TransactionError` (`TransactionNotPendingMutateError`, `TransactionNotPendingCommitError`, `TransactionAlreadyCompletedRollbackError`, `NoPendingSyncTransactionWriteError`, `SyncTransactionAlreadyCommittedError`, ...) |
  | Queries | `QueryBuilderError`, `QueryCompilationError`, `JoinError`, `GroupByError`, `QueryOptimizerError` |
  | Storage | `StorageError` |
  | Sync | `SyncCleanupError` |

  Three are named `AbortError`-style plain `Error`s: `SyncTransactionAbortedError`, `CollectionPreloadAbortedError` and `LoadSubsetOperationAbortedError` (`:743-765`).
- **Adapter errors:**
  - Electric: `ElectricDBCollectionError` and its subclasses (`packages/electric-db-collection/src/errors.ts:4-37`)
  - Query: `QueryCollectionError` and its subclasses (`packages/query-db-collection/src/errors.ts:4-111`)
  - TrailBase: `TrailBaseDBCollectionError` and its subclasses
  - persistence: `PersistedCollectionCoreError`, `IndeterminateCommitError`, `PersistedCollectionDurabilityError`
- **Collection status:**
  - States: `idle → loading → ready`; any active state can go to `error` or `cleaned-up`; `error → ready | cleaned-up | idle`; `cleaned-up → loading | error` (`lifecycle.ts:94-103`; `types.ts:674-684`).
  - `markError(err)` keeps `err` as the `preload()` rejection (`types.ts:421-425`; `lifecycle.ts:213-223`).
- **Events.** `collection.on/once/off/waitFor` for `status:change`, `status:<s>`, `subscribers:change`, `loadingSubset:change`, `truncate`, `index:added`, `index:removed` (`packages/db/src/collection/events.ts:99-105`; `collection/index.ts:1131-1166`). There is **no transaction-level event bus**. Callers watch `tx.isPersisted.promise` and `tx.state`.
- **Observability.**
  - `debug` namespaces: `ts/db:electric` etc. (`electric.ts:7`, `:73`).
  - Index dev mode: `configureIndexDevMode`, `trackQuery`, `getQueryPatterns` (`packages/db/src/index.ts:67-78`).
  - Offline telemetry spans are a no-op stub (`tracer.ts:9-24`).
  - `warnOnce` deprecation warnings.
  - There is no devtools package in `packages/`.

## 15. Testing

- **`@tanstack/db-collection-e2e`** is private and not published (`packages/db-collection-e2e/package.json`).
  - Shared suites take a collection factory: `createPredicatesTestSuite`, `createPaginationTestSuite`, `createJoinsTestSuite`, `createDeduplicationTestSuite`, `createCollationTestSuite`, `createMutationsTestSuite`, `createLiveUpdatesTestSuite`, `createProgressiveTestSuite`, `createMovesTestSuite` (`packages/db-collection-e2e/src/index.ts`).
  - Helpers: `waitFor`, `waitForCollectionSize`, `waitForQueryData`, `assertLoadedExactly`, `assertNoPushdownViolation`, `createDeduplicationCounter`, notification-law checks (`src/utils/*.ts`).
  - Vitest fixtures run real Postgres 16 and `electricsql/electric:canary` through docker-compose (`packages/db-collection-e2e/docker/docker-compose.yml`; `support/test-context.ts:10-176`).
- **Unit-test helpers** are not exported.
  - `mockSyncCollectionOptions` exposes `utils.begin/write/commit/resolveSync/rejectSync`, and its handlers await `awaitSync()`. That gives full control over sync echoes and handler settlement (`packages/db/tests/utils.ts:245-339`).
  - Also `createOnDemandCollection`, index-usage tracking and `withExpectedRejection` (`:22-592`).
  - The repo carries many property-based and oracle tests (`packages/db/tests/*.property.test.ts`, `*-oracle.test.ts`).
- **Electric test hooks** sit behind a hidden symbol key (`ELECTRIC_TEST_HOOKS`, `electric.ts:85-93`, `:357-360`).
- **No fake server and no shipped time control.** Timing in the tests uses Vitest. **UNVERIFIED** whether fake timers are used everywhere.

## 16. Public API catalog

Signatures are abbreviated and generics trimmed where noted. "re-export" means the symbol is passed through from `@tanstack/db`.

| package | export | signature | purpose |
|---|---|---|---|
| @tanstack/db | `createCollection` | `(options: CollectionConfig<T,TKey,TSchema,TUtils> & {utils?}) => Collection<T,TKey,TUtils,TSchema,TInput>` (8 overloads, `collection/index.ts:219-332`) | Create a collection |
| @tanstack/db | `CollectionImpl` | `class CollectionImpl<TOutput,TKey,TUtils,TSchema,TInput>` | Collection runtime; `insert/update/delete/get/has/state/toArray/subscribeChanges/preload/cleanup/on/createIndex/...` |
| @tanstack/db | `Collection` (type) | `interface Collection<T,TKey,TUtils,TSchema,TInput> extends CollectionImpl` | Public collection type |
| @tanstack/db | `withCollectionSyncConfigFactory`, `withCollectionSyncConfigCleanup` | `(sync, factory) => sync` | Adapter helpers for per-client sync config |
| @tanstack/db | `withCollectionConfigFactory` | `(options, factory: (client: DbClient) => options) => options` | Lets `DbClient` rebuild per-client configs |
| @tanstack/db | `collectionOptions` | `(options) => CollectionOptions` or `(id: string, factory: (client) => config) => CollectionOptions` | Stable collection descriptor for `DbClient`/SSR |
| @tanstack/db | `isCollectionOptions` | `(value: unknown) => value is CollectionOptions` | Descriptor guard |
| @tanstack/db | `DbClient` | `class DbClient { constructor(options?: Record<string,unknown>); createTransaction(config); collection(desc); preloadLiveQuery(opts); dehydrate(opts?); hydrate(state); applyCollectionChunk(chunk); subscribe(listener); cleanup() }` | Per-app scope: transactions, collections, SSR |
| @tanstack/db | `createTransaction` | `(config: TransactionConfig<T>) => Transaction<T>` | Manual transaction |
| @tanstack/db | `getActiveTransaction` | `() => Transaction \| undefined` | Ambient transaction |
| @tanstack/db | `Transaction` (type), `TransactionScope` | `class Transaction { id; state; mutations; isPersisted: Deferred; error?; mutate(cb); commit(); rollback() }` | Transaction handle |
| @tanstack/db | `createOptimisticAction` | `<TVariables>(opts: { onMutate(vars): void; mutationFn(vars, params): Promise<any>; ... }) => (vars) => Transaction` | Optimistic action |
| @tanstack/db | `createPacedMutations` | `(config: { onMutate; mutationFn; strategy; metadata? }) => (vars) => Transaction` | Debounce, throttle or queue persistence |
| @tanstack/db | `debounceStrategy`, `throttleStrategy`, `queueStrategy` | `(opts) => Strategy` | Pacing strategies |
| @tanstack/db | `localOnlyCollectionOptions` | `(config: LocalOnlyCollectionConfig) => CollectionConfig & { utils: { acceptMutations } }` | In-memory collection that confirms its own writes |
| @tanstack/db | `localStorageCollectionOptions` | `(config: LocalStorageCollectionConfig) => CollectionConfig & { utils: { clearStorage, getStorageSize, acceptMutations } }` | localStorage collection with cross-tab sync |
| @tanstack/db | `Query`, `BaseQueryBuilder` | `new Query()` / builder with `from, join*, where, having, select, orderBy, groupBy, limit, offset, distinct, findOne, unionAll` | Query builder |
| @tanstack/db | `eq, gt, gte, lt, lte, and, or, not, inArray, like, ilike, isUndefined, isNull` | `(a, b) => BasicExpression<boolean>` | Predicates |
| @tanstack/db | `upper, lower, length, concat, coalesce, caseWhen, add, subtract, multiply, divide` | expression functions | Scalar functions |
| @tanstack/db | `count, avg, sum, min, max` | aggregates | groupBy aggregates |
| @tanstack/db | `toArray, materialize` | includes helpers | Nested subquery results |
| @tanstack/db | `operators`, `OperatorName` | operator registry | Operator metadata |
| @tanstack/db | `compileQuery`, `compileExpression`, `compileSingleRowExpression`, `toBooleanPredicate` | compiler functions | Compile IR to D2 or evaluators |
| @tanstack/db | `createLiveQueryCollection` | `(q => QueryBuilder) \| (config: LiveQueryCollectionConfig) => Collection & { utils: LiveQueryCollectionUtils }` | Live query as a collection |
| @tanstack/db | `liveQueryCollectionOptions` | `(config) => CollectionConfig & { utils }` | Live-query config for `createCollection` |
| @tanstack/db | `queryOnce` | `(q => QueryBuilder \| config) => Promise<InferResultType>` | One-shot query |
| @tanstack/db | `createEffect` | `(config: EffectConfig<TRow,TKey>) => Effect` | Reactive enter/exit/update handlers over a query |
| @tanstack/db | `canonicalizeQueryIR, getStableQueryIRHash, getStableQueryBuilderHash, getStableValueHash, getQueryIdentity, getLoadSubsetDemandKey, UnhashableQueryIRError` | hashing utilities | Query identity and dedup |
| @tanstack/db | `DeduplicatedLoadSubset` | `class` | Skip covered `loadSubset` calls |
| @tanstack/db | `createLiveQueryObserver` | `(collection \| null, opts?: { mode?: 'granular' \| 'wholesale', ... }) => LiveQueryObserver` | Framework-adapter primitive (marked internal) |
| @tanstack/db | `isCollection`, `isSingleResultCollection`, `getLiveQueryStatusFlags` | guards | Adapter helpers |
| @tanstack/db | `prepareLiveQueryValue`, `getLiveQueryHash`, `getPreparedLiveQueryIdentity`, `LiveQueryOptions` | live-query option helpers | Hook plumbing |
| @tanstack/db | `createLiveQueryWindowController`, `fetchNextLiveQueryWindowPage`, ... | window controller (marked internal, RFC #1623) | Infinite-query windows |
| @tanstack/db | `SortedMap` | `class SortedMap<K,V>` | Ordered map |
| @tanstack/db | `createChangeProxy`, `createArrayChangeProxy`, `withChangeTracking`, `withArrayChangeTracking` | draft proxies | Update callbacks |
| @tanstack/db | `BaseIndex`, `BasicIndex`, `BTreeIndex`, `ReverseIndex`, `optimizeExpressionWithIndexes`, `findIndexForField` | index classes and helpers | Secondary indexes |
| @tanstack/db | `configureIndexDevMode, isDevModeEnabled, getIndexDevModeConfig, trackQuery, clearQueryPatterns, getQueryPatterns` | dev-mode functions | Index suggestions |
| @tanstack/db | `parseWhereExpression, parseOrderByExpression, extractSimpleComparisons, parseLoadSubsetOptions, extractFieldPath, extractValue, walkExpression` | expression helpers | Turn `loadSubset` predicates into backend queries |
| @tanstack/db | `hasVirtualProps`, `VirtualRowProps`, `WithVirtualProps`, `VirtualOrigin` | virtual props | `$synced/$origin/$key/$collectionId` |
| @tanstack/db | `deepEquals`, `warnOnce`, `resetWarnings`, `safeRandomUUID` | utilities | Misc (`warnOnce` is internal) |
| @tanstack/db | `SYNC_PERSISTENCE_PROTOCOL`, `SYNC_PERSISTENCE_VERSION`, `validateSyncPersistenceCapability` | persistence protocol (marked internal) | Adapter–persistence handshake |
| @tanstack/db | `IR` | namespace | Query IR types for custom adapters |
| @tanstack/db | all error classes (section 14), including `NonRetriableError`, `SchemaValidationError` | `class extends TanStackDBError` | Errors |
| @tanstack/db | types: `CollectionConfig`, `SyncConfig`, `ChangeMessage`, `PendingMutation`, `TransactionConfig`, `LoadSubsetOptions`, `SubscribeChangesOptions`, `CollectionStatus`, `SyncMode`, `InsertMutationFn`, ... | `types.ts` | Type surface |
| @tanstack/db-ivm | `D2`, `StreamBuilder`, `RootStreamBuilder` | `new D2(); d2.newInput<T>(); d2.finalize(); d2.run()` | Dataflow graph |
| @tanstack/db-ivm | `MultiSet`, `MultiSetArray`, `KeyedData` | `new MultiSet([[v, mult]])` | Diff collections |
| @tanstack/db-ivm | `map, filter, negate, concat, consolidate, tap, debug, output, pipe` | `PipedOperator<T,U>` | Linear operators |
| @tanstack/db-ivm | `join, innerJoin, leftJoin, rightJoin, fullJoin, antiJoin, JoinOperator` | `(other, type?) => PipedOperator` | Joins |
| @tanstack/db-ivm | `reduce, count, distinct, groupBy, groupByOperators` (`sum, count, avg, min, max, median, mode`) | operators | Aggregation |
| @tanstack/db-ivm | `topK, topKWithIndex, topKWithFractionalIndex, groupedTopKWithFractionalIndex, orderBy, orderByWithIndex, orderByWithFractionalIndex, orderByWithFractionalIndexBase, groupedOrderByWithFractionalIndex` | operators | Ordering and limits |
| @tanstack/db-ivm | `keyBy, unkey, rekey, filterBy` | operators | Keying |
| @tanstack/db-ivm | `compareKeys`, `serializeValue`, `registerOpaqueHash` | utilities | Hashing and comparison |
| @tanstack/react-db | `useLiveQuery` | `(queryFn \| config \| collection, deps?) => { state, data, collection, status, isLoading, isReady, isIdle, isError, isCleanedUp, isEnabled }` | React live query |
| @tanstack/react-db | `useLiveSuspenseQuery` | same inputs; suspends until ready | Suspense live query |
| @tanstack/react-db | `useLiveInfiniteQuery` | `(queryFn \| collection, { pageSize?, initialPageParam?, queryKey?, client? }, deps?)` | Windowed pagination |
| @tanstack/react-db | `useLiveQueryEffect` | `(config: EffectConfig, deps?) => void` | `createEffect` in React |
| @tanstack/react-db | `usePacedMutations` | `(config: PacedMutationsConfig) => (vars) => Transaction` | Paced mutations hook |
| @tanstack/react-db | `DbProvider`, `useDbClient`, `useOptionalDbClient` | `<DbProvider client={DbClient}>` | DbClient context |
| @tanstack/react-db | `HydrationBoundary` | `({ state, children })` | SSR hydration |
| @tanstack/react-db | `export * from '@tanstack/db'` | re-export | Whole core surface |
| @tanstack/vue-db | `useLiveQuery`, `useLiveInfiniteQuery` (+ return types) | `(queryFn, deps?: Array<MaybeRefOrGetter>) => refs` | Vue composables; core re-exported |
| @tanstack/solid-db | `useLiveQuery` | `(queryFn) => Accessor<data> & { state, status, ... }` | Solid; core re-exported |
| @tanstack/svelte-db | `useLiveQuery`, `useLiveInfiniteQuery`, `DbProvider`, `useDbClient`, `useOptionalDbClient` | `(queryFn, deps?: Array<() => unknown>)` | Svelte runes; core re-exported |
| @tanstack/angular-db | `injectLiveQuery` | `(queryFn \| { params, query } \| config \| collection) => { state, data, collection, status, isLoading, ... : Signal }` | Angular signals; core re-exported |
| @tanstack/query-db-collection | `queryCollectionOptions` | `(config: QueryCollectionConfig) => CollectionConfig & { utils: QueryCollectionUtils }` | TanStack Query–backed collection |
| @tanstack/query-db-collection | `QueryCollectionUtils` (type) | `{ refetch, writeInsert, writeUpdate, writeDelete, writeUpsert, writeBatch, lastError, isError, errorCount, clearError }` | Direct writes and refetch |
| @tanstack/query-db-collection | `createCursorPager` | `(opts: CursorPagerOptions) => CursorPager` | Cursor pagination helper |
| @tanstack/query-db-collection | `QueryCollectionMeta`, `SyncOperation` | types | `meta.loadSubsetOptions` |
| @tanstack/query-db-collection | errors: `QueryCollectionError, QueryKeyRequiredError, QueryFnRequiredError, QueryClientRequiredError, GetKeyRequiredError, InitialDataInOnDemandModeError, SyncNotInitializedError, InvalidItemStructureError, ItemNotFoundError, DuplicateKeyInBatchError, UpdateOperationItemNotFoundError, DeleteOperationItemNotFoundError, InvalidSyncOperationError, UnknownOperationTypeError, MissingKeyFieldError` | classes | Errors |
| @tanstack/query-db-collection | expression helpers re-exported from db | functions | Backend predicate parsing |
| @tanstack/electric-db-collection | `electricCollectionOptions` | `(config: ElectricCollectionConfig) => CollectionConfig & { utils: ElectricCollectionUtils }` | Electric shape-backed collection |
| @tanstack/electric-db-collection | `ElectricCollectionUtils` (type) | `{ awaitTxId(txid: number, timeout?=15000): Promise<boolean>; awaitMatch(fn, timeout?): Promise<boolean> }` | Wait for the server echo |
| @tanstack/electric-db-collection | `isChangeMessage`, `isControlMessage` | guards | Shape message guards |
| @tanstack/electric-db-collection | `Txid`, `AwaitTxIdFn`, `ElectricCollectionConfig` | types | Types |
| @tanstack/electric-db-collection | `ElectricDBCollectionError, ExpectedNumberInAwaitTxIdError, TimeoutWaitingForTxIdError, TimeoutWaitingForMatchError, StreamAbortedError` | classes | Errors |
| @tanstack/powersync-db-collection | `powerSyncCollectionOptions` | `(config: PowerSyncCollectionConfig<TTable>) => CollectionConfig & { utils: { getMeta } }` | PowerSync SQLite table as a collection |
| @tanstack/powersync-db-collection | `PowerSyncTransactor` | `class { constructor({ database }); applyTransaction(tx) }` | Write a TanStack transaction into PowerSync SQLite, for custom `mutationFn` |
| @tanstack/powersync-db-collection | `compileSQLite`, `SQLiteCompiledQuery`, `CompileSQLiteOptions` | `(opts: LoadSubsetOptions, ...) => SQLiteCompiledQuery` | Predicate to SQLite |
| @tanstack/powersync-db-collection | definitions: `PowerSyncCollectionConfig, PowerSyncCollectionUtils, PowerSyncCollectionMeta, SerializerConfig, CustomSQLiteSerializer, EagerSyncHooks, OnDemandSyncHooks, DEFAULT_BATCH_SIZE, InferPowerSyncOutputType, OptionalExtractedTable` | types and constants | Configuration |
| @tanstack/rxdb-db-collection | `rxdbCollectionOptions` | `(config: RxDBCollectionConfig) => CollectionConfig` | RxDB-backed collection |
| @tanstack/rxdb-db-collection | `OPEN_RXDB_SUBSCRIPTIONS`, `stripRxdbFields` | WeakMap; `(obj) => obj` | Helpers |
| @tanstack/trailbase-db-collection | `trailBaseCollectionOptions` | `(config: TrailBaseCollectionConfig) => CollectionConfig & { utils: { cancel } }` | TrailBase record-API collection |
| @tanstack/trailbase-db-collection | `TrailBaseDBCollectionError, TimeoutWaitingForIdsError, ExpectedInsertTypeError, ExpectedUpdateTypeError, ExpectedDeleteTypeError` | classes | Errors |
| @tanstack/offline-transactions | `startOfflineExecutor`, `OfflineExecutor` | `(config: OfflineConfig) => OfflineExecutor` with `createOfflineTransaction, createOfflineAction, waitForInit, peekOutbox, removeFromOutbox, clearOutbox, getPendingCount, getRunningCount, isOnline, dispose, mode, storageDiagnostic` | Durable outbox |
| @tanstack/offline-transactions | `NonRetriableError` | `class extends Error` (not the db one) | Stop retries |
| @tanstack/offline-transactions | `IndexedDBAdapter`, `LocalStorageAdapter` | `StorageAdapter` implementations | Outbox storage |
| @tanstack/offline-transactions | `DefaultRetryPolicy`, `BackoffCalculator` | classes | Retry math (not injectable) |
| @tanstack/offline-transactions | `WebLocksLeader`, `BroadcastChannelLeader` | `LeaderElection` implementations | Leader tab |
| @tanstack/offline-transactions | `WebOnlineDetector`, `DefaultOnlineDetector` | `OnlineDetector` | Connectivity |
| @tanstack/offline-transactions | `OfflineTransactionAPI`, `createOfflineAction` | low-level API | Wrappers |
| @tanstack/offline-transactions | `OutboxManager`, `TransactionSerializer`, `KeyScheduler`, `TransactionExecutor` | classes | Internals exported |
| @tanstack/offline-transactions | types: `OfflineTransaction, OfflineConfig, OfflineMode, StorageAdapter, StorageDiagnostic(Code), RetryPolicy, LeaderElection, OnlineDetector, CreateOfflineTransactionOptions, CreateOfflineActionOptions, SerializedError, SerializedMutation` | types | Types |
| @tanstack/offline-transactions/react-native | same as root, plus `ReactNativeOnlineDetector`; `OfflineExecutor`/`startOfflineExecutor` defaulting to it | subpath export | React Native |
| @tanstack/db-sqlite-persistence-core | `persistedCollectionOptions` | `(options: PersistedSyncWrappedOptions \| PersistedLocalOnlyOptions) => CollectionConfig & { persistence, utils }` | SQLite persistence wrapper (`sync-present`/`sync-absent`) |
| @tanstack/db-sqlite-persistence-core | `SQLiteCorePersistenceAdapter`, `createSQLiteCorePersistenceAdapter` | `(opts: { driver, schemaVersion?, schemaMismatchPolicy?, ... }) => PersistenceAdapter` | Driver-agnostic adapter |
| @tanstack/db-sqlite-persistence-core | `SingleProcessCoordinator`, `validatePersistedCollectionCoordinator` | coordinator | Single-process coordination |
| @tanstack/db-sqlite-persistence-core/broadcast-coordinator | `BroadcastCollectionCoordinator` | `class` (marked internal) | Multi-tab leader, RPC, heartbeat |
| @tanstack/db-sqlite-persistence-core | `encodePersistedStorageKey`, `decodePersistedStorageKey`, `createPersistedTableName` | functions | Key and table naming |
| @tanstack/db-sqlite-persistence-core | `toTransportedLoadSubsetOptions`, `toProcessLocalLoadSubsetOptions`, `RemoteSubsetWireValueError` | wire helpers | Cross-process `loadSubset` |
| @tanstack/db-sqlite-persistence-core | `DEFAULT_APPLIED_TX_PRUNE_MAX_ROWS` (1000), `DEFAULT_APPLIED_TX_PRUNE_MAX_AGE_SECONDS` (86400) | constants | Replay-log pruning |
| @tanstack/db-sqlite-persistence-core | errors: `PersistedCollectionCoreError, InvalidPersistedCollectionConfigError, InvalidSyncConfigError, InvalidPersistedCollectionCoordinatorError, InvalidPersistenceAdapterError, PersistedCollectionDurabilityError, IndeterminateCommitError, DuplicateRemoteSubsetOwnerError, RetryableRemoteSubsetAcquisitionError, InvalidPersistedStorageKeyError, InvalidPersistedStorageKeyEncodingError, PersistenceUnavailableError, toPersistedCollectionDurabilityError` | classes | Errors |
| @tanstack/db-sqlite-persistence-core | protocol types: `PersistenceAdapter, SQLiteDriver, PersistedCollectionCoordinator, PersistedTx, TxCommitted, LeaderHeartbeat, ApplyLocalMutationsRequest/Response, ApplyCommittedTxRequest/Response, PullSinceRequest/Response, ...` | types | Coordination protocol |
| @tanstack/browser-db-sqlite-persistence | `createBrowserWASQLitePersistence`, `openBrowserWASQLiteOPFSDatabase`, `BrowserCollectionCoordinator`, plus core re-exports | factories | wa-sqlite on OPFS |
| @tanstack/capacitor-db-sqlite-persistence | `createCapacitorSQLitePersistence` (+ `./capacitor` subpath), core re-exports | factory | Capacitor SQLite |
| @tanstack/cloudflare-durable-objects-db-sqlite-persistence | `createCloudflareDOSQLitePersistence`, core re-exports | factory | Durable Object storage |
| @tanstack/electron-db-sqlite-persistence | `exposeElectronSQLitePersistence` (`./main`), `createElectronSQLitePersistence` (`./renderer`), `ElectronCollectionCoordinator`, core re-exports | factories | Main-process SQLite over IPC |
| @tanstack/expo-db-sqlite-persistence | `createExpoSQLitePersistence` (+ `./expo-sqlite-driver`), core re-exports | factory | expo-sqlite |
| @tanstack/node-db-sqlite-persistence | `createNodeSQLitePersistence`, `persistedCollectionOptions`, prune constants | factory | better-sqlite3 |
| @tanstack/react-native-db-sqlite-persistence | `createReactNativeSQLitePersistence` (+ `./react-native`), core re-exports | factory | op-sqlite |
| @tanstack/tauri-db-sqlite-persistence | `createTauriSQLitePersistence` (+ `./tauri`), core re-exports | factory | Tauri SQL |
| @tanstack/db-collection-e2e (private) | `create*TestSuite` (9), `waitFor`, `waitForQueryData`, `waitForCollectionSize`, assertions, fixtures | test functions | Shared adapter conformance suites |
| @tanstack/react-router-with-db | `routerWithDbClient`, `DehydratedRouterDbState`, `ValidateRouter` | `(router, dbClient: DbClient, additionalOptions?) => TRouter` (`packages/react-router-with-db/src/index.tsx:22-26`) | Wires `DbClient` dehydrate/hydrate into TanStack Router SSR |

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

TanStack DB is a **client overlay engine**. It has no authority, no log and no transport. What it does well is local reactivity and holding optimistic state against an external authority. Its offline story is weak: one FIFO lane, infinite retries, a frozen sync gate, and silent permanent failures.

### Steal

1. **Store synced data and the optimistic overlay separately; recompute instead of inverting** (sections 5, 7.5).
   - Model: `syncedData` plus `optimisticUpserts/Deletes`, recomputed from the set of live transactions.
   - Rollback becomes "drop the transaction and recompute". There is no undo code to get wrong.
   - For syncmesh: keep server-confirmed mesh state apart from local, unacknowledged procedure results. Rejection (a throw before the mesh tx) is then just removing that intent.
2. **Hold optimism until the authority's echo is observed, and publish evidence before applying** (section 7.5, `electric.ts:2425-2443`).
   - The `awaitTxId` pattern maps directly onto syncmesh.
   - The oRPC handler returns the mesh tx id. The client resolves the write only when that tx appears in its replicated log, whether it came from the server or relayed by a peer.
   - Publish "seen" evidence ahead of the parked apply so the write cannot deadlock against its own acknowledgement.
3. **Per-key merge table inside one transaction** (section 6, `transactions.ts:173-262`). It cuts traffic on BLE and its truth table is simple to test.
4. **A narrow sync-source contract** (section 9). `begin/write/commit(receipt, abortSignal)/truncate/markReady/markError` plus atomic row and collection metadata is a clean seam between a mesh replicator and a local store. `truncate` re-applies the optimistic snapshot on top of the new base.
5. **Per-row `$synced` and `$origin` virtual props** (section 5) make "pending/confirmed" UI cheap.
6. **D2 / db-ivm for live queries** (section 5). This is incremental view maintenance with multiset diffs and joins, and it is engine-agnostic. It is worth evaluating instead of hand-written query invalidation.
7. **A persisted idempotency key reused across retries** (section 7.7), plus `IndeterminateCommitError` for writes that cross a leader change (section 7.8). Both map to syncmesh's server dedup and its relay/leader changes.
8. **One shared conformance suite run against every adapter** (section 15). Use the same idea for BLE, LAN and server transports.

### Avoid

1. **Treating a timeout as a rejection** (section 7.3). Rollback after `awaitTxId` times out shows a write the server committed as failed, then resurrects it. Syncmesh needs distinct outcomes: `rejected` (the handler threw), `pending` (not yet seen) and `confirmed`.
2. **A cascade that skips in-flight work** (section 7.5). A dependent write computed from a rolled-back value survives if it is already persisting, and secondary rejections carry `undefined`. Track causal dependencies explicitly and fail dependants with a typed `DependencyRejected` error.
3. **Freezing all incoming sync while any local write is pending** (sections 7.5, 7.7). This is fine online. Offline it stalls peer and server updates for as long as the outbox waits. Syncmesh must keep applying mesh state underneath pending intents.
4. **Whole-row optimistic snapshots that hide concurrent remote field edits** (section 8). Prefer field-level or rebased intents.
5. **A single FIFO lane with head-of-line blocking and infinite retries**, where `maxConcurrency` is never read and `RetryPolicy` cannot be injected (section 7.7). Use per-key or causal lanes, an injectable policy, and a hard stop.
6. **Classifying errors by message substring, with two `NonRetriableError` classes** (section 7.7). Reject reasons must be typed values that cross the oRPC boundary.
7. **Silent permanent failure.** There is no hook, only `console.warn`, and restored transactions have no caller (section 7.7). Persist rejections as first-class records that the UI can show.
8. **Wall-clock `createdAt` ordering for the outbox** (section 7.7). Use a monotonic local sequence or HLC.
9. **Leader election that never fails over** (section 7.7, UNVERIFIED at runtime). Use queued lock requests.

### Open questions

1. **Echo correlation (section 7.5).** Should syncmesh resolve a write on any peer relaying the confirmed tx, or only on direct server acknowledgement? Electric correlates on Postgres txid, which syncmesh does not have, so it needs its own tx id that is preserved across relays.
2. **Restored intents and cascades (section 7.7).** TanStack restores optimistic state after restart as never-committing `pending` transactions, which cascades can wipe. How should syncmesh represent restored intents so that peer-originated conflicts do not erase them while their procedure call is still queued?
3. **On-demand partial sync over BLE (section 5).** TanStack pushes predicates into `loadSubset` from the client. Over BLE, should a peer serve subsets, or only the server? And how is authorization enforced on predicates a peer supplied (section 4)?
4. **Schema evolution for queued intents (section 2).** TanStack has none for outbox payloads. Should syncmesh version procedure inputs in the outbox and reject on mismatch at the server?
