# Effect — backend dossier

| | |
|---|---|
| Platform | Effect, a TypeScript library (not a hosted platform) |
| Current repo (Oct 2026) | https://github.com/Effect-TS/effect, `main` = **v4** (`4.0.1`, "a long-term support (LTS) release", `README.md`). v3 lives on the `v3` branch of the same repo |
| Superseded repo | https://github.com/Effect-TS/effect-smol, **archived**: "Effect V4 has moved … The complete V4 Git history has been merged into the canonical `effect` repository" (`README.md`). Last commit `3a1128c` (2026-07-14), `effect` there was `4.0.0-beta.98` |
| Clone, tag `fx:` | `/tmp/effect-20261006`, commit `5630677ff5df3e868f8edaf8c67504f6b7f277ad` (2026-10-06) |
| Clone, tag `fxs:` | `/tmp/effect-smol-20261006`, commit `3a1128c7684e04d34d9f541f77adaac38a513056` (archived; cloned to confirm the move; cited once, in §18) |
| Repo under study, tag `sm:` | this repo, `b85a13c` (branch `api-surface-d26`) |
| Package versions | `effect` 4.0.1; `@effect/platform-node`, `-bun`, `-deno`, `-browser` 4.0.1; `@effect/sql-pg` and 11 other SQL drivers 4.0.1; `@effect/opentelemetry` 4.0.1; `@effect/vitest` 4.0.1. All packages share one version (`MIGRATION.md`, "Versioning") |

