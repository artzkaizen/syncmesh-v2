# ElectricSQL (Electric sync engine) + TanStack DB electric collection

| | |
|---|---|
| Engine | ElectricSQL ("Electric") — Postgres read-path sync over HTTP; writes via TanStack DB `electric-db-collection` |
| Repo | https://github.com/electric-sql/electric |
| Commit | `236293974902a08990ffc9ece5ab6ce58d76cd84` |
| Clone root `[E]` | `/tmp/electric-20261005` |
| Versions | `@core/sync-service` 1.8.2 (`packages/sync-service/package.json:4`, read by `mix.exs:154-171`); `@electric-sql/client` 1.5.28; `@electric-sql/react` 1.0.57; `@electric-sql/experimental` 6.0.28; `@electric-sql/y-electric` 0.1.54 |
| Write-path repo | https://github.com/TanStack/db (local mirror) |
| Commit | `4c5a8de61843d6964a2580aded8a2d027b78e135` |
| Clone root `[T]` | `/Users/jeffersonchukwuka/Developer/kaitosec/.repos/tanstack-db` |
| Versions | `@tanstack/electric-db-collection` 0.4.10; `@tanstack/db` 0.9.2; `@tanstack/offline-transactions` 1.0.56 |

Path abbreviations used below (all relative to the named clone root):

- `SS/` = `[E] packages/sync-service/lib/electric/`
- `TC/` = `[E] packages/typescript-client/src/`
- `EX/` = `[E] examples/`
- `EDC/` = `[T] packages/electric-db-collection/src/`
- `DB/` = `[T] packages/db/src/`
- `OT/` = `[T] packages/offline-transactions/src/`

The single most important structural fact: **Electric is a read-path only engine.** The server has no
write endpoint (`SS/plug/router.ex:34-50` exposes only `GET/POST/DELETE/OPTIONS /v1/shape` and
`/v1/health`; `POST` is only for subset-query bodies, `SS/plug/serve_shape_plug.ex:225-281`). Writes go
to the application's own API, land in Postgres, and come back through logical replication. TanStack
DB supplies the optimistic layer and the "wait until my write is visible in the stream" handshake
(txid matching).

---

## 1. Topology and roles

- **Star, client/server, Postgres authoritative.** Postgres is the only source of truth; Electric is a
  read replica/cache that turns the WAL into per-shape HTTP logs.
- **Processes (server, one BEAM node per "stack"):**
  - `Electric.Postgres.ReplicationClient` — one logical replication connection using `pgoutput`
    (`SS/postgres/replication_client/connection_setup.ex:250` `"LOGICAL pgoutput NOEXPORT_SNAPSHOT"`,
    `:355` `START_REPLICATION SLOT … LOGICAL 0/0 (proto_version '1', publication_names '…')`). A
    Postgres advisory lock makes one Electric instance the active replicator
    (`connection_setup.ex:115` `SELECT pg_advisory_lock(hashtext(...))`).
  - `Electric.Replication.PublicationManager` — adds tables to the publication and sets
    `REPLICA IDENTITY FULL` on every table that backs a shape (`SS/postgres/configuration.ex:259-263`,
    `SS/replication/publication_manager/configurator.ex:1-12`).
  - `Electric.Replication.ShapeLogCollector` — receives transaction fragments, routes each change to
    affected shapes through a filter index (`SS/replication/shape_log_collector.ex:1-14`,
    `SS/shapes/filter.ex:185-215`), and tracks a global flush watermark (`FlushTracker`,
    `SS/replication/shape_log_collector/flush_tracker.ex:27-40`) that is reported back to Postgres
    as the confirmed-flush LSN (`SS/postgres/replication_client.ex:292,329`).
  - One `Electric.Shapes.Consumer` per shape — filters/projects changes and appends them to that
    shape's log (`SS/shapes/consumer.ex:619-711`).
  - `Electric.Plug.Router` / `ServeShapePlug` — HTTP API (Bandit/Plug) (`SS/plug/router.ex`).
  - `ExpiryManager` (evicts shapes over `max_shapes`, `SS/shape_cache/expiry_manager.ex:10-60`),
    `SchemaReconciler` (periodic schema diff, `SS/replication/schema_reconciler.ex:1-60`),
    `AdmissionControl` (`SS/admission_control.ex`).
- **Read-only/active split.** A request can be served in "read-only" mode from shared storage when
  this node is not the active replicator; creating a new shape waits for active mode
  (`SS/shapes/api.ex:333-339`, `:413-430`).
- **Clients:** `ShapeStream` (TS, `TC/client.ts:649`), `Shape` materializer (`TC/shape.ts:78`), React
  hooks, an Elixir client (`[E] packages/elixir-client/lib/electric/client.ex:278-653`, with an
  in-process `embedded/1` mode at `:327`), and TanStack DB's electric collection.
- **App backend is a required peer.** All writes and all authorization run in the user's server
  (proxy for reads, API for writes) — see `EX/tanstack-db-web-starter/src/routes/api/todos.ts:5-21`
  and `EX/tanstack-db-web-starter/src/lib/trpc/todos.ts`.

## 2. Data model and schema

- **Schema = Postgres DDL.** There is no Electric schema language. A shape names a root table plus an
  optional `where`, `columns`, `params`, `replica` (`SS/shapes/api/params.ex:148-164`). Shape
  validation loads column info from the Postgres catalogue via the inspector
  (`SS/shapes/shape.ex:230-281`).
- **Types.** Values travel as JSON text produced by Postgres; the server never re-encodes. The client
  parses by column type using the `electric-schema` header (`SS/shapes/api/response.ex:276-285`);
  default parsers cover `int2/int4/float4/float8 -> number`, `int8 -> bigint`, `bool`, `json/jsonb`
  (`TC/parser.ts:32-41`); everything else stays a string unless the user supplies `parser`.
  Column metadata types (`varchar`, `numeric`, `interval`, arrays via `dims`) are declared in
  `TC/types.ts:159-227`.
