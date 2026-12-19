# Assignment 1: TanStack DB source investigation

Research date: 2026-09-06. Findings describe released source, not a Syncmesh implementation.

## Version and scope

The npm registry's `latest` tag resolves to **@tanstack/db 0.8.7**, published 2026-08-31. Companion packages: **@tanstack/react-db 0.3.7**, **@tanstack/offline-transactions 1.0.53**, **@tanstack/query-db-collection 1.2.12**, **@tanstack/db-sqlite-persistence-core 0.2.20**. These packages have separate version numbers; “TanStack DB latest” is not a shared monorepo version.

The existing reference checkout was from June. A fresh repository is now local at `/Users/jeffersonchukwuka/Developer/playground/syncmesh/.research-sources/2026-09-06/tanstack-db`, pinned to tag `@tanstack/db@0.8.7`, commit `613807d753dac30607fd21197d952bb10b6dd597`. No dependencies were installed or application lockfiles changed. Raw registry versions, timestamps, tarballs and integrity values are in [versions.json](versions.json).

The investigation covers collection configuration, client ownership, keys, query construction, transactions, sync adapter seams, SQLite persistence, offline execution, React, errors, and selected tests. It is a public architecture/API inventory, not a proof of every internal implementation or a runtime benchmark. Tests were read, not executed.

## Main finding

**TanStack DB already has `DbClient`, reusable collection descriptors, framework providers, stable query identities, and local live-query observers.** We should stop inventing those patterns without comparing the actual current implementation. It is useful as an optional reactive projection layer or source of API patterns. It is not a drop-in replacement for Syncmesh's signed event log, scope authorization, private authority review or durable recovery semantics.

## 1. Construction and ownership

The current class is `new DbClient(options)`. `DbClientOptions` is a generic dependency record, not a rich typed list of database settings. `getDependency()` and `requireDependency()` resolve supplied dependencies. Relevant methods are `collection()`, `createTransaction()`, `preloadLiveQuery()`, `dehydrate()`, `hydrate()`, `applyCollectionChunk()`, `subscribe()` and `cleanup()`; `activeTransaction` exposes current transaction scope.

`collectionOptions()` creates a reusable descriptor; `client.collection(descriptor)` materializes the actual runtime collection. Descriptors require an explicit nonempty `id`. A factory can create fresh adapter state for each client. Reusing a concrete stateful configuration across clients is rejected unless it provides a materialization factory. `withCollectionConfigFactory()` supplies that adapter seam.

**Adopt:** stable MeshClient ownership, portable schema descriptors separate from live instances, deterministic cleanup, and fresh per-client adapter state. Avoid a module-global collection carrying one user's state into another request. Do not copy an untyped dependency bag as the primary Syncmesh constructor.

Source: [client.ts](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/db/src/client.ts).

## 2. Collection configuration keys

The full core `BaseCollectionConfig` field inventory at this version is:

| Key | Actual role | Syncmesh treatment |
| --- | --- | --- |
| `id` | Collection identity; optional on direct config, required for reusable descriptors | Derive from stable schema/table identity plus runtime scope binding; do not use a random default for persisted data |
| `schema` | Standard Schema input/output validation | Reuse standard validation; derive supported fields from ORM |
| `getKey` | Extracts a string/number row key | Derive from ORM key mapping; does not generate IDs |
| `gcTime` | Lifecycle GC after inactivity | Observer/cache cleanup only; never pending-event retention |
| `startSync` | Start immediately or lazily | Keep local boot separate from network availability |
| `autoIndex` | `off` or `eager` | Optional optimization, not a permission setting |
| `defaultIndexType` | Index implementation | Internal adapter concern initially |
| `compare` | Collection ordering comparator | Useful UI ordering; not canonical replicated merge ordering |
| `syncMode` | `eager` or `on-demand` | Adapt as interest/loading policy within an already authorized scope |
| `onInsert` | Mutation persistence callback | Adapt to durable commands; avoid duplicating business logic per transport |
| `onUpdate` | Mutation persistence callback | Same |
| `onDelete` | Mutation persistence callback | Same; retain tombstone semantics |
| `defaultStringCollation` | Ordering/equality collation behavior | Important for SQLite/Postgres query parity; define a portable subset |
| `utils` | Typed adapter-specific utilities | Useful escape hatch, but keep common guarantees on the core API |

`CollectionConfig` adds required `sync`. Single-result configurations add `singleResult: true` where supported.