**Why only v4.** v4 merged `@effect/platform`, `@effect/rpc`, `@effect/cluster`, `@effect/workflow`,
`@effect/sql` (the core, not drivers) and others into the `effect` package
(`MIGRATION.md`, "Package Consolidation"). They are now import paths such as `effect/http-api`,
`effect/rpc`, `effect/sql`, `effect/cluster`, `effect/workflow`, `effect/persistence`,
`effect/eventlog`, `effect/observability` (`fx:packages/effect/package.json:35-55`). These paths are
"unstable": they "may receive breaking changes in minor releases" (`MIGRATION.md`, "Unstable Module
System"). Every package the brief names is present in v4, so v3 wasn't cloned.

**v3 → v4 renames used below.** `Context.Tag`, `Effect.Tag` and `Effect.Service` became
`Context.Service` (`fx:migration/services.md`). `@effect/platform`'s `HttpApi*` is now
`effect/http-api`. Everything below is v4 code.

---

## 1. What it is and its processes

Effect is a library. Its core type is `Effect<A, E, R>`: a lazy program that succeeds with `A`,
fails with a typed `E`, and needs services `R`. A runtime runs it on fibers (green threads).

What runs depends on what you assemble:

| Assembly | Processes | How they talk |
|---|---|---|
| core + `effect/http-api` | one server process per instance | HTTP; the Node server is `NodeHttpServer.make` (`fx:packages/platform/node/src/NodeHttpServer.ts:97`) |
| `effect/rpc` | client and server | HTTP, WebSocket, socket, stdio or worker protocols (`fx:packages/effect/src/rpc/RpcServer.ts:869-1515`, `RpcClient.ts:905-1457`) |
| `effect/cluster` | N **runners** + a shared store | runners register in SQL (`cluster_runners`, `cluster_locks`) and hold shard locks with Postgres/MySQL advisory locks (`fx:packages/effect/src/cluster/SqlRunnerStorage.ts:46-57,91-140`); messages are persisted in SQL (`SqlMessageStorage.ts`) and sent runner-to-runner over HTTP or sockets (`HttpRunner.ts`, `SocketRunner.ts`). v4 has no separate shard-manager process (no `ShardManager.ts` in `fx:packages/effect/src/cluster/`) |
| `effect/workflow` | on top of cluster (`ClusterWorkflowEngine`) or in memory (`WorkflowEngine.layerMemory`, `fx:packages/effect/src/workflow/WorkflowEngine.ts:664`) | workflow runs, activities, clocks and deferreds are persisted entity messages (`fx:packages/effect/src/cluster/ClusterWorkflowEngine.ts:1-8`) |
| `effect/eventlog` | local-first clients + an event-log server | RPC protocol: hello/authenticate challenge, then writes and change streams (`fx:packages/effect/src/eventlog/EventLogServer.ts:1-10`) |
| `effect/observability` / `@effect/opentelemetry` | an OTLP collector you run | OTLP over HTTP to `/v1/logs`, `/v1/metrics`, `/v1/traces` (`fx:packages/effect/src/observability/Otlp.ts:37-70`) |

## 2. Programming model

**Services.** A service is a key plus a shape. The key's string is its runtime identity
(`fx:packages/effect/src/Context.ts:150-200`).

```ts
class Database extends Context.Service<Database, {
  readonly query: (sql: string) => string
}>()("Database") {}
```
(`fx:migration/services.md`; signature `fx:packages/effect/src/Context.ts:201-238`.) A service with a
default value is `Context.Reference` (`Context.ts:1327`).

**Dependency injection is `Layer`.** A layer builds services, maybe from other services, and owns
their resources. `Layer.effect` (`fx:packages/effect/src/Layer.ts:1012`), `Layer.succeed` (`:805`),
`Layer.provide` (`:1429`), `Layer.merge`/`mergeAll` (`:1296`, `:1243`), `Layer.launch` runs a layer
forever (`:2209`). Layers are memoized across `Effect.provide` calls in v4
(`fx:migration/layer-memoization.md`). `LayerMap` caches keyed layers, "useful for keyed resource
families such as tenant clients" (`fx:packages/effect/src/LayerMap.ts:1-10`).

**Bridging to plain async code.** `ManagedRuntime.make(layer)` gives `runPromise`, `runFork`,
`dispose()` and `disposeEffect` (`fx:packages/effect/src/ManagedRuntime.ts:133-228,286`); it can be
used with `await using` (`:216`). `Effect.runPromise` (`fx:packages/effect/src/Effect.ts:9051`) and
`Effect.tryPromise` (`:966`) go the other way.

**Resources.** `Scope` holds finalizers: `Scope.addFinalizer` (`fx:packages/effect/src/Scope.ts:381`),
`Scope.make("sequential" | "parallel")` (`:239`). `Effect.acquireRelease` (`Effect.ts:6588`),
`Effect.addFinalizer` (`:6772`), `Effect.scoped` (`:6475`).

**Functions with spans.** `Effect.fn("name")(function*() { … })` is a traced function
(`fx:packages/effect/src/Effect.ts:13680`).

**An HTTP endpoint.** Definition and implementation are separate values:

```ts
const Api = HttpApi.make("MyApi").add(
  HttpApiGroup.make("Greetings").add(
    HttpApiEndpoint.get("hello", "/", { success: Schema.String })
  )
)
const GroupLayer = HttpApiBuilder.group(Api, "Greetings", (handlers) =>
  handlers.handle("hello", () => Effect.succeed("Hello, World!")))
const ApiLayer = HttpApiBuilder.layer(Api).pipe(
  Layer.provide(GroupLayer),
  HttpRouter.serve,
  Layer.provide(NodeHttpServer.layer(createServer, { port: 3000 }))
)
Layer.launch(ApiLayer).pipe(NodeRuntime.runMain)
```
(`fx:packages/effect/HTTPAPI.md:44-87`; `HttpApiEndpoint.make` options `params`, `query`, `headers`,
`payload`, `success`, `error` at `fx:packages/effect/src/http-api/HttpApiEndpoint.ts:1048-1080`;
`HttpApiBuilder.group` at `HttpApiBuilder.ts:130`, `layer` at `:66`.)

**Middleware.** Two layers of it:
- `HttpRouter.middleware(fn, { global?: true })`: wraps routes, or every route when global
  (`fx:packages/effect/src/http/HttpRouter.ts:925-972`).
- `HttpApiMiddleware.Service<Self, { provides?, requires? }>()(id, { error?, security?,
  requiredForClient? })` (`fx:packages/effect/src/http-api/HttpApiMiddleware.ts:340-360`). It can
  **provide a service** to the handler (e.g. `CurrentUser`) and can have a **client half**
  (`layerClient`, `:528`). Attached with `.middleware(M)` on an endpoint, a group or the whole API.

**The exact order a request passes through**, outermost first:

| # | Step | Code |
|---|---|---|
| 1 | `toWebHandler`'s `middleware` option, plus `HttpMiddleware.logger` unless `disableLogger` | `fx:packages/effect/src/http/HttpRouter.ts:1414-1417` |
| 2 | `HttpRouter.middleware(…, { global: true })`, then route-scoped router middleware | `HttpRouter.ts:925-972` |
| 3 | route match (FindMyWay) → `handlerToRoute` | `fx:packages/effect/src/http-api/HttpApiBuilder.ts:917-930` |
| 4 | `HttpApiMiddleware`s. `applyMiddleware` wraps in the order of `endpoint.middlewares`, so **the last one added is outermost** (`HttpApiBuilder.ts:932-946`). `.middleware()` on an API or group appends to each endpoint's set (`HttpApi.ts:184-187`, `HttpApiGroup.ts:344-347`, `HttpApiEndpoint.ts:864-868`); so with the usual definition order the API's middleware runs outside the group's, which runs outside the endpoint's. An API-level `.middleware()` only reaches groups already added (it maps over `this.groups`) | as cited |
| 4a | security middleware: decode each declared credential (`bearer`, `apiKey`, `basic`) **in declaration order**; the first that succeeds wins; a handler error is not retried with the next scheme | `HttpApiBuilder.ts:952-1000` |
| 5 | decode `params` → `headers` → `query` → `payload`; a decode failure is `HttpApiSchemaError` → empty `400` | `HttpApiBuilder.ts:865-882`; `HttpApiError.ts:478-506` |
| 6 | the handler | `HttpApiBuilder.ts:883` |
| 7 | encode the success (stream, with-headers, or plain) | `HttpApiBuilder.ts:884-902` |
| 8 | error encoding against the declared error schemas; `withErrorReporting` | `HttpApiBuilder.ts:904-912` |

There are no separate guards, pipes or interceptors: everything is "an effect that wraps an
effect".

## 3. Data

**Client.** `SqlClient` is a service (`fx:packages/effect/src/sql/SqlClient.ts:43-100`). Queries are
tagged templates: ``sql`SELECT … FROM ${sql(table)}` ``, `sql.insert(rows)`
(`fx:packages/effect/src/sql/Migrator.ts:160-176`). Drivers: `pg`, `mysql2`, `mssql`,
`sqlite-node`, `sqlite-bun`, `sqlite-wasm`, `sqlite-react-native`, `sqlite-do` (Durable Objects),
`d1`, `libsql`, `pglite`, `clickhouse` (`fx:packages/sql/`).

**Transactions are ambient.** `sql.withTransaction(effect)` puts the connection into the fiber
context; every statement from the same client inside it finds that connection first
(`SqlClient.ts:178-186`). Nested calls use `SAVEPOINT effect_sql_<id>` (`:190-210`). So any
library that uses the same `SqlClient` joins the caller's transaction, which is how a
`PersistedQueue.offer` becomes a transactional outbox (§6).

**Errors are classified at the driver.** `SqlError` reasons are typed classes with an
`isRetryable` getter: `ConnectionError`, `AuthenticationError`, `SqlSyntaxError`,
`UniqueViolation`, `ConstraintError`, `DeadlockError`, `SerializationError`, `LockTimeoutError`,
`StatementTimeoutError` (`fx:packages/effect/src/sql/SqlError.ts:27-330`). Postgres maps SQLSTATE
`23505`, `40P01`, `40001` (`fx:packages/sql/pg/src/internal/sqlError.ts:55-64`).

**Batching.** `SqlResolver.ordered`, `grouped`, `findById` turn many single-row requests into one
query (`fx:packages/effect/src/sql/SqlResolver.ts:107,157,228`). `SqlSchema.findAll/findOne`
validate rows with schemas (`SqlSchema.ts:35-157`). `SqlModel.makeRepository` gives CRUD
(`SqlModel.ts:35`).

**Migrations** (`fx:packages/effect/src/sql/Migrator.ts`):

```ts
PgMigrator.run({ loader: Migrator.fromFileSystem("migrations") })
```
(`fx:packages/sql/pg/src/PgMigrator.ts:35`; loaders `fromFileSystem`, `fromGlob`, `fromRecord`,
`Migrator.ts:345-425`.)

| Question | Answer (code) |
|---|---|
| written as | files named `<id>_<name>.ts` whose default export is an `Effect` needing `SqlClient` (`Migrator.ts:184-212`, `:336-345`) |
| ordered by | integer id (`Migrator.ts:331`); duplicate ids fail with `Duplicates` (`:247-252`) |
| tracked in | table `effect_sql_migrations (migration_id, created_at, name)` (`:113-158`) |
| run | all pending in **one transaction**; Postgres takes `LOCK TABLE … IN ACCESS EXCLUSIVE MODE` (`:230-234`, `:314-320`); a concurrent runner's insert hits the primary key and becomes `Locked` → logged and skipped (`:266-280`, `:314-320`) |
| skipped | every id ≤ the newest applied id. A migration added later **with a lower id is silently never run** (`:254-260`) |
| rollback | none. Forward only; a failed migration is a defect (`:214-226`) and the transaction rolls back |
| schema dump | optional `dumpSchema` after success (`:322-326`) |

Seeds, database branching, preview databases, triggers and database functions: **n/a** (no code).
`effect/reactivity` hooks the SQL client so mutations can invalidate reactive queries (§10).

## 4. Identity

Mostly **n/a**: Effect has no user store, sign-in, sessions, MFA, OAuth, passkeys, SSO or admin
API. What exists:

| Piece | Code |
|---|---|
| credential extraction for `bearer`, `apiKey` (header, query or cookie) and `basic`; credentials arrive as `Redacted` | `fx:packages/effect/src/http-api/HttpApiSecurity.ts:67-220` |
| `HttpApiBuilder.securityDecode` and `securitySetCookie` | `HttpApiBuilder.ts:546`, `:613` |
| security middleware that provides the principal (`provides: CurrentUser`) | `HttpApiMiddleware.ts:340-360`; `fx:packages/effect/HTTPAPI.md:2548-2600` |
| event-log identities: a key pair per identity, Ed25519 session challenge-response | `fx:packages/effect/src/eventlog/EventLogSessionAuth.ts:1-50`; `EventLog.ts:189,510` |

Refresh, revocation, API keys as a product, service accounts, impersonation and auth hooks: **n/a**.

## 5. Authorization and tenancy

**n/a** for a model: no roles, organizations, teams or invitations. Enforcement points exist:
- An `HttpApiMiddleware` that fails with a typed `Forbidden`/`Unauthorized` error
  (`fx:packages/effect/src/http-api/HttpApiError.ts:77-130`).
- `EventLogServerAuthorization` with `authorizeWrite({ publicKey, storeId, entries })`,
  `authorizeRead`, `authorizeIdentity`; a `StoreMapping` service maps client store ids to server
  stores (`fx:packages/effect/src/eventlog/EventLogServerUnencrypted.ts:294-356`). Authorization
  is per batch, not per entry (`:182-212`).
- `LayerMap` for per-tenant resources (`fx:packages/effect/src/LayerMap.ts:1-10,156`).

## 6. Background work

Effect has four layers of it, from in-process to durable.

**In process.** Fibers: `Effect.forkChild`, `forkScoped`, `forkDetach`
(`fx:packages/effect/src/Effect.ts:8595-8721`); `FiberMap`/`FiberSet` keep keyed fibers. Repeat on
a schedule with `Effect.repeat(effect, Schedule.cron("0 * * * *"))` (`Effect.ts:7673`,
`fx:packages/effect/src/Schedule.ts:678-690`). Nothing survives a restart.

**Retries and backoff are values** (`fx:packages/effect/src/Schedule.ts`):

```ts
Effect.retry(call, Schedule.exponential("200 millis").pipe(Schedule.jittered, Schedule.upTo({ times: 5 })))
```

| Combinator | Behavior | Code |
|---|---|---|
| `exponential(base, factor = 2)` | `base * factor^(attempt-1)` | `Schedule.ts:850-859` |
| `jittered` | scales each delay by a random factor in `[0.8, 1.2]` | `:1093-1100` |
| `spaced`, `fixed`, `fibonacci`, `windowed`, `recurs`, `during`, `upTo({ times, duration })` | | `:1198`, `:933`, `:882`, `:1423`, `:1169`, `:750`, `:1294` |
| `cron(expr, tz?)` | next fire time from a parsed cron | `:678`; parser `fx:packages/effect/src/Cron.ts:545` |
| `Effect.retry(policy \| { schedule, times, while, until })` | defects and interruptions are **not** retried | `Effect.ts:4040-4112` |

`Schedule.min([exponential(200, 1.5), spaced("1 minute")])` is the house policy for cluster
internals (`fx:packages/effect/src/cluster/ClusterCron.ts:152-155`).

**Durable queue: `PersistedQueue`** (`fx:packages/effect/src/persistence/PersistedQueue.ts`).
- `offer(value, { id })`: an existing id is not added again; de-duplication outlives completion
  until `layerCleanup` (`:80-87`, `:318`).
- `take(f)`: success marks it processed; failure retries with `retrySchedule` until `maxAttempts`
  (default 10), then it's marked failed and kept as a **dead-letter record**; interruption releases
  it without counting (`:96-110`, `:141-160`, `:455-465`). Undecodable payloads are dead-lettered
  at once (`:421-443`).
- The retry schedule is replayed from the persisted attempt count, so backoff keeps growing across
  processes (`:141-156`).
- **At-least-once**: "a crash between handler success and the acknowledgement redelivers the
  element, so handlers must be idempotent" (`:1-12`).
- Stores: memory, Redis, SQL (`:516`, `:664`, `:1303`). The SQL store uses the ambient
  `SqlClient` (`:1314`), so an `offer` inside `sql.withTransaction` commits or rolls back with it
  (§3): a transactional outbox, though no doc names it so.

**Cluster: sharded entities, singletons, cron** (`fx:packages/effect/src/cluster/`).

```ts
const Counter = Entity.make("Counter", [
  Rpc.make("Increment", { payload: { by: Schema.Number }, success: Schema.Number })
])
```
- `Entity.make(type, rpcs)` (`Entity.ts:460`); `entity.toLayer(handlers, { maxIdleTime,
  concurrency, mailboxCapacity, defectRetryPolicy })` (`Entity.ts:141-151`). An entity id maps to
  one of `shardsPerGroup` (default 300) shards, held by one runner via a lock refreshed every 10 s,
  expiring after 35 s (`ShardingConfig.ts:73-85,183-196`).
- **Persisted messages.** An RPC annotated `ClusterSchema.Persisted` is stored before delivery
  (`ClusterSchema.ts:47`). Its dedupe key is the RPC's `primaryKey` (`Rpc.make({ primaryKey })`,
  `fx:packages/effect/src/rpc/Rpc.ts:941-972`). A second save returns `Duplicate` with the last
  reply (`MessageStorage.ts:229-300`); the Postgres path is `INSERT … ON CONFLICT (message_id) DO
  NOTHING`, then select by `message_id` (`SqlMessageStorage.ts:288-297`). I found **no comparison
  of the payload** on the duplicate path. `WithTransaction` wraps handling in the storage
  transaction (`ClusterSchema.ts:74`). `DeliverAt` delays delivery (`DeliverAt.ts:25-63`).