- **Ids.** Rows are keyed by the server-built key `"schema"."table"/"pk1"/"pk2"` with escaping
  (`SS/replication/changes.ex:375-414`). Primary keys are required in `columns`
  (`SS/shapes/shape.ex:457-480`); tables without a PK key on all columns sorted by name
  (`SS/replication/changes.ex:402-406`) and send the whole old row on delete (`SS/log_items.ex:171-173`). Id generation belongs to
  the app/Postgres; TanStack DB requires a `getKey` (`EX/tanstack-db-web-starter/src/lib/collections.ts:27`).
- **Relationships.** No relational model on the client. A shape is single-table; the `where` may contain
  subqueries (`x IN (SELECT …)`) which become dependent shapes (`SS/shapes/shape.ex:293-318`,
  `build_shape_dependencies` `:327`). Rows entering/leaving because a referenced row changed are
  signalled with `move-in`/`move-out` events and per-row `tags` (`TC/types.ts:50-72,130-146`,
  `SS/shapes/consumer/subqueries/move_broadcast.ex:13-48`).
- **Where-clause language.** A Postgres-dialect subset parsed and evaluated in Elixir
  (`SS/replication/eval/parser.ex`, 93 `defpostgres` built-ins in
  `SS/replication/eval/env/known_functions.ex`). Must return boolean
  (`SS/shapes/shape/validators.ex:31`).
- **Schema evolution.** There is no migration protocol. A DDL change arrives as a `Relation` message;
  every shape whose table OID/name changed, whose column count changed (for `SELECT *` shapes) or
  whose selected columns were altered is invalidated (`SS/shapes/shape.ex:980-1018`,
  `SS/shapes/filter.ex:199-202`). `SchemaReconciler` catches changes on idle tables every 60 s
  (`SS/replication/schema_reconciler.ex:21`). Invalidated shapes rotate their handle; clients get a
  409 `must-refetch` and re-download (`SS/shapes/api.ex:404-410`). `TRUNCATE` also rotates the shape
  (`SS/shapes/consumer.ex:1047-1056`, "very naive way to handle truncations").
  - Client on N+1 meeting data written on N: n/a in the engine; the client simply gets whatever columns
    exist. Old client meeting new columns: `SELECT *` shapes are refetched and gain the column; the
    client's type `T` is unchecked (**UNVERIFIED** that any client-side validation exists beyond
    TanStack DB's optional Standard Schema `schema`, `EDC/electric.ts:1129-1160`).

## 3. Identity and auth

- **Electric itself knows one credential: a shared API secret.** `?secret=` (or legacy `api_secret`) is
  compared to `ELECTRIC_SECRET` in a router plug (`SS/plug/router.ex:62-83`); mismatch is `401
  {"message":"Unauthorized - Invalid API secret"}`. Startup refuses to run without a secret unless
  `ELECTRIC_INSECURE=true` (`SS/config.ex:706-712`). No users, no JWT, no device identity.
- **End-user auth is the app's job, done in a proxy in front of Electric.** The proxy authenticates the
  session, then *rewrites* the shape so the user cannot widen it, and injects the secret server-side.
  Better Auth example (`EX/tanstack-db-web-starter/src/routes/api/todos.ts:5-21`):

  ```ts
  const session = await auth.api.getSession({ headers: request.headers })
  if (!session) return new Response(JSON.stringify({ error: `Unauthorized` }), { status: 401, … })
  const originUrl = prepareElectricUrl(request.url)
  originUrl.searchParams.set(`table`, `todos`)
  originUrl.searchParams.set(`where`, `$1 = ANY(user_ids)`)
  originUrl.searchParams.set(`params[1]`, session.user.id)
  return proxyElectricRequest(originUrl)
  ```

  `prepareElectricUrl` copies only `ELECTRIC_PROTOCOL_QUERY_PARAMS` from the client URL and adds
  `secret` (`EX/tanstack-db-web-starter/src/lib/electric-proxy.ts:21-40`; list in
  `TC/constants.ts:39-56`). The proxy sets `vary: cookie` so CDNs don't cross-serve
  (`electric-proxy.ts:52`). Better Auth config: `EX/tanstack-db-web-starter/src/lib/auth.ts:24-43`.
- **Gatekeeper pattern (JWT).** A gatekeeper API mints a JWT whose claims embed the allowed shape
  definition; an edge function verifies HS256 and checks the request's `table`/`where`/`columns`
  equal the signed ones (`EX/gatekeeper-auth/edge/index.ts:24-69`).
- **Token refresh.** Client headers/params may be functions resolved per request
  (`TC/client.ts:177-200` `ExternalHeadersRecord`, `resolveValue`). On a 401 the `onError` handler
  can return new headers and the stream resumes from its current offset
  (`TC/client.ts:840-916`; doc example `:510-521`).
- **Clerk / others.** No code in the repo — **UNVERIFIED**; the pattern is the same proxy.
- **Device identity / keys.** n/a — no device concept.

## 4. Permissions

- **Read permissions = which shape the proxy lets you request.** Declared in application code (any
  language) as a rewritten `where` + `params`. Evaluation model is *query rewrite*: the shape's
  `where` is applied by Postgres for the snapshot (`SS/shapes/querying.ex:117-140`) and by Electric's
  evaluator for each replicated change (`SS/shapes/shape.ex:668-778`, `WhereClause.includes_record?`).
- **Column permissions:** `columns` limits selected columns (PKs mandatory, generated columns
  rejected unless supported, `SS/shapes/shape.ex:444-520`); `queryable_columns` limits which
  columns subset queries may reference (`SS/shapes/shape.ex:526-555`).
- **Enforcement point:** the proxy (authN + shape rewrite) and Electric (evaluation). Electric
  trusts whoever holds the secret completely.
- **Default:** with a secret, deny (401); in insecure mode, allow everything
  (`SS/plug/router.ex:65-67`).