**Do not make applications re-enter all of this.** `drizzleTable(products, { partition, allow, ... })` should derive schema and key information. Only sync-specific choices belong in application configuration.

Source: [types.ts](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/db/src/types.ts).

## 3. Collection methods and lifecycle

Relevant public collection families:

- Data: `get`, `has`, `size`, iteration, `forEach`, `map`, `state`, `toArray`, `stateWhenReady`, `toArrayWhenReady`, `getKeyFromItem`.
- Writes: `insert`, `update`, `delete`; update uses a draft callback. Returned transactions describe persistence progress.
- Loading/lifetime: `status`, `subscriberCount`, `onFirstReady`, `isReady`, `isLoadingSubset`, `startSyncImmediate`, `preload`, `cleanup`.
- Reactive changes: `currentStateAsChanges`, `subscribeChanges`, `on`, `once`, `off`, `waitFor`.
- Indexes: `createIndex`, `removeIndex`, `getIndexMetadata`, `indexes`.

Collection statuses are `idle`, `loading`, `initialCommit`, `ready`, `error`, `cleaned-up`. Subscription status separately distinguishes `ready` and `loadingSubset`. This separation is useful: an additional query subset failing should not make already-loaded data disappear.

**Adapt:** query availability and coverage as separate state; initial-load failures versus later subset errors; useful data remains visible during incremental loading failure. Do not describe “ready” as proof all peers or authority are caught up.

Source: [collection/index.ts](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/db/src/collection/index.ts), [error-handling guide](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/docs/guides/error-handling.md).

## 4. Keys: four concepts to keep separate

| Key | TanStack mechanism | Syncmesh requirement |
| --- | --- | --- |
| Collection identity | Explicit descriptor `id` | Namespace by app/schema + authorized scope; a table name alone is insufficient |
| Row identity | `getKey(row)` | Stable row ID, preserved across peers; explicit composite/legacy key mapping |
| Query identity | `queryKey`, or structured IR-derived identity | Include scope, actor/policy version, schema version, input and execution binding; never session secrets |
| Mutation identity | Transaction `id`, mutation IDs, offline `idempotencyKey` | Durable operation IDs independent of rows and network attempts |

`getLiveQueryHash()` uses an explicit nonempty `queryKey` when provided, collection identity for a collection input, otherwise a derived identity. Closure-sensitive/opaque queries need explicit keys. Current React code deprecates dependency-array forms and warns that unhashable queries without explicit keys will throw in 1.0. Do not design a new hook API around the deprecated array form.

The UUID helper prefers `crypto.randomUUID()` and falls back to `crypto.getRandomValues()`; it throws without secure randomness. This is a good portability pattern. It does not solve server-generated IDs or cloned writer identity.

Sources: [live-query-options.ts](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/db/src/live-query-options.ts), [useLiveQuery.ts](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/react-db/src/useLiveQuery.ts), [uuid.ts](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/db/src/utils/uuid.ts).

## 5. Query builder and result APIs

Builder operations include `from`, `unionAll`, `join`, `leftJoin`, `rightJoin`, `innerJoin`, `fullJoin`, `where`, `having`, `select`, `orderBy`, `groupBy`, `limit`, `offset`, `distinct`, `findOne`, and the `fn` expression surface.

Expression exports include `eq`, `gt`, `gte`, `lt`, `lte`, `and`, `or`, `not`, `inArray`, `like`, `ilike`, `isUndefined`, `isNull`; strings `upper`, `lower`, `length`, `concat`; `coalesce`, `caseWhen`; arithmetic `add`, `subtract`, `multiply`, `divide`; aggregates `count`, `avg`, `sum`, `min`, `max`; nested materialization helpers `toArray`, `materialize`.

Construction/execution exports: `createLiveQueryCollection`, `liveQueryCollectionOptions`, `queryOnce`, `liveQueryOptions`, observers/adapters, and inspectable query IR. `LiveQueryCollectionConfig` includes `id`, `query`, `getKey`, `schema`, `onInsert`, `onUpdate`, `onDelete`, `startSync`, `gcTime`, `singleResult`, `defaultStringCollation`; options can add `queryKey`. Window utilities include `setWindow`, `getWindow`, `lastSubsetError`, `getRunCount`.

**Adopt:** inspectable query structure, typed result shapes, subscriptions, one-shot/live parity, windowing and subset error isolation. **Do not replace the user's Drizzle API with a mandatory second query language.** A compiler or optional TanStack collection integration must sit behind the familiar ORM surface. Authorization must filter each source before joins/aggregates; a UI query expression is not security enforcement.