- **Singleton**: `Singleton.make(name, run, { shardGroup })` registers a fiber that runs on
  whichever runner owns its shard (`Singleton.ts:48-58`, `Sharding.ts:160`).
- **Cron**: `ClusterCron.make({ name, cron, execute, shardGroup?, calculateNextRunFromPrevious?,
  skipIfOlderThan? })` (`ClusterCron.ts:45-78`). Each run is a persisted entity message whose
  entity id is the ISO time of the run and whose `DeliverAt` is that time (`:80-88`, `:157-166`).
  After a run (success or failure) it schedules the next one, retrying the scheduling with backoff
  (`:115-148`). Runs older than `skipIfOlderThan` (default 1 day) are skipped (`:102-113`). A
  singleton seeds the first run (`:90-100`).

**Workflows** (`fx:packages/effect/src/workflow/`):

```ts
const SendInvoice = Workflow.make("SendInvoice", {
  payload: { invoiceId: Schema.String },
  idempotencyKey: ({ invoiceId }) => invoiceId,
  error: ChargeFailed
})
const SendInvoiceLive = SendInvoice.toLayer(Effect.fn(function*({ invoiceId }) {
  const charge = Activity.make({ name: "charge", success: ChargeId, execute: chargeCard(invoiceId) })
  const chargeId = yield* SendInvoice.withCompensation(charge, (id) => refund(id))
  yield* DurableClock.sleep({ name: "grace", duration: "3 days" })
  yield* Activity.make({ name: "email", execute: sendReceipt(invoiceId, chargeId) })
}))
```
(Composed from the signatures `Workflow.make` `fx:packages/effect/src/workflow/Workflow.ts:442-461`,
`toLayer` `:125-147`, `withCompensation` `:164-190`, `Activity.make`
`fx:packages/effect/src/workflow/Activity.ts:135-145`, `DurableClock.sleep`
`fx:packages/effect/src/workflow/DurableClock.ts:74-87`.)

How replay works, from code:

| Mechanism | Code |
|---|---|
| **Execution id** = hash of `tag.length:tag:idempotencyKey(payload)`. Executing twice with the same key reaches the same execution | `Workflow.ts:325-326`, `:352-380` |
| On cluster, the workflow is an entity; its `run` message has primary key `""`, so one run per execution id | `ClusterWorkflowEngine.ts:845-853` |
| **The body re-runs from the top** on every resume: `run` builds a fresh `WorkflowInstance` and calls `execute(payload, executionId)` again; "Replays reuse the request id but track a fresh set of awaits" | `ClusterWorkflowEngine.ts:396-433` |
| **Only activities are memoized.** Each activity call is a persisted `activity` message with primary key `${activity.name}/${attempt}`; a replay hits the `Duplicate` path and gets the stored `Exit` without running the body | `ClusterWorkflowEngine.ts:626-664`, `:789-797`, `:874` |
| Memoization is **by name, not by position**. Two activities with the same name in one execution share one result; reordering differently named activities doesn't break replay | follows from `:874` |
| "Only completed activity results are memoized. If the activity suspends … its body runs again when the parent workflow replays. Side effects before the suspension can repeat" | `Activity.ts:123-129` |
| `Activity.idempotencyKey(name, { includeAttempt })` = hash of `executionId-[attempt-]name`, for passing to external APIs | `Activity.ts:265-285` |
| Activities interrupted by a crash are retried up to 10 times (`exponential(400, 1.5)` capped at 10 s) | `Activity.ts:190-213` |
| **Suspension** is interruption: `Workflow.suspend` marks the instance and interrupts the fiber; the result is `Suspended` | `Workflow.ts:965-970`, `:682-749` |
| `DurableDeferred.await` suspends until a persisted completion exists; completion can come from outside through a `Token` (`token`, `tokenFromExecutionId`, `done`, `succeed`, `fail`) | `DurableDeferred.ts:137-170`, `:349`, `:439-664` |
| `DurableClock.sleep`: ≤ 60 s runs in memory as an activity; longer schedules a persisted clock entity message with `wakeUp` time | `DurableClock.ts:74-118`; `ClusterWorkflowEngine.ts:746-768`, `:876-905` |
| **Compensation**: `withCompensation(effect, (value, cause) => …)` adds a workflow-scope finalizer that runs only if the whole workflow fails; "only registered for top-level effects … do not work for nested activities" | `Workflow.ts:936-961` |
| `CaptureDefects` (default `true`) puts defects into the result; `SuspendOnFailure` (default `false`) suspends on any error for a later `resume(executionId)` | `Workflow.ts:983-1006` |
| `DurableQueue.process` hands work to a `PersistedQueue` worker and parks on a deferred; dead-lettered items leave the workflow parked | `fx:packages/effect/src/workflow/DurableQueue.ts:1-20` |
| **Determinism is not enforced or helped.** No deterministic `Clock`/`Random` is installed in the body (no use of `Random` or `Clock.` in `workflow/*.ts`), and there is **no versioning or patch API** (no match for `version` or `patch` in `workflow/` or `ClusterWorkflowEngine.ts`). `Clock` and `Random` are services, so a test can seed them (`fx:packages/effect/src/Random.ts:69,304`) | grep, as stated |

Exactly-once vs at-least-once: activity *results* are recorded once per `name/attempt`; activity
*bodies* are at-least-once (suspension and crash cases above). Queues are at-least-once.
Concurrency and rate keys: `Semaphore`, `PartitionedSemaphore`, entity `concurrency` and
`mailboxCapacity` (§13).

## 7. Events and integrations

- **Pub/sub in process**: `PubSub.bounded/dropping/sliding/unbounded`, `subscribe` is scoped
  (`fx:packages/effect/src/PubSub.ts:371-508,1230`). `effect/eventlog`'s journal publishes local
  changes as a `PubSub` subscription (`fx:packages/effect/src/eventlog/EventJournal.ts:104`).
- **Database change events**: n/a (no CDC, no LISTEN/NOTIFY helper found).
- **Outgoing webhooks** (signing, delivery log): n/a. The pieces exist (`HttpClient`,
  `retryTransient`, `PersistedQueue` as a delivery log with dead letters) but nothing assembles
  them.
- **Incoming webhooks**: n/a for signature checks. `DurableDeferred` tokens are the "resume a
  workflow from outside" hook (`DurableDeferred.ts:439-664`); `WorkflowProxy.toHttpApiGroup`
  exposes execute/discard/resume as HTTP POSTs (`fx:packages/effect/src/workflow/WorkflowProxy.ts:1-12,146`).

## 8. Messaging

**n/a.** No email, SMS, push or in-app notification code. (`effect/ai` has language-model clients
and an MCP server, §19, not messaging.)

## 9. Files

- **Multipart**: streamed parsing; limits are context references `MaxParts`, `MaxFieldSize`,
  `MaxFileSize` (`fx:packages/effect/src/http/Multipart.ts:884-930`). `toPersisted` writes file
  parts into a scoped temporary directory that is deleted when the scope closes
  (`Multipart.ts:710-760`). `HttpApiEndpoint` payloads can be multipart (`fx:packages/effect/HTTPAPI.md:1052-1112`).
- **Static files and ETags**: `HttpStaticServer.make/layer`, `Etag.layer` / `layerWeak`
  (`fx:packages/effect/src/http/HttpStaticServer.ts:71,241`; `Etag.ts:122,140`).