- **Write permissions:** not Electric's concern. The app API enforces them, e.g.
  `where(and(eq(todosTable.id, input.id), arrayContains(todosTable.user_ids, [ctx.session.user.id])))`
  and `throw new TRPCError({ code: 'NOT_FOUND' })` when 0 rows
  (`EX/tanstack-db-web-starter/src/lib/trpc/todos.ts:30-46`). Read/write asymmetry is total: two
  separate codebases enforce them.
- **Rule context variables / reusable blocks:** n/a — no rule language; whatever the proxy has
  (session) becomes positional `params` (`SS/shapes/api/params.ex:43-89`,
  `SS/shapes/shape/validators.ex:2-9`).

## 5. Reads and lookups

- **Query API.** A shape = `table` + `where` + `columns` + `params` + `replica` + `log`
  (`TC/client.ts:113-151`, `:300-555`):

  ```ts
  const stream = new ShapeStream({ url: `http://localhost:3000/v1/shape`, params: { table: `items` } })
  const shape = new Shape(stream)
  shape.subscribe(({ rows }) => { … })
  ```

  (`TC/shape.ts:50-75` doc). React: `useShape(options, selector)` (`[E] packages/react-hooks/src/react-hooks.tsx:164`).
- **Lookup by id / unique key:** no server API; filter in `where` (`id = $1`) or look up in the client
  map (`Shape.currentValue: Map<key,row>`, `TC/shape.ts:131`).
- **Joins:** none server-side except subquery-based membership. Client-side joins come from TanStack
  DB live queries over several collections (`[T] packages/react-db/src/useLiveQuery.ts:360-377`).
- **Ordering and pagination:** the shape log is unordered by value; *subset snapshots* support
  `where`/`order_by`/`limit`/`offset` (`SS/shapes/api/params.ex:91-135`, executed in
  `SS/shapes/querying.ex:43-80`); `limit`/`offset` require `order_by` (`params.ex:127-135`).
  Used by `changes_only` mode via `requestSnapshot`/`fetchSnapshot` (`TC/client.ts:2152-2257`), and
  by TanStack DB `on-demand`/`progressive` sync modes (`EDC/electric.ts:320-336`).
- **Live queries.** Long-poll (`live=true`, default 20 s, `SS/shapes/api.ex:55`) or SSE
  (`live_sse=true`, `api.ex:56`, `:792-797`). A live request subscribes to the shape's registry
  (`api.ex:436-456`), re-checks for changes that raced the subscription (`api.ex:809-856`), then
  `receive`s `:new_changes` or times out (`api.ex:872-905`); timeout returns an `up-to-date` with no
  data (`api.ex:1172-1182`).
- **Granularity:** row ops (`insert`/`update`/`delete`) with transaction-batched delivery
  (`last: true` on the last op of a txn, `SS/log_items.ex:48`, `TransactionConverter`
  `SS/shapes/consumer/transaction_converter.ex:59-67`). Default `replica` sends PK + changed columns
  only on update; `replica=full` sends full row and `old_value` (`SS/log_items.ex:175-185`).
  An update whose old row was in the shape and new row is not becomes a `delete`, and vice versa an
  `insert` (`SS/shapes/shape.ex:732-778`). A PK change becomes delete+insert with
  `key_change_to`/`key_change_from` (`SS/log_items.ex:116-160`).
- **First delivery:** initial snapshot (consistent `REPEATABLE READ READ ONLY` query,
  `SS/postgres/snapshot_query.ex:63-78`) followed by a `snapshot-end` control message carrying
  `xmin/xmax/xip_list` (`SS/shapes/consumer/snapshotter.ex:239-278`), then the log, then
  `up-to-date`. `Shape` does not notify subscribers until `up-to-date` (rule N1,
  `TC/shape.ts:18-40`).
- **Diffing / identity preservation:** `Shape` keeps a `Map<key,row>`; updates are spread-merged
  (`TC/shape.ts:198-273`). No structural sharing beyond that. TanStack DB maintains its own synced
  layer and IVM-based live queries (**UNVERIFIED** detail of IVM, not traced).
- **Partial replication:** yes — every shape is a partial replica; there is no full-replica mode.
  Identical shape definitions share one server log (`Shape.comparable/1` and hash-based handle,
  `SS/shapes/shape.ex:112-145`).

## 6. Writes

Electric has no write API. The canonical write path is TanStack DB:

- **API.** `collection.insert/update/delete` (`DB/collection/index.ts:843-956`) create an
  optimistic `Transaction`; the collection's `onInsert`/`onUpdate`/`onDelete` handler persists to
  the app API. With Electric, the handler must return only once the write is visible in the stream:

  ```ts
  onInsert: async ({ transaction }) => {
    const { modified: newProject } = transaction.mutations[0]
    const result = await trpc.projects.create.mutate({ … })
    return { txid: result.txid }               // deprecated form
  },
  ```

  (`EX/tanstack-db-web-starter/src/lib/collections.ts:48-58`); the recommended form is
  `await collection.utils.awaitTxId(result.txid)` (`EDC/electric.ts:366-446`).
- **Server side txid:** the API runs its write in a Postgres transaction and returns
  `SELECT pg_current_xact_id()::xid::text` — the 32-bit xid that matches what logical replication
  reports (`EX/tanstack-db-web-starter/src/lib/trpc.ts:31-52`, `trpc/todos.ts:11-15`).
- **Optimistic application:** immediate, in TanStack DB's optimistic layer over synced state
  (`DB/transactions.ts:354-376`). **Transactions/batching:** `createTransaction({ mutationFn })` +
  `tx.mutate(() => …)` batch several mutations (`DB/transactions.ts:316`, doc `:610-650`);
  `createOptimisticAction` (`DB/optimistic-action.ts:54`).
- **Ids:** client-generated or server-returned; Electric is agnostic.
- **Return value:** a `Transaction` handle whose `isPersisted.promise` resolves on success or rejects
  after rollback (`DB/transactions.ts:345-354`, `:651-703`).
- **Alternative patterns** in `EX/write-patterns`: (1) online-only, (2) optimistic React state,
  (3) shared persistent optimistic store, (4) "through the DB": local PGlite tables `todos_synced` +
  `todos_local`, a view merging them, triggers capturing a `changes` log, a synchronizer POSTing it
  (`EX/write-patterns/patterns/4-through-the-db/sync.ts`, `local-schema.sql:3-160`).

## 7. Backend ingest, rejection and rollback

Because Electric has no ingest, this section describes the *TanStack DB + app API + Postgres + Electric
stream* loop, plus the Electric example patterns.

**How the server receives a write.** Whatever the app chooses: tRPC/HTTP/Server Action to the app's
own server (`EX/tanstack-db-web-starter/src/lib/trpc/todos.ts`), or for pattern 4 a `POST /changes`
of `[{ id: transaction_id, changes: [...] }]` (`EX/write-patterns/patterns/4-through-the-db/sync.ts:123-155`,
server `EX/write-patterns/shared/backend/api.js:192-198`). No frame format is defined by Electric.

**Validation order (canonical example, `trpc/todos.ts:20-52` + `trpc.ts:17-29`):**

1. tRPC `isAuthed` middleware: `if (!ctx.session?.user) throw new TRPCError({ code: 'UNAUTHORIZED' })`.
2. Zod input schema (`.input(z.object({ id: z.number(), data: updateTodoSchema }))`).
3. Open DB transaction; `generateTxId(tx)` (first statement so the xid is assigned).
4. Authorised write: `UPDATE … WHERE id = $id AND user_ids @> [session.user.id] RETURNING *`.
5. Zero rows -> `throw new TRPCError({ code: 'NOT_FOUND', message: 'Todo not found or you do not have permission…' })`
   — the transaction rolls back.
6. Commit; return `{ item, txid }`.

**Can it reject?** Yes, anywhere in the app API (auth, schema, constraint, business rule). Electric
itself can never reject a write.

**What the author sees.** The handler throws (tRPC error, network error, or
`TimeoutWaitingForTxIdError` after 15 s, `EDC/errors.ts:18-23`, `EDC/electric.ts:988-1014`).
`Transaction.commit()` catches it, stores `{ message, error }`, calls `rollback()`, and rethrows; the
caller observes `tx.isPersisted.promise` rejecting with the original error
(`DB/transactions.ts:667-689`, `:567-590`).

**How the client rolls back.** `rollback()` marks the transaction `failed`, *also rolls back every
other pending transaction touching the same keys* (`rollbackConflictingTransactions`,
`DB/transactions.ts:103-118`, `:578-585`), rejects `isPersisted`, and asks each collection to
recompute (`touchCollection`, `:595-611`) — the optimistic overlay disappears and the synced value
shows. No rebase of later independent transactions is needed because optimistic state is a layer,
not applied into base state.

**On success, how the optimistic state is retired without flicker.** The handler does not resolve
until the txid appears in the shape stream. The electric collection collects `headers.txids` from
every change message in a batch (`EDC/electric.ts:2165-2176`), records `snapshot-end` snapshots
(`:2217-2225`), commits the synced batch on `up-to-date`, and only then publishes evidence and
resolves waiters (`:2430-2442`, "It must publish before a parked applied receipt or the optimistic
transaction and its acknowledgement can deadlock"). A txid also counts as seen if it is visible in any
received snapshot (`hasTxid`, `EDC/electric.ts:970-976`, using `isVisibleInSnapshot`
`TC/helpers.ts:115-132`). Then `commit()` sets `completed` and `touchCollection()` drops the
optimistic layer (`DB/transactions.ts:691-703`).

**Sharp edges found in code:**

- If the write's rows are outside *this collection's shape* (filtered by `where`, or written to a
  different table), the txid never arrives in this stream; `awaitTxId` rejects after 15 s and the
  transaction is **rolled back even though Postgres committed it** (`EDC/electric.ts:988-1014`). The
  next sync then shows the real row. Docs in the JSDoc tell users to choose a timeout policy
  (`EDC/electric.ts:402-419`).
- xids are 32-bit (`::xid` strips the epoch, `trpc.ts:38-43`); `Txid = number`
  (`EDC/electric.ts:96`). Wraparound collisions are possible over long sessions; `seenTxids` is
  persisted in sync metadata (`EDC/electric.ts:112-157`). **UNVERIFIED** whether anything prunes it.
- `awaitMatch(fn)` is a fallback that pattern-matches change messages; buffer capped at 1000
  messages (`EDC/electric.ts:1016-1120`).

**Queue behaviour after a rejection.**

- Plain TanStack DB: there is no persistent queue; each transaction is independent; a rejection rolls
  back that transaction and same-key pending transactions only.
- `@tanstack/offline-transactions` adds a durable outbox (IndexedDB/localStorage,
  `OT/storage/IndexedDBAdapter.ts`), leader election across tabs (`OT/coordination/WebLocksLeader.ts`,
  `BroadcastChannelLeader.ts`), and a **strict FIFO single-flight** scheduler: `getNext` returns
  nothing while the head transaction is waiting for its retry time (`OT/executor/KeyScheduler.ts`
  `getNext`, "waiting_for_first"), so a retrying head blocks the queue. Retry policy
  (`OT/retry/RetryPolicy.ts:18-40`): infinite retries by default; *no retry* on `NonRetriableError`,
  `AbortError`, or an error message containing `401`/`403`/`400`/`422`. Non-retriable -> removed from
  outbox and the waiting transaction rejected (`OT/executor/TransactionExecutor.ts:185-203`);
  retriable -> `retryCount+1`, backoff, persisted (`:206-235`).
- Electric example pattern 4: `send()` maps `response.ok -> accepted`, `status < 500 -> rejected`,
  network/5xx -> `retry` (`EX/write-patterns/patterns/4-through-the-db/sync.ts:139-155`). On
  `rejected` it **wipes all local optimistic state and the whole change log**
  (`sync.ts:169-178`, "extremely naive strategy"); on `retry` it loops forever.

**Idempotency / dedup.** Electric: none. offline-transactions passes an `idempotencyKey` (UUID per
transaction) to `mutationFn` (`OT/executor/TransactionExecutor.ts:160-163`,
`OT/api/OfflineTransaction.ts:29`); the server must honour it — nothing enforces that. Pattern 4 uses
a `write_id` column so local rows are deleted only when *their own* write syncs back
(`EX/write-patterns/shared/migrations/02-add-write-id.sql`, triggers in
`patterns/4-through-the-db/local-schema.sql:55-88`).

**Writes made directly to the database.** First-class: everything is read from the WAL, so any
writer (psql, migrations, other services) is synced identically. Server-side replay on restart skips
transactions at or below the shape's persisted `latest_offset`
(`SS/shapes/consumer.ex:632-646`), and transactions already visible in a shape's initial snapshot
are skipped by xid visibility (`SS/shapes/consumer.ex:649-664`, `SS/replication/changes.ex:169-183`).

## 8. Conflict resolution and merge

- **Server: none.** Postgres decides (last committed write wins at the row/column level per SQL
  semantics); Electric just forwards committed changes.
- **Client optimistic vs. synced:** optimistic layer sits on top until the transaction completes or
  rolls back; a concurrent remote change to the same row is visible underneath but masked by the
  optimistic value until then (layering in `DB/transactions.ts`; **UNVERIFIED** exact overlay merge
  rule — not traced into `DB/collection/state.ts`).
- **Granularity:** row-level in the client map, column-level in update payloads (partial `value`
  merged with `{...old, ...value}`, `TC/shape.ts:208-215`).
- **Counters, lists, text:** not handled; text CRDT is delegated to Yjs via `y-electric`, where the
  shape streams Yjs update blobs and the provider PUTs local updates to an app endpoint
  (`[E] packages/y-electric/src/types.ts:36-102`, `y-electric.ts:373,424,470`).

## 9. Sync protocol

- **Transport/format:** HTTP GET `/v1/shape?table=…&offset=…&handle=…&live=…`, JSON array body of
  messages; or SSE when `live_sse=true` (`SS/shapes/api/params.ex:148-164`).
- **Messages** (`TC/types.ts:120-152`, server `SS/log_items.ex:36-160`):
  - change: `{ key, value, old_value?, headers: { operation, txids, relation, lsn, op_position, last?, tags?, removed_tags?, active_conditions?, key_change_to?/from? } }`
  - control: `up-to-date` (+ `global_last_seen_lsn`, `SS/shapes/api.ex:1198-1200`), `must-refetch`
    (`SS/shapes/api/error.ex:4-8`), `snapshot-end` (`xmin/xmax/xip_list` as strings),
    `subset-end`.
  - event: `move-in` / `move-out` with `patterns: [{pos, value}]`.
- **Response headers** (`SS/shapes/api/response.ex:9-29`): `electric-handle`, `electric-offset`
  (last offset in this chunk), `electric-schema` (non-live 200 only), `electric-cursor` (live
  cache-buster), `electric-up-to-date`, `electric-has-data`, `electric-snapshot`, `retry-after`,
  `etag` = `handle:req_offset:resp_offset` (`:506-521`, plus monotonic time for empty live responses).
- **Cursors/versions:** `LogOffset = {tx_offset (LSN as int64), op_offset}` serialised
  `"<lsn>_<op>"`, with specials `-1` (before all) and `now` (`SS/replication/log_offset.ex:13-20`,
  `:229-255`, `:368-386`). Shape **handle** = `"<phash2>-<unix µs>"` (`SS/shapes/shape.ex:139-145`)
  — a new handle on every rotation, never reused.
- **Initial catch-up vs live:** `offset=-1` -> snapshot chunks (10 MB default chunk threshold,
  `SS/shape_cache/log_chunker.ex:2-4`), each response ends at a chunk boundary
  (`SS/shapes/api.ex:498-512`); `up-to-date` only when the chunk end reaches the log end
  (`api.ex:519-538`). Then `live=true` long-polls from the last `electric-offset`.
  `offset=-1` and `live=true` are mutually exclusive (`params.ex:270-287`); offset ≠ -1 requires a
  handle (`params.ex:255-268`).
- **CDN design:** non-live responses are immutable for a given `(handle, offset)` and cacheable
  (`offset=-1`: `max-age=604800, s-maxage=3600, stale-while-revalidate=2629746`,
  `response.ex:318-330`); live responses `max-age=5` with an `electric-cursor` so concurrent clients
  collapse (`:347-350`, `:370-381`); 409s cached 60 s as redirects (`:295-308`); errors `no-store`
  (`:310-316`).
- **Gaps and resumption:** client resends its `handle`+`offset`. Handle mismatch or deleted shape ->
  409 with new handle (`SS/shapes/api.ex:388-411`). Offset ahead of the log -> treated as live with
  a half-long-poll grace, then `400 {offset: ["out of bounds for this shape"]}` (`api.ex:682-699`,
  `:936-955`). Offset regression detected -> 409 (`api.ex:832-846`).
- **Client 409 handling:** marks the old handle expired in an LRU persisted to localStorage
  (`TC/expired-shapes-cache.ts`), resets to offset -1 with the new handle, publishes a synthetic
  `must-refetch` to subscribers, retries with a cache buster (`TC/client.ts:1083-1112`). `Shape`
  clears its map on `must-refetch` (`TC/shape.ts:262-269`). Stale CDN detection: a response with an
  expired handle triggers cache-buster retries, then a one-shot self-heal (`TC/client.ts:1392-1515`).
- **Compaction/GC:** optional per-shape log compaction (`experimental_compaction=true`,
  `SS/shapes/api/params.ex:11,159`), runs every ~10 min with jitter, keeps recent chunks, merges
  updates per key (`SS/shape_cache/pure_file_storage.ex:238-405`, `SS/log_items.ex:187-215`
  `merge_updates`). Rejected for subquery shapes (`SS/plug/serve_shape_plug.ex:283-296`). Whole
  shapes are GC'd by `max_shapes` LRU eviction (`SS/shape_cache/expiry_manager.ex`) or `DELETE`
  (only if `allow_shape_deletion`, else 405, `SS/shapes/api/delete.ex:12-18`). Clients of a deleted
  shape get a 409.
- **Partial-sync protocol:** the shape *is* the partial-sync unit; `log=changes_only` skips the initial
  snapshot (`SS/shapes/querying.ex:117-119`) and the client pulls subsets with `subset__*` params
  that return data plus `snapshot_mark`/`xmin/xmax/xip` metadata (`SS/postgres/snapshot_query.ex:127-140`,
  `TC/types.ts:236-249`). The client's `SnapshotTracker` drops later stream changes already contained
  in a subset snapshot (`TC/client.ts:1563-1578`, `TC/snapshot-tracker.ts`).

## 10. Storage

- **Server:** `PureFileStorage` per shape: snapshot chunk files (JSON lines, `0x04` terminator) and a
  binary log `<<tx_offset::64, op_offset::64, key_size::32, key, op_type::8, flag::8, json_size::64, json>>`
  with a chunk index; writes buffered at 64 KB/1 s with an ETS tail for readers; a
  "last persisted full txn offset" pointer is the durable read bound
  (`SS/shape_cache/pure_file_storage.ex:1-28`). Shape metadata in SQLite (`SS/shape_cache/shape_status/shape_db/`);
  replication state in a file-backed KV (`SS/replication/persistent_replication_state.ex`,
  `SS/config.ex` `persistent_kv` `storage_dir("state")`). `InMemoryStorage` also exists
  (`SS/shape_cache/in_memory_storage.ex`). Persisted: **log** (per shape, append-only) plus snapshot.
- **Client:** `ShapeStream`/`Shape` keep state in memory only (`TC/shape.ts` `#data: Map`). Browser HTTP
  cache acts as the de facto persistent cache. localStorage holds only the expired-handle LRU and an
  up-to-date tracker used to suppress replayed cached `up-to-date`s after reload
  (`TC/up-to-date-tracker.ts:6-22`). TanStack DB can persist collections (sqlite-persistence
  packages under `[T] packages/*-db-sqlite-persistence`) and the electric collection stores resume
  state `{offset, handle, shapeId}` + `seenTxids` in collection metadata
  (`EDC/electric.ts:96-157`, `:1947-1966`).