Sources: [query/index.ts](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/db/src/query/index.ts), [builder](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/db/src/query/builder/index.ts), [live configuration](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/db/src/query/live/types.ts).

## 6. Transaction and optimistic-action APIs

`createTransaction({ id?, autoCommit?, mutationFn, metadata? })` groups writes. A transaction exposes `id`, `state`, `mutations`, `isPersisted.promise`, `autoCommit`, timestamps/sequence, metadata and error; methods include `mutate`, `commit`, `rollback`.

`PendingMutation` records `mutationId`, `original`, `modified`, `changes`, `globalKey`, `key`, `type`, `metadata`, `syncMetadata`, `optimistic`, `createdAt`, `updatedAt`, and its collection. `OperationConfig`/`InsertConfig` include `metadata` and `optimistic`. Optimistic actions have `onMutate` and `mutationFn`; paced mutations add a `strategy` and metadata.

Important differences:

1. `transaction.mutate(callback)` captures only the synchronous callback duration. Collection operations after an `await` are not automatically part of that scope. Syncmesh's async multi-table ORM transaction cannot be implemented by simply wrapping its handler in this method.
2. `isPersisted.promise` settles based on the configured mutation function. It does not independently establish fsync, peer custody, or authority acceptance.
3. Failure rolls back optimistic state and may cascade to conflicting transactions. That is different from retaining an offline product for correction after authority rejection.

**Adapt:** stable transaction handles, mutation diffs, metadata and clear state. **Reject as default:** rollback-as-the-entire-recovery-story. Syncmesh must retain original intent and dependency records, even if its visible accepted projection changes.

Sources: [transactions.ts](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/db/src/transactions.ts), [optimistic-action.ts](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/db/src/optimistic-action.ts).

## 7. Sync adapter protocol: exact useful keys

The sync callback receives `collection`, `begin`, `write`, `commit`, `markReady`, `markError`, `truncate`, optional `metadata`. Its returned configuration can supply `cleanup`, `loadSubset`, `unloadSubset`.

Outer sync options: `getSyncMetadata`, `exportSyncMeta`, `importSyncMeta`, `mergeSyncMeta`, `rowUpdateMode: 'partial' | 'full'`.

`LoadSubsetOptions`: `where`, `orderBy`, `limit`, `cursor`, `offset`, `signal`, `subscription`. Cursor expressions include `whereFrom`, `whereCurrent`, `lastKey`. Per-row metadata supports get/set/delete; collection metadata adds prefix listing.

The `commit()` result is a **SyncAppliedReceipt**: immediate `true` or a promise resolving once changes are visible in the collection. Cancellation before application can reject it; cancellation after visibility cannot undo it.

**Adopt:** explicit boundaries for publishing a batch, metadata restoration and subset requests. **Do not rename this receipt to durable or accepted:** its guarantee is collection visibility. A Syncmesh-to-TanStack adapter should publish only after the underlying durable state transaction commits and must preserve cross-table notification consistency.

Source: [SyncConfig and receipts](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/db/src/types.ts).

## 8. Persistence and offline execution are separate packages

SQLite persistence has adapter methods `loadSubset`, `applyCommittedTx`, `loadCollectionMetadata`, `scanRows`, `ensureIndex`, `markIndexRemoved`, `getStreamPosition`. Driver methods include `exec`, `query`, `run`, `transaction`, `transactionWithDriver`. Coordination includes node identity, leader terms, sequence and row-version tracking, subset RPC, mutation forwarding, indexes and `pullSince` recovery. Platform adapters exist for browser, Node, Expo, React Native, Electron, Tauri, Capacitor and Cloudflare Durable Objects.

This is valuable prior art for local persistence and multi-tab coordination. It does not establish an authenticated multi-device authority protocol or event-sourced private business rules.

Offline execution configuration fields:

`collections`, `mutationFns`, `storage`, `maxConcurrency`, `jitter`, `beforeRetry`, `onUnknownMutationFn`, `onLeadershipChange`, `onStorageFailure`, `leaderElection`, `onlineDetector`.

Serialized transactions include `id`, `mutationFnName`, `mutations`, `keys`, `idempotencyKey`, `createdAt`, `retryCount`, `nextAttemptAt`, `lastError`, `metadata`, `spanContext`, `version`. `CreateOfflineTransactionOptions` has `id`, `mutationFnName`, `autoCommit`, `idempotencyKey`, `metadata`. Offline action options have `mutationFnName`, `onMutate`.