- Resumable uploads, signed URLs, image transforms, access rules, scanning, CDN, quotas: **n/a**.

## 10. Realtime

- **Streams over the wire**: RPC procedures with `stream: true` (`fx:packages/effect/src/rpc/Rpc.ts:941-985`)
  over WebSocket (`RpcServer.ts:1019-1058`); `HttpApi` streaming responses and Server-Sent Events
  (`fx:packages/effect/HTTPAPI.md:1843-2005`).
- **Invalidation**: `Reactivity` is "process-local invalidation for connecting writes to dependent
  reads": `mutation(keys, effect)` invalidates keys on success; `query`/`stream` re-run when their
  keys change (`fx:packages/effect/src/reactivity/Reactivity.ts:1-10,52-70,248-330`).
- **Client state**: `Atom`, `AtomRpc`, `AtomHttpApi` (`fx:packages/effect/src/reactivity/`), with
  React/Solid/Vue bindings (`fx:packages/atom/`).
- **Local-first event log** (`effect/eventlog`): typed events with a `primaryKey`
  (`Event.ts:1-15`); a journal (memory or IndexedDB, `EventJournal.ts:395-559`); entries are ids,
  event tag, primary key and binary payload (`EventJournal.ts:298-303`); entry ids are **UUIDv7 from
  the writer's clock** (`EventJournal.ts:270-271`); remote replicas sync by sequence number,
  encrypted by default (`EventLogRemote.ts:1-10`, `EventLogEncryption.ts`). On the server, entries
  are sorted by id, "conflicts" are later entries with the same event and primary key, the handler
  sees them, and the batch is written in one transaction (`EventLogServerUnencrypted.ts:130-147`,
  `:417-445`). A handler failure fails the whole write with `code: "InternalServerError", message:
  "Persistence failure"` (`:214-228`). Compaction rewrites a key's entries (`EventLog.ts:596`).
- Presence: **n/a**.

## 11. Functions and compute

Effect runs wherever its platform package runs: Node, Bun, Deno, browser
(`fx:packages/platform/`), Cloudflare Durable Objects and D1 through the SQL drivers
(`fx:packages/sql/sqlite-do`, `d1`), and Web Workers (`fx:packages/effect/src/workers/`,
`RpcClient.makeProtocolWorker` `RpcClient.ts:1282`). `HttpRouter.toWebHandler` turns a layer into
`(request: Request) => Promise<Response>` plus `dispose()` for serverless and edge hosts
(`fx:packages/effect/src/http/HttpRouter.ts:1367-1430`). The core bundles to "~6.3 KB (minified +
gzipped)" (`MIGRATION.md`). Isolation, cold starts and limits are the host's: **n/a**.

## 12. Configuration, secrets and environments

```ts
const seed = yield* Config.Redacted("AUTHORITY_SEED")
const port = yield* Config.Port("PORT").pipe(Config.withDefault(8080))
```
- `Config` constructors: `String`, `Int`, `Port`, `Boolean`, `Duration`, `URL`, `Literal(s)`,
  `Redacted`, `schema(codec)`, `all`, `nested`, `withDefault`, `option`
  (`fx:packages/effect/src/Config.ts:411-1577`).
- `ConfigProvider` is a `Context.Reference` (`ConfigProvider.ts:342`): `fromEnv` (reads
  `process.env` and `import.meta.env`, `:926-937`), `fromDotEnv` (`:1200`), `fromDir` (one file per
  key, the layout of Kubernetes secret mounts, `:1271`), `fromUnknown` (`:780`), `orElse`,
  `nested`, `constantCase` (`:481-621`).
- `Redacted.make(value, { label })` keeps the value in a `WeakMap`; `toString` and `toJSON` print
  `<redacted>`; `Redacted.value` reads it (`fx:packages/effect/src/Redacted.ts:187-245`). Security
  credentials arrive redacted (`HttpApiSecurity.ts:67-96`).
- Rotation, a secrets store, environments and preview environments: **n/a**.

## 13. Reliability

| Concern | Effect | Code |
|---|---|---|
| timeouts | `Effect.timeout`, `timeoutOrElse` | `fx:packages/effect/src/Effect.ts:4563,4640` |
| retries | `Schedule` + `Effect.retry` (§6) | |
| HTTP client retries | `HttpClient.retryTransient({ retryOn, while, schedule, times })`; transient = timeout, transport error, or status 408, 429, 500, 502, 503, 504 | `fx:packages/effect/src/http/HttpClient.ts:951-1035`, `:1858-1876` |
| client-side rate limits | `HttpClient.withRateLimiter`: reads `limit`/`remaining`/`reset`/`Retry-After` headers, retries 429 through the limiter (unlimited unless `times`), adaptive learning | `HttpClient.ts:1080-1160` |
| server-side rate limits | `RateLimiter.consume({ key, limit, window, algorithm: "fixed-window" \| "token-bucket", onExceeded: "delay" \| "fail", tokens })` → `{ delay, limit, remaining, resetAfter }`; stores: memory, Redis | `fx:packages/effect/src/persistence/RateLimiter.ts:49-92,263-300,501-530,723,944` |
| caching | `Cache.make({ lookup, capacity, timeToLive })`: shares an in-flight lookup per key, caches failures too, TTL may depend on the `Exit` | `fx:packages/effect/src/Cache.ts:1-10,194-310` |
| request batching | `RequestResolver.make`, `makeGrouped({ key, resolver })`, `batchN`, `setDelay`; `Effect.request(req, resolver)` | `fx:packages/effect/src/RequestResolver.ts:237,295-310,633,790`; `Effect.ts:8513` |
| concurrency limits | `Semaphore.make(n)`, `withPermits`; `PartitionedSemaphore` shares one permit pool across partition keys "without one busy group monopolizing released permits" | `fx:packages/effect/src/Semaphore.ts:365-439`; `PartitionedSemaphore.ts:1-10,349-530` |
| backpressure | `Queue.bounded/dropping/sliding` (`fx:packages/effect/src/Queue.ts:519-630`); entity `mailboxCapacity` (§6) | |
| fallbacks | `ExecutionPlan`: ordered steps, each a layer with attempts and a schedule | `fx:packages/effect/src/ExecutionPlan.ts:1-10,171`; `Effect.ts:4387` |
| circuit breakers | **n/a** (no match outside a test arbitrary) | |
| graceful shutdown | `NodeRuntime.runMain` interrupts the main fiber on `SIGINT`/`SIGTERM`, which closes every scope in reverse; then the teardown picks the exit code (`fx:packages/platform/node-shared/src/NodeRuntime.ts:22-58`). `NodeHttpServer` stops listening in a scope finalizer, with `gracefulShutdownTimeout` default 20 s (`fx:packages/platform/node/src/NodeHttpServer.ts:97-124`). `ManagedRuntime.dispose()` closes everything (`ManagedRuntime.ts:338-350`) | as cited |
| health and readiness | **n/a** for apps (docs only show a hand-written `/health` route, `HttpRouter.ts:479`). Cluster has `RunnerHealth` (ping or Kubernetes pod readiness) for its runners (`fx:packages/effect/src/cluster/RunnerHealth.ts:1-50`) | |

## 14. Errors

**Two channels.** `Cause<E>` holds `reasons: Array<Fail<E> | Die | Interrupt>`
(`fx:packages/effect/src/Cause.ts:75-78,144,326-388`):
- `Fail<E>`: an expected, typed error in the `E` type parameter (`Effect.fail`, `Effect.ts:1506`).
- `Die`: a **defect**, untyped (`Effect.die`, `:1635`; a thrown exception inside `Effect.sync`).
  `catchTag`/`catchTags` don't see defects (`:2743`, `:2842`); `catchDefect` does (`:3311`).
- `Interrupt`: cancellation.

Typed errors are classes: `Data.TaggedError("NotFound")<{ … }>` (`fx:packages/effect/src/Data.ts:761`)
or schema-backed `Schema.TaggedError<Self>()("NotFound", fields, { httpApiStatus: 404 })`
(`fx:packages/effect/src/Schema.ts:15141-15160`).

**HTTP mapping.**
- A declared error schema carries `httpApiStatus` (`HttpApiSchema.status(code)` sets it,
  `fx:packages/effect/src/http-api/HttpApiSchema.ts:143-146`); the builder encodes errors against
  the endpoint's error schemas (`HttpApiBuilder.ts:906-911`).
- Predefined: `BadRequest` 400 … `ServiceUnavailable`, plus `*NoContent` variants
  (`HttpApiError.ts:44-449`).
- Any value implementing `HttpServerRespondable` chooses its own response
  (`fx:packages/effect/src/http/HttpServerRespondable.ts:27-52`).
- Request decode errors → empty 400 and are not reported; response encode errors → 500 and are
  reported (`HttpApiError.ts:470-506`).
- Undeclared failures and defects become 500 (`HttpApiBuilder.ts:906-911` dies on what it can't
  encode).