## 11. Offline and durability

- **Offline reads:** only if the app persists data (TanStack DB persistence or PGlite in pattern 4).
  The bare client retries fetches forever with backoff (`TC/fetch.ts:49-54`, `maxRetries: Infinity`).
- **Offline writes:** not in Electric. TanStack DB `offline-transactions` provides a durable outbox,
  restart recovery and multi-tab leader election (`OT/index.ts:2-51`).
- **Restart recovery (client):** resume with stored `offset`+`handle` (`EDC/electric.ts:1764-1880`);
  if the server rotated the shape, 409 -> full refetch.
- **Restart recovery (server):** persistent replication slot (temporary is optional,
  `SS/config.ex:53-55`); confirmed flush LSN only advances when all shapes have flushed
  (`FlushTracker`); replayed transactions at or below a shape's persisted offset are skipped
  (`SS/shapes/consumer.ex:632-646`).
- **Multi-tab:** no coordination in `@electric-sql/client`; each tab streams independently and relies on
  HTTP caching/collapsing. Visibility pause: hidden tabs pause the stream (`TC/client.ts:2002-2066`),
  wake-from-sleep detection forces a reconnect (`:2094-2126`).

## 12. Transports

- HTTP/1.1 or HTTP/2 long-poll (default) and SSE (`liveSse: true`, via `@microsoft/fetch-event-source`,
  `TC/client.ts:1733-1846`). SSE falls back to long-polling after repeated short connections
  (`#minSseConnectionDuration = 1000`, `TC/client.ts:700`, `shape-stream-state.ts:149-152,383-387`).