**Strong patterns to adapt:** named functions for restart restoration, versioned records, per-key scheduling, idempotency, persistent retry state, leader coordination and pluggable connectivity detection. For Syncmesh, connectivity means an authorized route to the needed service, not only browser online state.

**Critical mismatch:** unknown mutation functions produce `NonRetriableError`. The permanent-failure path removes the transaction from the outbox. Storage failure can switch the executor to online-only mode. These are verified code paths, not hypothetical concerns. Syncmesh should retain incompatible/failed work in a durable recoverable state and explicitly report inability to guarantee local durability.

The generic offline storage interface is get/set/delete/keys/clear. By itself, that does not prove atomicity with product rows and the Syncmesh event log. Do not combine unrelated storage adapters and claim one atomic local commit.

Sources: [persistence core](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/db-sqlite-persistence-core/src/persisted.ts), [offline types](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/offline-transactions/src/types.ts), [executor](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/offline-transactions/src/executor/TransactionExecutor.ts), [storage fallback](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/offline-transactions/src/OfflineExecutor.ts).

## 9. Virtual row properties and errors

Virtual properties are `$synced`, `$origin`, `$key`, `$collectionId`. `$synced` explicitly means **no pending local optimistic mutation**, not proof of backend upload, readback or acceptance. `$origin` is the current client's perspective. These fields are queryable and appear when rows are spread, so an API serializer needs explicit output schemas to avoid unintentionally exposing internal metadata.

Error patterns worth adapting: typed schema issues with paths, duplicate key versus missing handler versus transaction failure, initial snapshot errors distinct from incremental subset errors, and retaining the last successful subset when a new load fails. The source guide explicitly states ordinary sync-layer data is assumed valid rather than validated by the client-mutation schema path. Syncmesh cannot trust peer input this way: validate original wire bytes, signature, schema and authorization before publication.

Source: [virtual-props.ts](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/db/src/virtual-props.ts), [errors.ts](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/db/src/errors.ts), [error guide](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/docs/guides/error-handling.md).

## 10. React, effects, SSR and Query integration

React exports include `DbProvider`, `HydrationBoundary`, `useLiveQuery`, `useLiveSuspenseQuery`, `useLiveInfiniteQuery`, `useLiveQueryEffect`, `usePacedMutations`, and core DB exports. Provider/client ownership, hydration and live observers are stronger candidates than inventing a new family of vaguely named hooks. The report does not freeze Syncmesh hook names.

`createEffect` accepts `id`, `query`, `onEnter`, `onUpdate`, `onExit`, `onBatch`, `onError`, `onSourceError`, `skipInitial`. Effects are useful reactive UI/local computation tools, not a transactional external-effect outbox. Do not send payments from a query effect that can re-enter after hydration.

Query collection configuration adds `queryKey`, `queryFn`, `select`, `queryClient`, `enabled`, `refetchInterval`, `retry`, `retryDelay`, `staleTime`, `gcTime`, `refetchOnWindowFocus`, `refetchOnReconnect`, `refetchOnMount`, `networkMode`, `initialData`, `initialDataUpdatedAt`, `persistedGcTime`, `meta`, in addition to collection fields. Utilities include `refetch`, `writeInsert`, `writeUpdate`, `writeDelete`, `writeUpsert`, `writeBatch`, `lastError`, `isError`, `errorCount`, `isFetching`, `isRefetching`, `isLoading`, `dataUpdatedAt`, `fetchStatus`, `clearError`.

These are useful for HTTP-backed collections. A mesh already has a streaming local source; do not wrap it in periodic HTTP polling or let an unscoped cache cross account boundaries. If TanStack DB is adopted, prefer a dedicated Syncmesh collection adapter fed by committed events. Retain ORM-first access; the collection layer can be optional.

Sources: [React exports](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/react-db/src/index.ts), [query collection](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/query-db-collection/src/query.ts), [effects](https://github.com/TanStack/db/blob/613807d753dac30607fd21197d952bb10b6dd597/packages/db/src/query/effect.ts).

## Recommendation

First adapt client ownership, descriptors, query keys, error isolation and observation APIs. Evaluate an optional TanStack DB projection adapter using a restart/rejection/multi-table consistency prototype. Keep Syncmesh as owner of the durable SQLite log, pending operations and acceptance decisions. Avoid running two independent optimistic/outbox systems over the same write. No evidence from this review justifies replacing the engine with TanStack DB or requiring users to replace their ORM.