**Reporting.** `ErrorReporter` receives non-interrupt causes from `Effect.withErrorReporting`
boundaries; errors opt out with the `ErrorReporter.ignore` symbol or set `severity` and
`attributes` (`fx:packages/effect/src/ErrorReporter.ts:1-10,234-536`; `Effect.ts:4416`).

**RPC.** Each `Rpc.make` declares `success`, `error` and a `defect` schema (default
`Schema.Defect()`), so defects cross the wire in a known shape (`fx:packages/effect/src/rpc/Rpc.ts:941-966`).

## 15. Observability

- **Tracing**: every `Effect.fn("name")` and `Effect.withSpan` makes a span
  (`fx:packages/effect/src/Effect.ts:13680`, `:8388`). `Tracer` is a context reference you replace
  (`fx:packages/effect/src/Tracer.ts:372,455,632`). HTTP propagates W3C `traceparent` and B3
  (`fx:packages/effect/src/http/HttpTraceContext.ts:37-60`); `HttpMiddleware.tracer` and `logger`
  (`HttpMiddleware.ts:150,223`). RPC servers name spans with `spanPrefix`
  (`RpcServer.ts:531-540`).
- **Metrics**: `Metric.counter`, `gauge`, `histogram({ boundaries })`, `summary`, `frequency`,
  `timer`, `withAttributes` (`fx:packages/effect/src/Metric.ts:2083-2867`). Cluster ships its own
  (`ClusterMetrics.ts`).
- **Logging**: `Effect.log`/`logInfo`, `annotateLogs`, `withLogSpan`
  (`Effect.ts:13779-14135`); loggers `consolePretty`, `consoleJson`, `consoleLogFmt`, `batched`,
  `tracerLogger` (logs become span events) (`fx:packages/effect/src/Logger.ts:702-999`).
- **Export without the OpenTelemetry SDK**: `Otlp.layer({ baseUrl, resource, … })` sends logs,
  metrics and traces over OTLP/HTTP, batched, with a shutdown timeout
  (`fx:packages/effect/src/observability/Otlp.ts:37-70`); `PrometheusMetrics.ts`. With the SDK:
  `@effect/opentelemetry` `NodeSdk.layer` (`fx:packages/opentelemetry/src/NodeSdk.ts:113`).
- **DevTools**: a client that streams spans and metrics to the Effect editor extension
  (`fx:packages/effect/src/devtools/`).
- Audit logs, request ids and dashboards: **n/a** (no request-id middleware in
  `HttpMiddleware.ts`).

## 16. API surface

- **REST**: `HttpApi` (§2). **OpenAPI** is generated from the same values:
  `OpenApi.fromApi(api)` (`fx:packages/effect/src/http-api/OpenApi.ts:300`), annotations via
  `OpenApi.Title`, `Summary`, `Deprecated`, `Exclude`, `Transform` (`OpenApi.ts:42-200`); served at
  `openapiPath` (`HttpApiBuilder.ts:66-70`); UIs `HttpApiScalar.layer`, `HttpApiSwagger.layer`
  (`HttpApiScalar.ts:216`, `HttpApiSwagger.ts:64`).
- **Typed client derived from the definition**: `HttpApiClient.make(api, { baseUrl })`
  (`fx:packages/effect/src/http-api/HttpApiClient.ts:524`). Middleware client halves run on it
  (`HttpApiMiddleware.ts:528`).
- **RPC**: `Rpc.make(tag, { payload, success, error, defect, stream, primaryKey })`
  (`fx:packages/effect/src/rpc/Rpc.ts:941`), `RpcGroup.make` (`RpcGroup.ts:411`), `RpcServer.layer`
  / `layerHttp` / `toHttpEffect` (`RpcServer.ts:839-1330`), `RpcClient.make` (`RpcClient.ts:641`).
  Serializations: JSON, NDJSON, JSON-RPC, binary (`RpcSerialization.ts:129-656`).
  `RpcMiddleware.Service` has a server half that gets `{ client, requestId, rpc, payload, headers }`
  and a client half that can rewrite the outgoing request (`RpcMiddleware.ts:40-120,278,347-368`).
- **GraphQL**: n/a. **Versioning**: n/a (no API versioning helper).
- **CORS**: `HttpMiddleware.cors(options)` (`fx:packages/effect/src/http/HttpMiddleware.ts:366`) and
  `HttpRouter.cors` (`HttpRouter.ts:1210`). **CSRF**: n/a (no match for `csrf`/`xsrf`).

## 17. Operations

- **CLI framework**: `effect/cli` (`Command`, `Flag`, `Argument`, `Prompt`, completions)
  (`fx:packages/effect/src/cli/`). Effect ships no ops CLI of its own.
- **Local development**: DevTools (§15). **Admin dashboard/studio**: n/a.
- **Deployment**: cluster runners on Kubernetes (`K8sHttpClient.ts`, `RunnerHealth` with pod
  readiness), or one process with `SingleRunner.layer` (`fx:packages/effect/src/cluster/SingleRunner.ts:61`).
- Backups, point-in-time recovery, import/export, self-hosting: n/a (a library; you host it).

## 18. Testing

| Tool | Does | Code |
|---|---|---|
| `TestClock` | virtual time: `adjust(duration)`, `setTime(ms)`, `withLive` | `fx:packages/effect/src/testing/TestClock.ts:244-580` |
| `@effect/vitest` | `it.effect` runs with `TestClock` + `TestConsole`; `it.live`; `layer(L)("suite", (it) => …)` shares a layer per suite, nestable; `flakyTest`; `prop` | `fx:packages/vitest/src/index.ts:193-323`; test env `fx:packages/vitest/src/internal/internal.ts:57-59` |
| `Layer.mock(Service, partial)` | a partial fake; calling an unimplemented method fails with `UnimplementedError` naming the service and method | `fx:packages/effect/src/Layer.ts:2306-2330` |
| layer substitution | provide a different layer for the same service key | §2 |
| `HttpApiTest.groups(api, ["users"])` | an in-memory client for chosen groups; other groups fail if called | `fx:packages/effect/src/http-api/HttpApiTest.ts:33-60` |
| `RpcTest.makeClient` | in-memory RPC client | `fx:packages/effect/src/rpc/RpcTest.ts:28` |
| `Entity.makeTestClient`, `TestRunner.layer` | entities without a cluster | `fx:packages/effect/src/cluster/Entity.ts:619`, `TestRunner.ts:31` |
| `WorkflowEngine.layerMemory` | workflows in memory | `fx:packages/effect/src/workflow/WorkflowEngine.ts:664` |
| `Random.withSeed` | deterministic randomness | `fx:packages/effect/src/Random.ts:304` |
| real infrastructure | the repo's own SQL tests run against containers (`fxs:docker-compose.yaml` in the archived repo) — not a published utility | **UNVERIFIED** for v4 main |

## 19. Everything else

- **AI**: `effect/ai` (`LanguageModel`, `Chat`, `Tool`, `Toolkit`, `EmbeddingModel`, `McpServer`)
  and provider packages (`fx:packages/effect/src/ai/`, `fx:packages/ai/`).
- **Schema**: `effect/Schema` (decoding, encoding, JSON Schema, OpenAPI) is the backbone of every
  module above.
- Search, vectors (beyond embeddings), i18n, feature flags, payments, analytics, GDPR erasure:
  **n/a**.

## 20. Public API catalog