- Live request client timeout 45 s by default (`TC/client.ts:787`).
- **Backoff:** full-jitter exponential, 1 s -> 32 s cap, infinite retries; honours `Retry-After`; 4xx
  except 429 are not retried at fetch level and go to `onError` (`TC/fetch.ts:49-80`, `:137-170`).
  `onError` retry loop bounded at 50 consecutive retries (`TC/client.ts:722`, `:877-892`). Fast-loop
  detector clears caches and backs off (`TC/client.ts:1137`).
- Server admission control returns 503 + `Retry-After` when initial/existing request limits are hit
  (`SS/admission_control.ex:1-30`, `SS/plug/serve_shape_plug.ex:299-325`).
- No WebSocket, no P2P.

## 13. Presence, ephemeral state and blobs/files

- **Presence:** none in Electric. `y-electric` streams Yjs awareness over a separate shape and PUTs
  awareness updates to an app URL (`[E] packages/y-electric/src/types.ts:78-102`, `y-electric.ts:424`).
- **Ephemeral state:** none.
- **Blobs/files:** none; bytea is just a column.
- (The repo also contains a newer "Electric agents"/durable-streams product under `packages/agents*`
  and `packages/durable-streams-rust`; not part of the Postgres sync path and not analysed.)

## 14. Errors, observability and devtools

- **HTTP errors:** `400 {message:"Invalid request", errors:{field:[msg]}}` from Ecto changesets
  (`SS/shapes/api/params.ex:219-239`); `401` secret; `404`; `405` delete disabled; `409`
  `[{"headers":{"control":"must-refetch"}}]` + new `electric-handle`; `413` body too large; `499`
  client disconnect (`SS/shapes/api/response.ex:116-132`); `503` with `retry-after` for stack not
  ready, DB unavailable, admission (`SS/shapes/api.ex:413-430`).
- **Client error classes:** `FetchError{status,text,json,headers,url}`, `FetchBackoffAbortError`,
  `InvalidShapeOptionsError`, `MissingShapeUrlError`, `InvalidSignalError`, `MissingShapeHandleError`,
  `ReservedParamError`, `ParserNullValueError`, `ShapeStreamAlreadyRunningError`, `MissingHeadersError`
  (proxy/CORS stripping headers), `StaleCacheError` (`TC/error.ts:1-125`). TanStack:
  `ElectricDBCollectionError`, `ExpectedNumberInAwaitTxIdError`, `TimeoutWaitingForTxIdError`,
  `TimeoutWaitingForMatchError`, `StreamAbortedError` (`EDC/errors.ts`).
- **Telemetry:** OpenTelemetry spans throughout (`SS/telemetry/open_telemetry.ex`, e.g.
  `shape_get.plug.stream_chunk` `SS/shapes/api/response.ex:466-500`), Sentry
  (`SS/telemetry/sentry.ex`), Phoenix LiveDashboard (`SS/live_dashboard/`), `electric-telemetry`
  package. offline-transactions has its own tracer (`OT/telemetry/tracer.ts`).