| Package · module | Export | Signature (abridged, as declared) | Purpose |
|---|---|---|---|
| `effect` · Context | `Service` | `<Self, Shape>() => (id, options?: { make? }) => ServiceClass` (`Context.ts:201`) | declare a service key |
| `effect` · Context | `Reference` | `<S>(key, { defaultValue }) => Reference<S>` (`Context.ts:1327`) | service with a default |
| `effect` · Layer | `effect` | `(tag, effect) => Layer<I, E, Exclude<R, Scope>>` (`Layer.ts:1012`) | build a service, scoped |
| `effect` · Layer | `launch` | `(layer) => Effect<never, E, RIn>` (`Layer.ts:2209`) | run a server layer forever |
| `effect` · Layer | `mock` | `(service, partial) => Layer<I>` (`Layer.ts:2306`) | partial test fake |
| `effect` · ManagedRuntime | `make` | `(layer, { memoMap? }) => ManagedRuntime<R, ER>` (`ManagedRuntime.ts:286`) | run effects from plain async code |
| `effect` · Effect | `fn` | `(name, options?) => (body) => traced fn` (`Effect.ts:13680`) | traced function |
| `effect` · Effect | `retry` | `(self, Schedule \| { schedule, times, while, until })` (`Effect.ts:4089`) | retry typed failures |
| `effect` · Effect | `acquireRelease` | `(acquire, release) => Effect<A, E, R \| Scope>` (`Effect.ts:6588`) | resource with finalizer |
| `effect` · Schedule | `exponential`, `jittered`, `cron`, `upTo` | (`Schedule.ts:850,1093,678,1294`) | retry and repeat policies |
| `effect` · Config | `Redacted`, `Port`, `schema` | `(name?) => Config<…>` (`Config.ts:1447,1370,834`) | typed config |
| `effect` · Redacted | `make`, `value` | `(value, { label? }) => Redacted<T>`; `(r) => T` (`Redacted.ts:187,245`) | secrets that don't print |
| `effect` · Cache | `make` | `({ lookup, capacity, timeToLive? }) => Effect<Cache>` (`Cache.ts:292`) | keyed cache, in-flight dedupe |
| `effect` · RequestResolver | `makeGrouped` | `({ key, resolver }) => RequestResolver<A>` (`RequestResolver.ts:295`) | batch by key |
| `effect` · PartitionedSemaphore | `make` | `({ permits }) => Effect<PartitionedSemaphore<K>>` (`PartitionedSemaphore.ts:349`) | fair permits across keys |
| `effect/persistence` | `RateLimiter.consume` | `({ key, limit, window, algorithm?, onExceeded?, tokens? }) => Effect<ConsumeResult, RateLimiterError>` (`RateLimiter.ts:49-60`) | keyed rate limits |
| `effect/persistence` | `PersistedQueue.offer` / `take` | `(value, { id }) => Effect<string>`; `(f) => Effect<XA>` (`PersistedQueue.ts:86,108`) | durable at-least-once queue |
| `effect/http-api` | `HttpApiEndpoint.get/post/…` | `(id, path, { params?, query?, headers?, payload?, success?, error? })` (`HttpApiEndpoint.ts:1048`) | declare an endpoint |
| `effect/http-api` | `HttpApiMiddleware.Service` | `<Self, { provides?, requires? }>()(id, { error?, security?, requiredForClient? })` (`HttpApiMiddleware.ts:340`) | middleware, security |
| `effect/http-api` | `HttpApiBuilder.group`, `layer` | (`HttpApiBuilder.ts:130,66`) | implement and serve |
| `effect/http-api` | `OpenApi.fromApi` | `(api, options?) => OpenAPISpec` (`OpenApi.ts:300`) | OpenAPI document |
| `effect/http-api` | `HttpApiClient.make` | `(api, { baseUrl? }) => Effect<Client>` (`HttpApiClient.ts:524`) | derived client |
| `effect/http` | `HttpRouter.toWebHandler` | `(layer, options?) => { handler(request): Promise<Response>; dispose() }` (`HttpRouter.ts:1367`) | fetch-style handler |
| `effect/http` | `HttpClient.retryTransient` | `({ retryOn?, while?, schedule?, times? })` (`HttpClient.ts:951`) | retry 408/429/5xx |
| `effect/rpc` | `Rpc.make` | `(tag, { payload?, success?, error?, defect?, stream?, primaryKey? })` (`Rpc.ts:941`) | declare an RPC |
| `effect/sql` | `SqlClient.withTransaction` | `(effect) => Effect<A, E \| SqlError, R>` (`SqlClient.ts:61`) | ambient transaction |
| `@effect/sql-pg` | `PgMigrator.run` | `({ loader, schemaDirectory?, table? })` (`PgMigrator.ts:35`) | forward-only migrations |
| `effect/cluster` | `Entity.make` | `(type, rpcs) => Entity` (`Entity.ts:460`) | sharded entity |
| `effect/cluster` | `Singleton.make` | `(name, run, { shardGroup? }) => Layer` (`Singleton.ts:48`) | one fiber per cluster |
| `effect/cluster` | `ClusterCron.make` | `({ name, cron, execute, shardGroup?, calculateNextRunFromPrevious?, skipIfOlderThan? }) => Layer` (`ClusterCron.ts:45`) | durable cron |
| `effect/workflow` | `Workflow.make` | `(tag, { payload, idempotencyKey, success?, error?, suspendedRetrySchedule? })` (`Workflow.ts:442`) | durable workflow |
| `effect/workflow` | `Activity.make` | `({ name, success?, error?, execute, interruptRetryPolicy? })` (`Activity.ts:135`) | memoized step |
| `effect/workflow` | `DurableClock.sleep` | `({ name, duration, inMemoryThreshold? })` (`DurableClock.ts:74`) | durable sleep |
| `effect/workflow` | `DurableDeferred.make` / `await` / `token` | (`DurableDeferred.ts:89,137,439`) | wait for an external signal |
| `effect/eventlog` | `EventLog.makeClient`, `EventLogServerUnencrypted.layer` | (`EventLog.ts:1059`, `EventLogServerUnencrypted.ts:839`) | local-first event log |
| `effect/observability` | `Otlp.layer` | `({ baseUrl, resource?, headers?, … }) => Layer` (`Otlp.ts:37`) | OTLP export |
| `@effect/platform-node` | `NodeRuntime.runMain` | `(effect, { teardown?, disableErrorReporting? }) => void` (`NodeRuntime.ts:22`) | main with signal handling |
| `@effect/vitest` | `it.effect`, `layer` | (`index.ts:198,249`) | Effect-aware tests |

---

## 21. Gaps for syncmesh

Read against EC: model and roles (§1–5), procedures (§9), ingest and the queue (§12–13), the
server, errors and observability (§20–22), the public API (§23), still-open items, build order and
scale (§28–31).

### 21.1 The replay question: `@effect/workflow` vs syncmesh's judged replay

Both systems run a handler, then run it again later and need the second run to agree. They agree
for different reasons and on different state.

| | `@effect/workflow` | syncmesh (EC §4, §9.5, §13.4) |
|---|---|---|
| Why the second run happens | the process stopped, suspended or moved; the code continues where it was | the authority judges a write the device already applied |
| State on the second run | the **same** history: completed activity results are read back, not recomputed (`ClusterWorkflowEngine.ts:626-664,874`) | **different** state on purpose: authoritative rows, after other writers. Recomputing is the point; a different result is a `corrected` verdict |
| What must be deterministic | the *sequence of activity names*, and whatever chooses them. Code between activities re-runs and may repeat side effects (`Activity.ts:123-129`) | the whole `.handler`: same input, `id()`, `now` and state ⇒ same effects (EC §9.5; §28 item 3) |
| Unit of memoization | an activity, keyed by name and attempt (`:874`) | the event: one signed event, one final verdict (EC §2 inv. 2, 5) |
| Time and ids | not provided; `DurableClock.sleep` is the only durable time (`DurableClock.ts:74-118`); `Clock`/`Random` are swappable services but the engine doesn't swap them | `now` and `id()` derived from the event (EC §4 "Determinism") — stronger |
| Enforcement | none | a lint rule; can't catch iteration order of an unordered query (EC §28 item 3) |
| Code changes while runs are in flight | **no versioning API** at all (grep, §6). Renaming an activity re-runs it; changing what precedes it changes which names a replay reaches | the same problem, named: a week-old write judged by today's handler (EC §28 item 7, §30.3 #9) |
| Side effects | an activity runs once per attempt, its result is persisted; external APIs get `Activity.idempotencyKey` (`Activity.ts:265-285`) | unsolved: "an email or a charge can run and then roll back, or run twice on retry" (EC §28 item 8) |
| Undoing | `withCompensation` finalizers when the workflow fails (`Workflow.ts:936-961`) | rollback recomputes from the certified base (EC §2 inv. 7); refusal cascades (§13.4) |

What follows for syncmesh:
1. **Don't adopt the workflow replay model for `.handler`.** Memoizing a handler's reads would
   defeat the judgment: the authority *must* recompute against its own state. Effect's model fits
   only the part of `.server` that talks to the outside world.
2. **Do adopt named, memoized steps for `.server` side effects** (EC §28 item 8). This is the one
   place syncmesh needs exactly Effect's activity semantics. See G1.