- **Devtools:** loud `console.warn`s with troubleshooting URLs for proxy/CDN misconfiguration
  (`TC/client.ts:1406-1500`). No inspector UI for the client.

## 15. Testing

- **Server:** ExUnit support modules — `stub_inspector.ex`, `test_storage.ex`, `db_setup.ex`,
  `component_setup.ex`, an oracle harness for differential testing of where-clause evaluation
  (`[E] packages/sync-service/test/support/oracle_harness.ex`, `pg_expression_generator.ex`).
  Not published.
- **TS client:** vitest suites incl. model-based and property-based tests
  (`[E] packages/typescript-client/test/model-based.test.ts`, `pbt-micro.test.ts`); no exported fakes.
- **Elixir client:** `Electric.Client.Mock` — a fetch implementation that lets tests script responses
  (`[E] packages/elixir-client/lib/electric/client/mock.ex:1-30`); `Client.embedded/1` runs against an
  in-process stack.
- **TanStack:** `ELECTRIC_TEST_HOOKS` symbol for internal hooks (`EDC/electric.ts:80-95`).
- No time control utilities.

## 16. Public API catalog

| Package | Export | Signature (as declared) | Purpose |
|---|---|---|---|
| `@electric-sql/client` | `ShapeStream` | `class ShapeStream<T extends Row<unknown> = Row> implements ShapeStreamInterface<T>`; `constructor(options: ShapeStreamOptions<GetExtensions<T>>)` (`TC/client.ts:649,729`) | HTTP shape log follower |
| | `ShapeStream#subscribe` | `subscribe(callback: (messages: Message<T>[]) => MaybePromise<void>, onError?: (error: Error) => void): () => void` (`:1848`) | receive message batches (awaited, serialised) |
| | `ShapeStream#requestSnapshot` | `requestSnapshot(opts: SubsetParams): Promise<{ metadata: SnapshotMetadata; data: Array<ChangeMessage<T>> }>` (`:2152`) | inject a subset snapshot (changes_only mode) |
| | `ShapeStream#fetchSnapshot` | `fetchSnapshot(opts: SubsetParams): Promise<{ metadata; data; responseOffset; responseHandle }>` (`:2248`) | fetch subset without injecting |
| | `ShapeStream#forceDisconnectAndRefresh` | `(): Promise<void>` (`:1935`) | reconnect |
| | other members | `unsubscribeAll()`, `isLoading()`, `lastSyncedAt()`, `lastSynced()`, `isConnected()`, `hasStarted()`, `isPaused()`, getters `shapeHandle`, `error`, `isUpToDate`, `lastOffset`, `mode` (`:820-1898`) | status |
| | `Shape` | `class Shape<T extends Row<unknown> = Row>`; `constructor(stream: ShapeStreamInterface<T>)` (`TC/shape.ts:78-89`) | in-memory materialised map |
| | `Shape` members | `rows: Promise<T[]>`, `currentRows`, `value: Promise<ShapeData<T>>`, `currentValue`, `subscribe(cb: ShapeChangedCallback<T>): () => void`, `requestSnapshot(...)`, `lastSyncedAt()`, `isLoading()`, `isConnected()`, `mode`, `handle`, `lastOffset` (`TC/shape.ts:97-196`) | |
| | `ShapeStreamOptions`, `ShapeStreamInterface`, `PostgresParams`, `ExternalParamsRecord`, `ExternalHeadersRecord`, `LogMode`, `RuntimeVisibilityAdapter`, `createReactNativeRuntimeVisibilityAdapter`, `resolveValue`, `canonicalShapeKey` | `TC/client.ts:108-600` | options/types/helpers |
| | types | `Value`, `Row`, `GetExtensions`, `Offset`, `PostgresSnapshot`, `NormalizedPgSnapshot`, `Operation`, `MoveTag`, `MovePattern`, `SerializedExpression`, `SubsetParams`, `ControlMessage`, `EventMessage`, `ChangeMessage`, `Message`, `ColumnInfo`, `Schema`, `SnapshotMetadata` (`TC/types.ts`) | wire types |
| | `isChangeMessage`, `isControlMessage` | `(message: Message<T>) => message is ChangeMessage<T>` / `ControlMessage` (`TC/helpers.ts:27-54`) | guards |
| | `isVisibleInSnapshot` | `(txid: number \| bigint \| \`${bigint}\`, snapshot: PostgresSnapshot \| NormalizedPgSnapshot): boolean` (`TC/helpers.ts:115`) | xid visibility |
| | `FetchError`, `FetchBackoffAbortError` | `TC/error.ts:1-53` | errors |
| | `BackoffOptions`, `BackoffDefaults` | `{ initialDelay: 1_000, maxDelay: 32_000, multiplier: 2, maxRetries: Infinity }` (`TC/fetch.ts:28-54`) | backoff config |
| | `ELECTRIC_PROTOCOL_QUERY_PARAMS` | `Array<string>` (`TC/constants.ts:39`) | proxy passthrough list |
| | `ColumnMapper`, `createColumnMapper`, `snakeCamelMapper`, `snakeToCamel`, `camelToSnake` | `TC/column-mapper.ts` | column renaming |
| | `compileExpression`, `compileOrderBy` | `TC/expression-compiler.ts` | serialise subset expressions |
| `@electric-sql/react` | `useShape` | `useShape<SourceData, Selection>(options, selector?)` (`react-hooks.tsx:164`) | hook |
| | `preloadShape`, `getShapeStream`, `getShape`, `sortedOptionsHash`, `UseShapeResult` | `react-hooks.tsx:17-92` | caching helpers |
| `@electric-sql/experimental` | `matchStream`, `matchBy`, `MultiShapeStream`, `TransactionalMultiShapeStream`, `bigIntMax/Min/Compare` | `[E] packages/experimental/src/*.ts` | wait-for-row, multi-shape |
| `@electric-sql/y-electric` | `ElectricProvider` (in `y-electric.ts`), `LocalStorageResumeStateProvider`, types `YProvider`, `ElectricProviderOptions`, `ResumeState`, `SendErrorRetryHandler` | `[E] packages/y-electric/src/index.ts` | Yjs provider |
| Electric HTTP | `GET/POST /v1/shape` | params: `table, where, columns, queryable_columns, params, replica, log, offset, handle, live, live_sse, cursor, subset__*, experimental_compaction, secret` (`SS/shapes/api/params.ex:148-164`) | read shape |
| | `DELETE /v1/shape` | `table` or `handle` (`params.ex:189-212`) | drop shape (opt-in) |
| | `GET /v1/health` | `SS/plug/router.ex:48` | health |
| Elixir | `Electric.Shapes.Api` | `configure!/1`, `predefined_shape/2`, `validate/2`, `validate_params/2`, `load_shape_info/1`, `serve_shape_response/2`, `delete_shape/2`, `options/1` (`SS/shapes/api.ex:95-273`) | embed the HTTP API in Phoenix/Plug |
| Elixir client | `Electric.Client` | `new/1`, `embedded/1`, `shape/2`, `stream/1..3`, `poll/4` (`[E] packages/elixir-client/lib/electric/client.ex:278-653`) | Elixir consumer |
| `@tanstack/electric-db-collection` | `electricCollectionOptions` | overloads `(config: ElectricCollectionConfig<…>) => CollectionConfig & { utils: ElectricCollectionUtils }` (`EDC/electric.ts:1129-1175`) | TanStack DB collection over a shape |
| | `ElectricCollectionConfig` | `shapeOptions`, `syncMode?: 'eager'\|'on-demand'\|'progressive'`, `onInsert/onUpdate/onDelete` (`EDC/electric.ts:343-560`) | |
| | `ElectricCollectionUtils` | `{ awaitTxId: AwaitTxIdFn; awaitMatch: AwaitMatchFn<T> }` (`:871-878`) | write ack |
| | `AwaitTxIdFn` | `(txId: Txid, timeout?: number) => Promise<boolean>` (`:858`) | |
| | `Txid` | `number` (`:96`) | |
| | errors | `EDC/errors.ts` | |

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

**Steal**

- *Immutable, cacheable log addressed by (handle, offset)* (§9). Handles that are never reused plus
  "409 = redirect to a new handle" is a clean way to express "your replica is invalid, start over"
  without a negotiation protocol; it also makes catch-up content-addressable, which suits relays and
  BLE peers serving each other cached chunks.
- *Snapshot + xmin/xmax/xip visibility metadata* (§5, §9, §7). Shipping the snapshot's visibility
  set lets any consumer decide locally whether a later change (or its own write's txid) is already
  included. That is a precise, cheap "is my write in this state yet?" oracle — directly usable for
  retiring optimistic state on a peer that receives state from another peer instead of the server.
- *Write acknowledgement = observing your own write in the authoritative stream* (§7). Optimistic
  state retires only when the authoritative stream shows it; no separate ack channel. For syncmesh
  the analogue is: clear an optimistic event when the authority's ordered log contains its id.
- *Layered optimistic state with conflict-key cascade rollback* (§7, `DB/transactions.ts:103-118`).
- *Transaction framing in the stream* (`last: true`, `up-to-date` as commit point, §5).
- *Tags + move-in/move-out for subscriptions whose membership depends on other rows* (§2, §9).

**Avoid**

- *Write path outside the engine* (§6-7). Every app re-implements validation, txid plumbing and
  rejection mapping; rejection semantics are whatever the app's HTTP errors happen to be, and the
  bundled pattern-4 rollback wipes all local state. A server authority should own a typed rejection
  contract.
- *Ack by timeout* (§7). `awaitTxId` rolls back an already-committed write if the row is outside the
  shape or the stream is slow. Acks must be explicit or derived from a log the writer is guaranteed
  to see.
- *32-bit xid as a client-visible write id* (§7). Use stable, globally unique mutation ids.
- *Truncate/DDL = throw the replica away* (§2, §9). Fine for a server cache, costly for an offline
  device with a large replica over BLE.
- *Auth as a URL-rewriting proxy with a single shared secret* (§3-4). Permissions live in ad-hoc
  code with no declaration language, and read and write rules are maintained separately.
- *Head-of-line blocking outbox with string-matched status codes* (§7,
  `OT/retry/RetryPolicy.ts:31-37`).

**Open questions**

- How does TanStack DB's optimistic overlay resolve a remote update to a row with a pending local
  update — mask, merge or rebase? (§8, not traced into `DB/collection/state.ts`.)
- Is `seenTxids` ever pruned, and what happens on xid wraparound within a long-lived persisted
  collection? (§7, `EDC/electric.ts:112-157`.)
- Can the per-shape log + chunk-index format be served by a non-server peer (relay) verbatim, given
  that etags and cache headers assume one origin? (§9-10.)
- Subquery shapes fall back to invalidation on buffer overflow (`SS/shapes/consumer.ex:1040-1044`) —
  how often does that force full refetch in practice?