3. **Effect gives no answer to versioning** (EC §30.3 #9). Its tolerance comes only from keying by
   name. syncmesh should keep its own plan (a procedure version in the core, old versions kept for
   a window, or accept-by-effects) and take one lesson: key anything persisted by a stable name
   chosen by the developer, never by position or by a build hash alone, so a harmless refactor
   doesn't change the key.
4. **Determinism helpers.** Effect makes time and randomness services (`Random.ts:69,304`,
   `Clock.ts`), which is the right shape; syncmesh already does this for `now` and `id()`. Add a
   seeded `random()` to the `.handler` context, derived from the event like `id()`, so "pick a
   random colour" doesn't need a lint exception. Effect has nothing to steal for *detecting*
   non-determinism; a dev-mode double run (run `.handler` twice on the device against the same
   snapshot and compare effects) would catch the unordered-query case that the lint can't.

### 21.2 Capability gaps

Ordered by how much a production backend needs them.

| # | Capability | Effect (dossier §) | Nearest EC | Verdict and shape |
|---|---|---|---|---|
| G1 | **Side effects after a verdict: outbox, dead letters, idempotency keys** | `PersistedQueue` with id dedupe, `maxAttempts`, dead-letter records, at-least-once, joins the ambient SQL transaction; `Activity` memoizes by `name/attempt`; `Activity.idempotencyKey` (§6) | §28 item 8 (`after(() => …)` named, not designed); §9.7 idempotency key | **Steal + adapt.** `.server(async ({ after }) => { after("email", () => sendReceipt(…)) })`. `after` writes an outbox row **in the same transaction as the verdict** and only for `accepted`/`corrected` (a `refused` event never fires it). Key = `(eventId, name)`, plus attempt for the external idempotency key, like `Activity.idempotencyKey`. At-least-once, `maxAttempts`, dead letters visible in devtools and `$recovery`. Mesh change: an event can be judged days after it was written, and the same event can arrive at the authority many times (relays, retries); the outbox row is keyed by event id, so a re-delivered event that is already judged never re-fires |
| G2 | **Defect vs. declared failure in the replay** | `Cause` separates `Fail` (typed) from `Die` (defect); defects aren't caught by `catchTag`, map to 500, go to `ErrorReporter`; workflows can `SuspendOnFailure` and `resume` later (§6, §14) | §9.5 and §4 decide only "throws a **declared** error ⇒ refused"; §21 lists errors; `@syncmesh/result` already exports `Panic` and `UnhandledException` (§24) | **Adapt.** EC must say what an *undeclared* throw in `.server` or `.handler` does on the authority. Refusing would let a server bug (a null deref after a deploy) permanently refuse offline users' writes. Rule: a declared error ⇒ `refused`; a `Panic`/undeclared throw ⇒ **not a verdict**: park the event, report it (`onDefect` beside `onTelemetry`), retry with backoff, and let an operator re-judge after a fix (Effect's `SuspendOnFailure` + `resume`). Same for SQL errors that are retryable by type |
| G3 | **Scheduled jobs and singletons** | `ClusterCron`: one persisted message per run time (dedupe = ISO time), `DeliverAt`, `skipIfOlderThan` (default 1 day), next run scheduled with retry; `Singleton` on a shard lock (§6) | §20 `setInterval(() => server.api.issues.sweepStale(…))`; §30.3 #10 "scheduled jobs reuse the advisory-lock lease"; §9.9 watchdogs removed | **Steal.** `createServer({ schedules: { sweepStale: { cron: "0 * * * *", call: (api) => api.issues.sweepStale({ workspaceId }) } } })`, with the cron parsed once into a typed value. One instance runs each via the §13.7 advisory-lock lease; the run row is keyed by `(name, scheduledFor)` so a failover doesn't run it twice; `skipIfOlderThan` as a `Temporal.Duration`. Each run is a `.server` call, so its writes are authority events in the checkpoint like any other. Without Effect: a ~150-line module plus a cron parser |
| G4 | **Retry policy as one value, retryability on the error type** | `Schedule` composes `exponential`, `jittered` (×0.8–1.2), `upTo`, `spaced`, `min`; `HttpClient.retryTransient` with a fixed transient set; `Retry-After`; `SqlError` reasons carry `isRetryable` (§3, §6, §13) | §13.8 "jittered backoff, bounded per event … class comes from the typed error"; §21 terminal vs retryable; `sm:packages/transport/src/admission.ts:120-175` (`createBackoff`, equal jitter) | **Steal, without Effect.** One `RetryPolicy` value (`{ first: Temporal.Duration, factor, cap, jitter: "equal" \| "full", times? }`) used by `queuedLink`, the outbox (G1), the queue (§13.8) and transports, instead of one-off backoffs. Put `retryable` on the `TaggedError` class (as `SqlError` does), decided once at the driver boundary (SQLSTATE `40001`/`40P01` ⇒ retryable), which satisfies EC's "never from message text" rule. Honour `Retry-After` from the authority on `RateLimited` |
| G5 | **Per-user rate limits** | `RateLimiter.consume({ key, limit, window, algorithm, onExceeded: "delay" \| "fail" })` with memory and Redis stores; result carries `remaining` and `resetAfter` (§13) | §28 item 11 "per-user rate limits"; §12 `drop` ⇒ rate-limit the sender; §21 `RateLimited` | **Steal for the HTTP door and `.server`-only calls; adapt for `.handler` events.** `procedure().rateLimit({ key: ({ principal }) => principal.account, limit: 100, per: Temporal.Duration.from({ minutes: 1 }) })`, enforced in `createServer` before `.server` runs, answering `RateLimited` with `Retry-After`. A `.handler` write was already accepted on the device (EC §2 inv. 1), so limiting it at ingest must **throttle or park, never refuse**: refusing a week of offline work because it arrived in one burst loses data. Ingest limits belong per link or device (§12), not per account |
| G6 | **Graceful shutdown order** | `runMain` interrupts on `SIGINT`/`SIGTERM`; scopes close in reverse; HTTP server close with a 20 s grace; `ManagedRuntime.dispose`, `await using` (§13) | §20 `stop()` shipped, order unspecified; §13.7 "checkpoints are fsynced before emission", one checkpoint writer per partition by lease; §15 close codes | **Steal the shape.** Specify `server.stop({ grace })` and make `Server` `AsyncDisposable`: (1) stop accepting HTTP (503) and close WebSockets with a 4500+ code so devices reconnect elsewhere; (2) drain in-flight ingest and `.server` transactions; (3) write and fsync a final checkpoint for partitions it leads; (4) release advisory-lock leases so another instance takes over at once rather than after expiry; (5) flush the outbox claim and telemetry. Build it with TS's `AsyncDisposableStack`; no Effect needed. Add a signal helper for Node/Bun |
| G7 | **Config and secrets** | `Config` + `ConfigProvider` (env, `.env`, a directory of files for Kubernetes secrets), `Redacted` that prints `<redacted>` in `toString`/`toJSON`/inspect (§12) | §20 example: `hexToBytes(process.env.ISSUER_SEED!)`; §28 item 9 key rotation | **Steal, without Effect.** A `Redacted<T>` in `@syncmesh/kernel` (a `WeakMap`-backed wrapper, ~30 lines) used for seeds, the issuer key and DB URLs, so they never reach logs, `onTelemetry` or devtools. `createServer` validates its options at boot with Standard Schema and fails with one typed error listing every missing value. Rotation stays EC's open item; Effect has nothing for it |
| G8 | **Middleware with client and server halves; typed server context** | `HttpApiMiddleware` and `RpcMiddleware` both have a server half that can `provide` a service (`CurrentUser`) and a client half (`layerClient`, `requiredForClient`) (§2, §16) | §28 item 11: `.use(mw)` with client and server halves; `createServer({ context })` typed into `.server`; D5 (`principal` optional) | **Steal + adapt.** `procedure().use(middleware({ client: ({ next }) => …, server: ({ ctx, next }) => next({ ...ctx, tenant }) }))`, with what the server half adds appearing in the `.server` context type (Effect's `provides`). Mesh change: for a `.handler` procedure the server half runs **at judgment time**, possibly days later, with no `request` (EC §9.5 `request?`); it sees the principal from the grant at `basis`. So a middleware that reads a header can only guard `.server`-only procedures; the type should say so. A middleware that `provides` a principal also answers D5 |
| G9 | **Tracing across the offline gap; backend metrics** | spans per `Effect.fn`; W3C `traceparent` and B3 propagation; OTLP exporter for logs, metrics and traces without the SDK; `Metric` counters and histograms; `ErrorReporter` (§14, §15) | §22 `$status`/`$inspect`; `onTelemetry` (§20); §30.3 #10 "OpenTelemetry metrics: checkpoint lag, park depth, replay latency, refusal rate" | **Adapt.** One span per procedure step on each side, but the device write and the authority's judgment are **separate traces linked by event id** (span links), not parent and child: they can be days apart and cross relays. Trace ids never go into the signed core (author-chosen, and they would leak to every peer, EC §2 inv. 8, §30.3 #7); they travel beside the body, toward the authority only. Ship an `onTelemetry` → OTLP adapter package rather than an SDK dependency. Metrics to add: verdicts by outcome and `RefusalReason`, replay latency, `corrected` rate per procedure (a non-determinism alarm, §28 item 3), outbox depth and dead letters (G1), checkpoint lag |
| G10 | **Group commit and fair per-partition concurrency** | `RequestResolver.makeGrouped({ key })` batches requests by key per tick; `setDelay`, `batchN`; `PartitionedSemaphore` shares permits across keys fairly (§13) | §30.3 #4 serialize per partition, group commit, `appendBatch` 2.7× faster | **Steal internally** (no app-facing change). An ingest batcher keyed by partition: collect events arriving in the same tick (or ≤ N, or ≤ a few ms), judge and commit them in one transaction per partition. A fair permit pool caps total DB connections so one hot partition can't starve others. This is the mechanism; EC already has the policy |
| G11 | **Keyed cache with in-flight dedupe** | `Cache.make({ lookup, capacity, timeToLive })` shares one lookup per key and can set TTL per result (§13) | §12 verified grant cache (P3), §29 step 3 | **Steal the semantics.** The relay/authority grant cache: one verification per `(device, partition)` in flight, capacity-bounded, TTL = min(grant expiry, lease), failures cached briefly so a flood of bad frames costs one check. Effect not required |
| G12 | **Live updates for server-only queries** | `Reactivity`: mutations invalidate keys, queries and streams re-run; SQL client integration; RPC streams and SSE (§10) | §28 item 11 "live updates for server-only queries: streaming or invalidation" | **Adapt.** A `.server`-only query declares the tables it reads (`.reads([invoice])`); each committed checkpoint carries the changed `(table, partition)` set; the authority re-runs subscribed queries for affected partitions and pushes results over the link. Invalidation by checkpoint, not by every write, keeps it in step with the base (§13.2) |
| G13 | **Migrations** | forward-only, id-ordered, one transaction, Postgres `LOCK TABLE`, a concurrent runner no-ops; ids ≤ the latest are **silently skipped** (§3) | §6 "a breaking change is a new partition kind plus a `.server` migration procedure"; §28 item 12 (rename/split flow not written); §30.3 #10 schema evolution | **Adapt.** For the authority's own Postgres the Effect shape is right (or drizzle-kit, which syncmesh already uses), but fail on a lower unapplied id instead of skipping it. The hard part is not Effect's: devices hold data under the old schema for weeks, so a renaming migration needs an epoch and a re-base from a certified snapshot (§13.7), plus `.handler` versions (21.1 item 3). Effect offers nothing for device-side migration |
| G14 | **Durable waits and sagas** | `DurableDeferred` with external tokens; `DurableClock.sleep`; `withCompensation`; `WorkflowProxy` over HTTP (§6, §7) | §9.9 watchdogs ⇒ app code on a timer; §30.3 #10 cross-partition "saga" | **Skip a workflow engine.** In syncmesh the durable state is already the replicated rows: "wait for a manager's approval" is a row plus a `.server` procedure the approval write triggers; a timeout is a G3 schedule. Compensation is an authority correction write with `because` (§9.9). Revisit only if apps need multi-day external call chains, and then build them from G1 + G3 rather than a second replay engine |
| G15 | **Test doubles and time** | `TestClock.adjust`; `Layer.mock` partial fakes that fail with `UnimplementedError` naming the method; `@effect/vitest` per-suite layers; `HttpApiTest.groups` in-memory client; `WorkflowEngine.layerMemory` (§18) | §22, §23.8 `testMesh`, mock authority `advance(d)` | **Steal two things.** (1) Partial fakes for adapter contracts (`SqlDriver`, `Transport`, `BlobStore`) that throw `Unimplemented: SqlDriver.exec` instead of `undefined is not a function`. (2) An in-memory `server.fetch` client typed from the router, so tests call procedures without a port. EC's mock authority already covers time |
| G16 | **Upload limits and temp-file cleanup** | `MaxParts`, `MaxFieldSize`, `MaxFileSize`; multipart files land in a scoped temp dir deleted with the request (§9) | §19 blobs by instance; relay `DEFAULT_MAX_BLOB_BYTES` (§24) | **Steal limits for the HTTP blob door** (max size per partition, max parts), and stream to the blob store rather than buffering. Resumable uploads: neither has them; files-sdk is the reference (memory). |
| G17 | **Health and readiness** | none for apps; `RunnerHealth` for cluster runners only (§13) | none for the server (`$status` is device-side, §18) | **Add, not from Effect.** `/healthz` (process up) and `/readyz` (DB reachable, migrations at head, checkpoint chain loaded, and for the lease holder: last checkpoint younger than 2 × `checkpointEvery`) |
| G18 | **OpenAPI UI, CORS, CSRF** | Scalar/Swagger UI layers; `HttpMiddleware.cors`; no CSRF (§16) | §9.4 `server.openapi()`/`contractJson` shipped | **Small steal.** A docs route and a `cors` option on `createServer`. CSRF: neither has it; EC needs a stance because `caller` may read a Better Auth cookie (§20). Require a non-simple header (`x-request-id`, already used for idempotency, §9.7) on cookie-authenticated mutations |

### 21.3 Effect ideas that land without apps adopting Effect

syncmesh's public surface is plain `async` functions returning `better-result` values. None of
the items below needs `Effect` in an app's code. Effect itself could still be used *inside*
syncmesh's server (a `ManagedRuntime` behind `createServer`, `ManagedRuntime.ts:286`), but that
pulls an unstable-API dependency (`MIGRATION.md`) into the authority for features that are each a
few hundred lines; I'd copy the semantics, not import the library.

| Idea | Effect source | Lands in syncmesh as | Gap |
|---|---|---|---|
| retry policies are values | `Schedule` | `RetryPolicy` with `Temporal.Duration` | G4 |
| errors know if they're retryable | `SqlError` reasons' `isRetryable` | a `retryable` flag on `TaggedError` classes | G4 |
| defects are not failures | `Cause` `Fail` / `Die` | `Panic` ⇒ park, never refuse | G2 |
| secrets that can't print | `Redacted` | `Redacted<T>` in `@syncmesh/kernel` | G7 |
| config validated once, at boot | `Config` / `ConfigProvider.fromDir` | Standard Schema over `createServer` options and env | G7 |
| shutdown is scope closing | `Scope`, `runMain`, `ManagedRuntime.dispose` | `AsyncDisposableStack` behind `server.stop()` / `await using` | G6 |
| middleware provides typed context | `HttpApiMiddleware` `provides`; client halves | `.use(middleware({ client, server }))` | G8 |
| named, memoized side-effect steps | `Activity` + `Activity.idempotencyKey` | `after(name, fn)` + outbox | G1 |
| dedupe by caller-chosen key, at-least-once, dead letters | `PersistedQueue` | the outbox table | G1 |
| cron as durable, deduped runs | `ClusterCron` | `createServer({ schedules })` | G3 |
| keyed rate limiter with `resetAfter` | `RateLimiter` | `procedure().rateLimit(…)` | G5 |
| batch by key per tick | `RequestResolver.makeGrouped` | ingest group commit | G10 |
| fair permits across partitions | `PartitionedSemaphore` | ingest connection pool | G10 |
| cache with in-flight dedupe | `Cache` | grant cache | G11 |
| invalidation keys | `Reactivity` | checkpoint-driven re-runs | G12 |
| partial fakes that name the missing method | `Layer.mock` | `@syncmesh/testing` adapter fakes | G15 |
| time and randomness as context | `Clock`, `Random.withSeed` | `now`, `id()` (shipped design) + seeded `random()` | 21.1 |

### 21.4 What EC already does better

- **Effect's own local-first log (`effect/eventlog`) is weaker on every point EC cares about.**
  Entry ids are UUIDv7 from the writer's clock and order the log (`EventJournal.ts:270-271`;
  `EventLogServerUnencrypted.ts:131`, `:423-430`): an author-chosen input decides order, which EC
  §2 invariant 8 forbids. Authorization is one call per batch (`:199-212`), not EC's per-event
  ladder (§12). A handler failure fails the whole batch as `"Persistence failure"` (`:214-228`):
  there is no per-event typed verdict back to the author (EC §2 inv. 5, §21 `Refused`). There is no
  authority-signed, hash-chained checkpoint (EC §13.1), no peer-to-peer sync, and conflicts are
  left to each handler (`EventLog.ts:729-770`). Its encrypted server stores ciphertext it can't
  judge, the same trade-off EC states for sealed partitions (§28 item 2).
- **Idempotency.** EC's key includes `hash(input)` and a mismatch is `IdempotencyConflict` (§9.7).
  Effect's cluster dedupe returns the stored reply by key alone; I found no payload comparison
  (`SqlMessageStorage.ts:288-297`), so a reused key with a different payload silently gets the old
  answer.
- **Versioning is at least named.** EC lists handler versioning as a problem with candidate fixes
  (§30.3 #9); `@effect/workflow` has no API for it.
- **Determinism inputs.** EC derives `now` and `id()` from the event (§4); Effect's workflow body
  gets the live clock unless the developer avoids it.
- **Time types.** EC uses `Temporal.Duration` throughout (§13.6, §19, §20); Effect has its own
  `Duration` and millisecond `Clock` (`Schedule.ts:850-859`). Adopting Effect APIs at syncmesh's
  surface would conflict with the Temporal rule; another reason to copy semantics instead.

### 21.5 Not verified

- Whether `PersistedQueue.offer` inside `sql.withTransaction` really rolls back with the caller: I
  traced the ambient connection (`SqlClient.ts:178-186`) and that the SQL store uses the same client
  (`PersistedQueue.ts:1314`), but did not run it. The SQL store may also wrap its own
  `sql.withTransaction` (`:1573`), which would nest as a savepoint. **UNVERIFIED** by execution.
- Middleware order when an API-level `.middleware()` is called before groups are added: read from
  `HttpApi.ts:184-187`, not run.
- `fxs:docker-compose.yaml` suggests container-backed SQL tests; I didn't check how v4 `main` runs
  them. **UNVERIFIED**.
- Throughput or latency numbers for any of these modules: none read, none measured.
