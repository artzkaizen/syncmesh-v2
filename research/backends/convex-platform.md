# Convex (platform features): backend dossier

**Platform.** Convex, a hosted (and self-hostable) backend whose core is a reactive, transactional
document database driven by TypeScript functions. The sync core (queries, mutations, OCC, auth,
the WebSocket protocol, optimistic updates) is already covered in the engine dossier
`research/engines/convex.md` (cited below as **EDC §n**). This dossier covers what sits around
that core: the scheduler, crons, actions, HTTP actions, components, files, search, env vars, log
streams, export/import, deploy keys and preview deployments, plus the official components that fill
backend gaps (work pools, workflows, retries, rate limits, aggregates, migrations, email).

| Tag | Repo | Commit | Clone | Version |
|---|---|---|---|---|
| `be:` | https://github.com/get-convex/convex-backend (Rust backend, dashboard, system UDFs, self-host files) | `e462fccbf65d9fe5986ce3cec435180f657929e3` (2026-10-06) | `/tmp/convex-backend-20261006` | crates are `0.1.0` (`be:crates/local_backend/Cargo.toml`); no release number in the repo |
| `js:` | https://github.com/get-convex/convex-js (`convex` npm package, CLI) | `dcfed02bcecfb54578a57ad2704f77534a3a0530` (same SHA as EDC) | `/tmp/convex-js-20261006` | `convex` 1.46.0 (`js:package.json:4`) |
| `helpers:` | https://github.com/get-convex/convex-helpers | `fb16e5f5446f58c680f8d8f8416e90bb552d389b` | `/tmp/convex-helpers-20261006` | `convex-helpers` 0.1.127 (`helpers:packages/convex-helpers/package.json`) |
| `wp:` | https://github.com/get-convex/workpool | `59173b55a969f59e264c5cbaa5d94cc4ab9c1664` | `/tmp/convex-workpool-20261006` | `@convex-dev/workpool` 0.4.13 |
| `wf:` | https://github.com/get-convex/workflow | `045f5fcbf1aa5a5c85b56dc764b168c8b0e20a75` | `/tmp/convex-workflow-20261006` | `@convex-dev/workflow` 0.4.8 |
| `ar:` | https://github.com/get-convex/action-retrier | `3d05b94b30bf1ac76c972184301a61e0d13512d3` | `/tmp/convex-action-retrier-20261006` | `@convex-dev/action-retrier` 0.3.1 |
| `rl:` | https://github.com/get-convex/rate-limiter | `9055c9a60e5b3a271a37823b973f325979d87d88` | `/tmp/convex-rate-limiter-20261006` | `@convex-dev/rate-limiter` 0.4.0 |
| `agg:` | https://github.com/get-convex/aggregate | `74ec2b2f193c491cc219d5638acf6f2429769896` | `/tmp/convex-aggregate-20261006` | `@convex-dev/aggregate` 0.3.1 |
| `mig:` | https://github.com/get-convex/migrations | `d816dabeb1aa8e8c543c99d97cb8224abd430f2c` | `/tmp/convex-migrations-20261006` | `@convex-dev/migrations` 0.3.6 |
| `crons:` | https://github.com/get-convex/crons | `17c481645a54f68e55db2b06fb6f4bfd92d030a9` | `/tmp/convex-crons-20261006` | `@convex-dev/crons` 0.2.2 |
| `resend:` | https://github.com/get-convex/resend | `66d5a1561b4d736d954b823e8d883192ccfea454` | `/tmp/convex-resend-20261006` | `@convex-dev/resend` 0.2.8 |
| `sc:` | https://github.com/get-convex/sharded-counter | `534b098a5f1e48304390a16e98b937ba6dad2244` | `/tmp/convex-sharded-counter-20261006` | `@convex-dev/sharded-counter` 0.2.1 |

None of the component repos has moved into a monorepo; all cloned from their own URLs. Paths
below are relative to the clone root named by the tag.

---

## 1. What it is and its processes

**A platform: one backend binary per deployment, plus a CLI, a dashboard and npm components.**
The process layout of the backend (axum front end, one SyncWorker per socket, function runner with
V8 isolates, committer, write log, subscription managers, pluggable SQL persistence) is in EDC §1.
What this dossier adds is the set of **background workers inside the same backend process**, each a
loop that reads system tables through ordinary transactions:

| Worker | What it does | Where |
|---|---|---|
| scheduled job executor | runs `_scheduled_jobs` rows whose `nextTs` has passed, up to 8 at a time | `be:crates/application/src/scheduled_jobs/mod.rs:204-362`, parallelism `be:crates/common/src/knobs.rs:548-549` |
| cron job executor | runs `_cron_jobs` rows on their schedule ("very similar to ScheduledJobExecutor") | `be:crates/application/src/cron_jobs/mod.rs:109-229` |
| system table cleanup | deletes expired system rows, orphaned component tables, expired exports | `be:crates/application/src/system_table_cleanup/mod.rs:138-511` |
| export worker | writes ZIP snapshots | `be:crates/application/src/exports/worker.rs`, `be:crates/exports/src/lib.rs:127` |
| snapshot import worker | parses and applies imports | `be:crates/application/src/snapshot_import/mod.rs:1-25` |
| log streaming | fans function, console, audit and scheduler events out to sinks | `be:crates/log_streaming/src/lib.rs`, sinks in `be:crates/log_streaming/src/sinks/` |
| search and vector index workers | build and compact text (Tantivy) and vector (Qdrant) indexes | `be:crates/search_index_workers`, `be:crates/search/src/lib.rs:82-83`, `be:crates/vector/src/qdrant_index.rs` |
| Node executor | runs `"use node"` actions outside V8 isolates | `be:crates/node_executor`; limits `be:crates/common/src/knobs.rs:217-218` |

The scheduler wakes up the same way a reactive query does: it reads its index inside a
transaction, turns the transaction into a read-set token, and **subscribes to invalidation of that
read set** (`be:crates/application/src/scheduled_jobs/mod.rs:325-331`). A mutation that inserts a
`_scheduled_jobs` row therefore wakes the executor exactly when it commits.

Around the backend sit:
- the **CLI** in `js:src/cli/` (`dev`, `deploy`, `env`, `logs`, `run`, `import`, `export`,
  `deploymentTokenCreate`, `function-spec`, …; directory listing `js:src/cli/`);
- the **dashboard** (`be:npm-packages/dashboard`, `be:npm-packages/dashboard-common`,
  `be:npm-packages/dashboard-self-hosted`), which writes through admin-only system functions in
  `be:npm-packages/system-udfs/convex/_system/frontend/` (EDC §7.8);
- **components** (npm packages such as `@convex-dev/workpool`) that are installed into a deployment
  as sandboxed sub-apps with their own tables (§2, §5).

## 2. Programming model

**Declaring functions.** `query`, `mutation`, `action`, their `internal*` twins and `httpAction`,
each a builder taking `{ args, returns, handler }`. Signatures and ctx shapes are in EDC §6 and §16.
Platform-relevant parts of the ctx:

| Ctx | Has | Where |
|---|---|---|
| mutation | `db`, `auth`, `storage: StorageWriter`, `scheduler: Scheduler`, `runQuery`, `runMutation` | `js:src/server/registration.ts:79-142` (`storage` at :104, `scheduler` at :118) |
| query | `db` (reader), `auth`, `storage: StorageReader`, `runQuery` | `js:src/server/registration.ts:217` |
| action | `runQuery`, `runMutation`, `runAction`, `scheduler`, `auth`, `storage: StorageActionWriter`, `vectorSearch` | `js:src/server/registration.ts:324-430` (`vectorSearch` at :423) |

**Visibility** is the only built-in guard: `internal*` functions can't be called from clients and
look like missing functions (EDC §4). Scheduled functions, crons and components should call
`internal.*` references, which the docstring recommends (`js:src/server/scheduler.ts:42-43`).

**Middleware: none in the platform.** convex-helpers' **custom functions** fill the gap. A
customization is `{ args, input(ctx, args, extra) => { ctx, args, onSuccess? } }`
(`helpers:packages/convex-helpers/server/customFunctions.ts:78-114`). The builder wraps the base
`mutation`/`query`/`action` (`:481-533`):

```ts
const myQueryBuilder = customQuery(query, {
  args: { sessionId: v.id("sessions") },
  input: async (ctx, args) => {
    const user = await getUserOrNull(ctx);
    const session = await db.get(sessionId);
    const db = wrapDatabaseReader({ user }, ctx.db, rlsRules);
    return {
      ctx: { db, user, session },
      args: {},
      onSuccess: ({ result }) => {
```
(`helpers:packages/convex-helpers/server/customFunctions.ts:211-221`, a doc example)

**Exact request order for a custom mutation** (backend steps from EDC §7.2, wrapper steps from
`customFunctions.ts:494-509`):

1. Backend: identity re-check, visibility, UDF type, args size, then the **merged** args validator
   (`addFieldsToValidator(args, inputArgs)`, `:494`).
2. Wrapper: `input(ctx, pick(allArgs, inputArgs), extra)` (`:497-501`). The customization's own
   args are removed before the handler sees them (`:502`).
3. `handler({ ...ctx, ...added.ctx }, { ...args, ...added.args })` (`:503-505`).
4. `onSuccess({ ctx, args, result })`, still **inside the transaction**, before commit (`:506-508`).
5. Backend: returns validator, then commit (EDC §7.2 steps 8.7-8.10).

There is no `onError` hook. A throw anywhere drops the whole transaction.

**Triggers** (helpers) wrap `ctx.db` so that every `insert`/`patch`/`replace`/`delete` on a
registered table calls `(ctx, change) => Promise<void>` with
`{ id, operation, oldDoc, newDoc }` (`helpers:packages/convex-helpers/server/triggers.ts:18-60`):

```ts
const triggers = new Triggers<DataModel>();
triggers.register("myTableName", async (ctx, change) => {
  console.log("Table changed", change);
});

// Use `mutation` to define all mutations, and the triggers will get called.
export const mutation = customMutation(rawMutation, customCtx(triggers.wrapDB));
```
(`triggers.ts:52-62`, doc example)

Triggers run **synchronously inside the writing mutation**, so they commit or roll back with it.
Writes are serialized by an in-process lock; recursive triggers are queued BFS; the file itself
warns that one trigger can see another's half-done denormalization (`triggers.ts:130-148`). Writes
through an unwrapped `ctx.db` skip triggers (they are a wrapper, not a database feature).

**Components** are the unit of reuse (§5 for isolation). The app declares them in
`convex.config.ts` with `defineApp().use(component, { name?, httpPrefix?, env? })`
(`js:src/server/components/index.ts:148-162`, `:737`). A call into a component is an ordinary
`ctx.runMutation(components.x.fn, args)` and runs as a **subtransaction** of the caller (§3).

## 3. Data

Schema, indexes, the transaction model, OCC and ids are in EDC §2, §6-§8. Additions:

**Nested calls are subtransactions.** `ctx.runMutation` (to your own function or into a component)
calls `begin_subtransaction()`, runs the callee on the same transaction, and on a callee error
`rollback_subtransaction(tokens)`; otherwise `commit_subtransaction(tokens)`
(`be:crates/isolate/src/environment/udf/async_syscall.rs:577-634`; the token type at
`be:crates/database/src/transaction.rs:219-230`, `:417-455`). So a caller can `try/catch` a failing
nested mutation and keep its own writes. Depth is capped at `MAX_REACTOR_CALL_DEPTH = 8`
("Cross component call depth limit exceeded", `async_syscall.rs:560-566`;
`be:crates/common/src/knobs.rs:618-619`).

**Migrations.** Two layers:
- **Schema**: pushed with the code; the schema worker validates every existing document before the
  new schema activates (EDC §2). Index backfills run before a push completes (audit event
  `BuildIndexes`, `be:crates/model/src/deployment_audit_log/types.rs:177`).
- **Data**: no platform migration runner. The `@convex-dev/migrations` component runs a
  `migrateOne` over a table in batches, each batch its own mutation, resumable by cursor:

  ```ts
  export const setDefaultValue = migrations.define({
    table: "users",
    migrateOne: async (ctx, user) => {
      if (user.optionalField === undefined) {
        await ctx.db.patch(user._id, { optionalField: "default" });
      }
    },
  ```
  (`mig:README.md:10-16`)

  - Each batch paginates with a cursor and the component schedules the next batch with
    `ctx.scheduler.runAfter(0, api.lib.migrate, …)` (`mig:src/component/lib.ts:134`, `:152`).
  - **Dry run is a rollback by throwing**: the batch runs, then throws
    `ConvexError({ kind: "DRY RUN" })`, which undoes its writes; the component catches that exact
    error (`mig:src/client/index.ts:518-535`; `mig:src/component/lib.ts:177-197`).
  - Ordering is explicit: a run carries a `next` list of migrations the component starts after it,
    one by one (`mig:src/component/lib.ts:31-48`, `:152-157`; the client docs point to
    `runOne`/`runSerially`, `mig:src/client/index.ts:75`). Cancel and cancel-all are component
    functions (`mig:src/component/lib.ts:309`, `:331`). There is no down-migration.
- convex-helpers also ships an older in-app `makeMigration` (`helpers:packages/convex-helpers/server/migrations.ts:203`).

**Seeds and preview databases.** A preview deployment starts empty. `npx convex deploy` with a
preview deploy key creates (or with `--preview-create`, recreates) a deployment named after the Git
branch and then runs `--preview-run <functionName>` as the seed step
(`js:src/cli/deploy.ts:37-80`). There is no database branching or copy-on-write.

**Database functions and triggers.** None at the database level; all logic is JS functions.
Triggers are the helpers wrapper above.

**Import and export** are in §17.

## 4. Identity

JWT/OIDC verification, token refresh, Better Auth integration and the revocation gap are in EDC §3.
What EDC didn't cover:

- **Admin keys are the service-account mechanism.** An admin key is an encrypted protobuf
  `{ issued_s, identity: MemberId | System, is_read_only }` sealed with the deployment's key and
  prefixed with the deployment name (`be:crates/keybroker/src/broker.rs:1004-1026`). It is sent as
  `Authorization: Convex <key>` (EDC §3). Deploy keys and deployment tokens are created from the
  CLI (`js:src/cli/deploymentTokenCreate.ts:18`) and the dashboard.
- **Impersonation.** An admin may act as a user: `Identity::ActingUser(admin, user)` maps to
  `InertIdentity::MemberActingUser(member_id, token_identifier)`
  (`be:crates/keybroker/src/broker.rs:276-292`). Clients request it with
  `setAdminAuth(value, fakeUserIdentity?)` (`js:src/browser/sync/client.ts:685`). The dashboard's
  function runner uses this to run a function "as" a user.
- **Background work has no user.** The scheduler and cron executors begin every transaction with
  `Identity::Unknown(None)` (`be:crates/application/src/scheduled_jobs/mod.rs:261-267`, `:1072-1075`;
  `be:crates/application/src/cron_jobs/mod.rs:174`, `:796`).
  So `ctx.auth.getUserIdentity()` inside a scheduled function returns `null`; the caller's identity
  must be passed in the args.
- **HTTP actions accept any `Authorization` header.** If it isn't a Convex token, the request still
  runs with `Identity::Unknown` so apps can do their own auth
  (`be:crates/local_backend/src/http_actions.rs:159-169`).
- Sign-in methods, MFA, sessions and the user admin API live in the auth provider (Better Auth,
  WorkOS AuthKit; the CLI provisions AuthKit before a deploy, `js:src/cli/deploy.ts:33`), not in
  Convex. **UNVERIFIED**: anything inside the `be:crates/workos_client` crate beyond its name.

## 5. Authorization and tenancy

Permissions are code; default allow; RLS is a helpers wrapper; see EDC §4. Additions:

- **Component isolation is the only structural boundary.**
  - Every database syscall is scoped to the calling component's namespace, e.g.
    `UserFacingModel::new(tx, component.into())` (`be:crates/isolate/src/environment/udf/async_syscall.rs:1371`),
    the scheduler (`:1220`) and file storage (`:487`, `:499`). A component can't name an app table.
  - Clients can't call component functions directly; a non-root `componentPath` needs an admin
    identity (EDC §1).
  - Tables of a removed component are deleted after `MAX_ORPHANED_TABLE_NAMESPACE_AGE = 2 days`
    (`be:crates/application/src/system_table_cleanup/mod.rs:95`, `:297-330`).
  - Component env vars are **bound by the parent**, either as a literal or as a reference to a
    parent env var (`be:crates/udf/src/environment.rs:142-171`, `:175-201`), so a component sees only
    what it was given.
- **Tenancy, organizations, invitations, roles:** none in the platform. Team → project → deployment
  is the platform's own hierarchy (dashboard route `be:npm-packages/dashboard/src/pages/t/[team]/[project]/[deploymentName]/`).
  App tenancy is user code.

## 6. Background work

This is the section to read hardest. Convex has four layers: the **scheduler** (core), **crons**
(core), and the **workpool / workflow / action-retrier** components built on the scheduler.

### 6.1 The scheduler: side effects stored in the caller's transaction

**API** (`js:src/server/scheduler.ts:77-162`):

```ts
runAfter<FuncRef extends SchedulableFunctionReferenceCompat>(
  delayMs: number,
  functionReference: FuncRef,
  ...args: OptionalRestArgs<FuncRef>
): Promise<Id<"_scheduled_functions">>;
runAt<FuncRef extends SchedulableFunctionReferenceCompat>(
  timestamp: number | Date,
  functionReference: FuncRef,
  ...args: OptionalRestArgs<FuncRef>
): Promise<Id<"_scheduled_functions">>;
cancel(id: Id<"_scheduled_functions">): Promise<void>;
```

Used as:

```ts
const orderId = await ctx.db.insert("orders", { items: args.items });

// Run immediately after this mutation commits:
await ctx.scheduler.runAfter(0, internal.emails.sendConfirmation, {
  orderId,
});
```
(`js:src/server/scheduler.ts:55-61`)

**How the row is stored.** The chain from JS to the database:

1. `runAfter` computes `ts = (Date.now() + delayMs) / 1000` in the isolate and makes the
   `1.0/schedule` syscall (`js:src/server/impl/scheduler_impl.ts:82-99`).
2. The syscall resolves the function reference or handle, validates the args and the time, then
   calls `VirtualSchedulerModel::new(tx, scheduling_component.into()).schedule(...)` with
   **`tx = provider.phase.tx()?`, the mutation's own transaction**
   (`be:crates/isolate/src/environment/udf/async_syscall.rs:1159-1225`, dispatch at `:770`).
3. `validate_schedule_args` rejects a time more than 5 years in the future or past (relative to the
   function's own `unix_timestamp`), and checks that the target module and export exist **at
   scheduling time** (`be:crates/udf/src/validation.rs:181-250`).
4. `SchedulerModel::schedule` enforces per-transaction limits: at most
   `TRANSACTION_MAX_NUM_SCHEDULED = 1000` functions and 16 MiB of total args
   (`be:crates/model/src/scheduled_jobs/mod.rs:162-198`; `be:crates/common/src/knobs.rs:500-522`).
5. It **inserts two system rows with `self.tx`**: the args into `_scheduled_job_args` and the job
   `{ path, argsId, state: Pending, nextTs: max(ts, now), originalScheduledTs, attempts }` into
   `_scheduled_jobs` (`be:crates/model/src/scheduled_jobs/mod.rs:238-328`; table names at `:82-84`,
   `be:crates/model/src/scheduled_jobs/args.rs:13`).
6. The rows are plain writes in the mutation's write set. **If the mutation throws or loses OCC,
   the rows vanish with the rest of its writes; if it commits, the rows become visible at its commit
   timestamp**, and the executor's read-set subscription wakes (`scheduled_jobs/mod.rs:325-331`).
   That is a transactional outbox with no extra machinery: the outbox is a table in the same
   database, written in the same transaction.

**From an action it is not transactional.** Actions have no transaction, so `schedule_job` opens its
own: "Scheduling from actions is not transactional and happens at latest timestamp"
(`be:crates/application/src/application_function_runner/mod.rs:2309-2347`).

**Cascading cancel.** If the function doing the scheduling is itself a scheduled job that has been
canceled, the new child is inserted already `Canceled` (`scheduled_jobs/mod.rs:276-321`). That is
how canceling an in-flight action stops everything it would schedule
(`js:src/server/scheduler.ts:143-150`).

**The status table.** `_scheduled_functions` is a virtual table over `_scheduled_jobs`
(`scheduled_jobs/mod.rs:84`, `:137-148`) that apps and components read with
`ctx.db.system.get("_scheduled_functions", id)`; state is `pending | inProgress | success | failed |
canceled` (used at `ar:src/component/run.ts:136-153`). Completed rows are kept for
`SCHEDULED_JOB_RETENTION = 1 week` (`be:crates/common/src/knobs.rs:582-588`).

### 6.2 Executing a scheduled mutation: exactly once

`handle_mutation` (`be:crates/application/src/scheduled_jobs/mod.rs:732-936`):

1. Open a new transaction and **re-read the job row; continue only if it still equals the snapshot
   the loop saw** (`new_transaction_for_job_state`, `:1066-1090`). A concurrent cancel or a second
   executor makes it a no-op.
2. Stage the job as `InProgress` **inside that same transaction**, "invisible to other
   transactions, for whom the job stays `pending` until it reaches a completion state"
   (`:762-773`).
3. Run the user mutation on that transaction (`:780-787`).
4. On success, write `state: Success, nextTs: None, completedTs` **in the same transaction** and
   commit once (`:794-806`; `complete` at `be:crates/model/src/scheduled_jobs/mod.rs:346-396`).
   The user's writes and the job's completion commit together, so the job can't run twice.
5. OCC on commit: back off (100 ms to 60 s, `knobs.rs:334-339`) and rerun from step 1 (`:810-832`).
6. A deterministic user error: the transaction is dropped, and a **new** transaction marks the job
   `Failed(message)` (`:866-878`, `:900-920`). No retry.
7. A system error: return `Err`; `execute_job` then reschedules the job with `nextTs = now + backoff`,
   `attempts.system_errors += 1`, backoff 500 ms doubling to 2 h, **with no attempt cap**
   (`:517-574`; `knobs.rs:552-560`).

### 6.3 Executing a scheduled action: at most once

`handle_action` (`scheduled_jobs/mod.rs:938-1063`):

1. Mark the job `InProgress` and **commit that first** (`:965-976`).
2. Run the action (`:978-990`), then mark `Success` or `Failed(error)` in a new transaction,
   retrying that bookkeeping write forever (`:991-1012`).
3. If the executor later finds a job already `InProgress` (the process died mid-action or before
   the bookkeeping write), it marks it `Failed("Transient error while executing action")`
   and does **not** rerun it: "Since we execute actions at most once"
   (`:1015-1028`).

Concurrency: `SCHEDULED_JOB_EXECUTION_PARALLELISM = 8` per backend (`knobs.rs:544-549`), checked
at `scheduled_jobs/mod.rs:407`. Jobs are started in `nextTs` order; nothing orders two jobs with
the same time, and nothing serializes jobs by key.

### 6.4 Crons

**Declared in code, diffed at deploy.**

```ts
const crons = cronJobs();
crons.weekly(
  "weekly re-engagement email",
  {
    hourUTC: 17, // (9:30am Pacific/10:30am Daylight Savings Pacific)
    minuteUTC: 30,
  },
  api.emails.send
)
export default crons;
```
(`js:src/server/cron.ts:181-193`; `interval`, `hourly`, `daily`, `weekly`, `monthly`, `cron` at
`:321`, `:370`, `:431`, `:469`, `:512`, `:551`)

- At push, `CronModel::apply` reads the analyzed `crons.js`, then creates, updates or deletes rows
  by name (`be:crates/model/src/cron_jobs/mod.rs:151-195`). Removing a cron from code deletes it.
- **Times are UTC only** (`hourUTC`/`minuteUTC`, `js:src/server/cron.ts:27-36`; cron strings parsed
  by Saffron, `be:crates/model/src/cron_jobs/next_ts.rs:129-170`).
- `interval` runs at `prev + seconds` (`next_ts.rs:136-141`). Other schedules get a **stable random
  splay** of up to `CRON_SPLAY_SECONDS = 60` so jobs on the same schedule don't fire together
  (`be:crates/common/src/knobs.rs:600-607`, `next_ts.rs:25-128`).
- **Missed runs are skipped, not caught up.** After a run, the next time is advanced past `now` and
  each skipped occurrence is logged as an error ("Skipping {n} run(s) of cron job …")
  (`be:crates/application/src/cron_jobs/mod.rs:847-946`).
- A cron **mutation**, its log row and the advance of `nextTs` commit in **one transaction**
  (`cron_jobs/mod.rs:471-495`). A cron **action** is at-most-once, like a scheduled action
  (`:727-730`).
- Logs: the last `MAX_LOGS_PER_CRON = 5` runs per cron in `_cron_job_logs`
  (`be:crates/model/src/cron_jobs/mod.rs:74`, `:138`, `:317-345`).

**Runtime crons** come from the `@convex-dev/crons` component: `crons.register(ctx, { kind: "cron",
cronspec, tz? } | { kind: "interval", ms }, fn, args, name)` (`crons:src/client/index.ts:40-69`;
`tz` at `crons:src/component/public.ts:38`). Each tick reschedules itself with
`ctx.scheduler.runAt`, and **skips a run if the previous execution is still pending or in
progress** by reading `_scheduled_functions` (`crons:src/component/public.ts:285-317`).

### 6.5 Work pools: concurrency, retries, completion callbacks

`@convex-dev/workpool` is the job queue that the core scheduler isn't.

```ts
await emailPool.enqueueAction(ctx, internal.auth.sendEmailVerification, {
  userId,
});
```
(`wp:README.md:39-41`)

- Options: `maxParallelism`, `retryActionsByDefault` (default `false`), `defaultRetryBehavior =
  { maxAttempts: 5, initialBackoffMs: 250, base: 2 }` (`wp:src/client/index.ts:425-454`;
  `wp:src/component/shared.ts:49-71`). The docs on the flag: "Only enable this if your actions are
  idempotent" (`wp:src/client/index.ts:450-452`).
- **Enqueue is transactional**: `enqueue` calls `ctx.runMutation(component.lib.enqueue, …)`, a
  subtransaction of the caller (`wp:src/client/index.ts:687-704`).
- **Mutations run exactly once with their outcome recorded atomically.** The wrapper mutation calls
  the user mutation as a nested `runMutation`; a throw rolls back only the nested writes, and the
  wrapper commits a scheduled `complete` with `kind: "failed"` (`wp:src/component/worker.ts:35-82`).
- **Actions** are retried by the pool's own loop; a non-retryable error is a `NonRetryableError`
  (`wp:src/component/errors.ts:17-30`).
- **onComplete runs inside the completion transaction**: `complete` patches the work row, then calls
  the user's `onComplete` mutation inline with `ctx.runMutation`; on failure it schedules it instead
  (`wp:src/component/complete.ts:100-175`, `wp:src/component/worker.ts:135-158`).
- **Lost actions are found by polling the scheduler**: `recover` reads `_scheduled_functions` and
  turns `failed`/`canceled` into a failed run (`wp:src/component/recovery.ts:32-97`).
- **Contention**: work is bucketed into time `segment`s; producers write to a future segment and the
  loop reads the current one, so enqueues and the loop rarely conflict
  (`wp:src/component/README.md:5-6`, `:57-63`).

### 6.6 Workflows: journaled replay

`@convex-dev/workflow`:

```ts
export const exampleWorkflow = workflow
  .define({
    args: { exampleArg: v.string() },
    returns: v.string(),
  })
  .handler(async (step, args) => {
    const queryResult = await step.runQuery(
      internal.example.exampleQuery,
```
(`wf:README.md:154-161`)

- Steps: `runQuery`, `runMutation`, `runAction`, `runWorkflow`, `awaitEvent`, `sleep`
  (`wf:src/client/workflowContext.ts:87-157`); `start`, `status`, `cancel`, `cleanup`,
  `sendEvent` on the manager (`wf:src/client/index.ts:498-816`).
- **Each poll replays the handler from the journal** "until it blocks next"
  (`wf:src/client/workflowMutation.ts:102-105`). A step whose name, kind or args differ from the
  journal throws "Journal entry mismatch" (`wf:src/client/step.ts:135-147`).
- **Determinism is enforced by patching**: `Math.random` becomes a PRNG seeded by the workflow id,
  `Date`/`Date.now` return the journal's time, `crypto` is removed; `fetch` and timers are left
  alone because the mutation runtime lacks them (`wf:src/client/environment.ts:25-122`).
- Journal cap `MAX_JOURNAL_SIZE = 8 MiB` (`wf:src/shared.ts:1`; checked at `step.ts:76-78`).
- Steps are run through a workpool, so they inherit its retries and parallelism.

### 6.7 Action retrier

`@convex-dev/action-retrier`: `new ActionRetrier(components.actionRetrier, { initialBackoffMs,
base, maxFailures })` with defaults 250 ms, 2, 4 (`ar:src/client/index.ts:69-71`, `:73-128`). It
schedules the action and a **heartbeat mutation every ~10 s** that reads `_scheduled_functions`;
a `failed` status or a missing row means the action died, so it retries
(`ar:src/component/run.ts:110-175`). Retries are at-least-once.

### 6.8 Summary of guarantees

| What | Delivery | Retry | Identity | Where |
|---|---|---|---|---|
| `runAfter` from a mutation | stored iff the mutation commits | — | none | §6.1 |
| scheduled mutation | exactly once | system errors forever with backoff; user errors never | none | §6.2 |
| scheduled action | at most once | never | none | §6.3 |
| cron mutation / action | once per tick; missed ticks skipped | as scheduled | none | §6.4 |
| workpool mutation | exactly once, outcome recorded | configurable | args only | §6.5 |
| workpool / retrier action | at least once if retries are on | backoff with jitter, capped | args only | §6.5, §6.7 |
| workflow step | journaled; replay must be deterministic | via workpool | args only | §6.6 |

**Dead letters**: none in the core; failed jobs stay in `_scheduled_functions` for a week. The
aggregate component has a `deadLetterOperations` table for its async writes
(`agg:src/component/deadLetter.ts:1-30`).

## 7. Events and integrations

- **Pub/sub:** none. Fan-out is reactive queries (EDC §5) or scheduled functions.
- **Database change events** to the outside: the **streaming export** API (`document_deltas`,
  `list_snapshot`) serves change feeds to Fivetran/Airbyte
  (`be:crates/local_backend/src/streaming_export.rs:149-158`, `:721-730`; routes imported at
  `be:crates/local_backend/src/router.rs:141-149`). Streaming import is EDC §7.8.
- **Outgoing webhooks for app events:** none. Apps write an action that `fetch`es. The only signed
  outgoing webhook is the **log-stream webhook sink**: it signs each batch with HMAC-SHA256 over the
  body and sends `x-webhook-signature: sha256=<hex>`, with up to 6 attempts, 30 s timeout per
  attempt, backoff 1-60 s (`be:crates/log_streaming/src/sinks/webhook.rs:203-226`;
  `be:crates/log_streaming/src/consts.rs:37-47`). The signature has no timestamp, so a captured
  batch can be replayed.
- **Incoming webhooks:** an HTTP action receives them (§11). Verification is per integration; the
  Resend component verifies Svix signatures (`svix-id`, `svix-timestamp`, `svix-signature`) with
  the `svix` library (`resend:src/client/index.ts:471-490`).

## 8. Messaging

- **Email:** the `@convex-dev/resend` component is a full transactional outbox for email.

  ```ts
  export const resend: Resend = new Resend(components.resend, {});

  export const sendTestEmail = internalMutation({
    handler: async (ctx) => {
      await resend.sendEmail(ctx, {
        from: "Me <test@mydomain.com>",
        to: "delivered@resend.dev",
        subject: "Hi there",
        html: "This is a test email",
      });
    },
  });
  ```
  (`resend:README.md:55-66`)

  - `sendEmail` is a `ctx.runMutation` into the component (`resend:src/client/index.ts:328-329`), so
    the email row is written **in the caller's transaction**; a caller that rolls back sends nothing.
  - Optional caller `idempotencyKey`, deduplicated on an index (`resend:src/component/lib.ts:143-160`).
  - A batching loop picks up `waiting` emails by time segment, two segments behind, so it never
    contends with fresh inserts (`resend:src/component/lib.ts:440-505`), and hands batches to a
    workpool with retries (`:479-495`). Calls to Resend are rate limited by the rate-limiter
    component (`:83-90`).
  - **The provider call carries an idempotency key derived from the outbox row**:
    `"Idempotency-Key": args.emails[0].toString()` on `POST /emails/batch`
    (`resend:src/component/lib.ts:574-580`). A retried batch is deduplicated by Resend.
  - Delivery status arrives by webhook (§7) and calls the app's `onEmailEvent` mutation
    (`resend:README.md:136-147`). `testMode` refuses non-test addresses
    (`resend:src/component/lib.ts:164-170`).
- **SMS, push, in-app notifications:** nothing in the cloned code. In-app notifications are tables
  plus reactive queries. **UNVERIFIED**: a push-notification component (not cloned).

## 9. Files

- **API** (`js:src/server/storage.ts`): `generateUploadUrl(): Promise<string>` (mutations, `:170`),
  `store(blob)` (actions, `:203`), `getUrl`, `getMetadata`, `get`, `delete` (EDC §13).
- **Upload flow.** `generateUploadUrl` returns `${origin}/api/storage/upload?token=…`; the token is
  issued by the key broker for the component (`be:crates/file_storage/src/core.rs:97-123`). The
  client POSTs the raw body; the server checks the token with
  `STORE_FILE_AUTHORIZATION_VALIDITY = 1 hour` (`be:crates/local_backend/src/storage.rs:60`,
  `:81-120`). One request, no multipart or resumable upload.
- **Integrity:** an optional `Digest` header is checked against the computed SHA-256; mismatch is
  `Sha256Mismatch` (`be:crates/file_storage/src/core.rs:381-421`; header parsing
  `storage.rs:87`, `:103`).
- **Metadata** is written to `_storage` in its own transaction after the bytes land
  (`core.rs:425-480`). Upload and the app's "attach this file" mutation are two steps, so an upload
  never referenced by a document stays. The cleanup worker has no job for unreferenced files
  (`be:crates/application/src/system_table_cleanup/mod.rs:138-511` lists its tasks).
- Serving: `GET /api/storage/{storage_id}` with range support (`router.rs:445-449`;
  `core.rs:252-312`).
- Backing store: local disk or S3 (self-host `S3_STORAGE_FILES_BUCKET`,
  `be:self-hosted/docker/docker-compose.yml:42-44`).
- Per-transaction limits on files written and read (`knobs.rs:525-542`).
- **No** image transforms, scanning, quotas per user, or access rules on URLs: a URL from `getUrl`
  works for whoever holds it. **UNVERIFIED**: URL expiry for served files.

## 10. Realtime

Reactive queries are the realtime layer (EDC §5, §9). Search reads join the read set, so text
search results are reactive too (EDC §5, `be:crates/database/src/reads.rs:68-100`). Presence and
broadcast: none in core (EDC §13).

## 11. Functions and compute

| Kind | Runtime | Time limit | Other limits | Where |
|---|---|---|---|---|
| query, mutation | V8 isolate, deterministic | `DATABASE_UDF_USER_TIMEOUT = 1 s` of user time | heap `ISOLATE_MAX_USER_HEAP_SIZE = 64 MiB`; 16,000 writes / 16 MiB per tx | `be:crates/common/src/knobs.rs:968-969`, `:1153-1154`, `:392-397` |
| action (V8) | V8 isolate, `fetch` allowed | `V8_ACTION_USER_TIMEOUT = 1800 s` | 64 concurrent | `knobs.rs:208-209`, `:1126-1127` |
| action (`"use node"`) | Node executor | `NODE_ACTION_USER_TIMEOUT = 600 s` | 64 concurrent | `knobs.rs:217-218`, `:1138-1139` |
| HTTP action | V8 isolate, `(ctx: ActionCtx, request: Request) => Promise<Response>` | as V8 action | streamed request and response bodies | `js:src/server/impl/registration_impl.ts:741-753`; `be:crates/local_backend/src/http_actions.rs:150`, `:210-260` |

- Function args up to `FUNCTION_MAX_ARGS_SIZE = 16 MiB` (`knobs.rs:439-441`). Default concurrency
  for queries and mutations is 16 each (`knobs.rs:1087`, `:1095-1110`).
- **HTTP routing**: `httpRouter()` with `route({ path | pathPrefix, method, handler })`
  (`js:src/server/router.ts:47`, `:161-220`). A `pathPrefix` must end in `/`; `/.files/` is
  reserved (`:195-205`). The backend mounts them under `/http/` and on the site URL
  (`be:crates/local_backend/src/router.rs:417`, `:494-497`). Components get an `httpPrefix`
  (`js:src/server/components/index.ts:156`).
- **No built-in CORS on HTTP actions.** The `/api` routes get a mirror-origin CORS layer with
  credentials (`router.rs:620-633`), but `/http/` is nested after that layer, and the comment says
  "Layers only apply to routes above them" (`router.rs:411-417`). convex-helpers' `corsRouter`
  adds CORS headers and an `OPTIONS` route per path; defaults `allowedOrigins = ["*"]`,
  `allowCredentials = false` (`helpers:packages/convex-helpers/server/cors.ts:99-224`, `:254-257`).
- **Hono** can be mounted as the router: `export default new HttpRouterWithHono(app)`
  (`helpers:packages/convex-helpers/server/hono.ts:7-19`, `:87-122`).

## 12. Configuration, secrets and environments

- **Env vars are rows in a system table**, `_environment_variables`
  (`be:crates/model/src/environment_variables/mod.rs:58`). Name `^[a-zA-Z_]+[a-zA-Z0-9_]*$`, up to
  256 chars; value up to 8 KiB (`be:crates/common/src/types/environment_variables.rs:70-124`); at
  most `ENV_VAR_LIMIT = 512` vars and 512 KiB total (`knobs.rs:2024-2028`). Changes are audited
  (`CreateEnvironmentVariable`, `UpdateEnvironmentVariable`, … at
  `be:crates/model/src/deployment_audit_log/types.rs:123-163`).
- **Env reads are transactional reads.** A function preloads the env index range in its own
  transaction and each `process.env.X` lookup records a read (`be:crates/udf/src/environment.rs:142-201`;
  `be:crates/model/src/environment_variables/mod.rs:106-116`; read recording at
  `be:crates/database/src/preloaded.rs:46-62`). Changing a var therefore invalidates queries that read
  it; no redeploy is needed.
- **Typed env, new in 1.46**: `defineApp({ env: { OPENAI_API_KEY: v.string(), DEBUG_MODE:
  v.optional(v.string()) } })` and `defineComponent(…, { env })`, with `app.use(child, { env: {
  X: app.env.Y } })` binding by reference (`js:src/server/components/index.ts:200-262`, `:117-128`).
  **UNVERIFIED**: whether the backend refuses a push when a required var is missing.
- **System env vars** (`CONVEX_SITE_URL`, `CONVEX_CLOUD_URL`) are added per component
  (`be:crates/udf/src/environment.rs:166-167`).
- **Environments**: each deployment is one environment (dev per developer, prod, previews).
  `npx convex dev --dev-deployment local|cloud` picks a local backend binary or a cloud dev
  deployment (`js:src/cli/dev.ts:129-136`). Deploy keys choose the target in CI; a **preview** deploy
  key creates a deployment per branch (§3, `js:src/cli/deploy.ts:37-80`).
- **Secret rotation**: none beyond editing the var.

## 13. Reliability

- **Rate limiting** is a component (`@convex-dev/rate-limiter`):

  ```ts
  const rateLimiter = new RateLimiter(components.rateLimiter, {
    freeTrialSignUp: { kind: "fixed window", rate: 100, period: HOUR },
    sendMessage: { kind: "token bucket", rate: 10, period: MINUTE, capacity: 3 },
  });

  // Restrict how fast free users can sign up to deter bots
  const status = await rateLimiter.limit(ctx, "freeTrialSignUp");
  ```
  (`rl:README.md:12-18`; per key: `limit(ctx, "sendMessage", { key: userId })` at `:21`)

  - **Transactional by default**: `limit` is a `ctx.runMutation` into the component, so a token
    consumed by a mutation that later throws is given back (`rl:src/client/index.ts:136-150`).
    An `applyUpdates: "asynchronously"` mode checks a stale query and enqueues the consume
    instead (`:151-171`).
  - `shards` spreads a hot limit over N rows; reads sample shards at random
    (`rl:src/component/lib.ts:62-82`). `reserve` lets a caller go negative and get a `retryAfter`
    to schedule at (`rl:src/shared.ts:9-17`, `:98`). `throws: true` throws
    `ConvexError<RateLimitError>`.
  - convex-helpers has an older in-app version (`helpers:packages/convex-helpers/server/rateLimit.ts:241`).
- **Platform limits** on each function (§11) and on mutations queued per socket (EDC §7.3).
- **Retries**: OCC retries (EDC §8), scheduler system-error retries (§6.2), workpool and retrier
  (§6.5, §6.7). No circuit breakers.
- **Caching**: a query result cache in the function runner (`be:crates/application/src/cache/mod.rs`);
  nothing user-facing.
- **Health**: `/instance_name`, `/instance_version`, `/` (`be:crates/local_backend/src/router.rs:543-556`).
- **Pause**: a deployment can be paused; functions then fail fast (EDC §7.2 step 5.2; audit
  `PauseDeployment`, `types.rs:186-187`). Usage limits can stop a deployment
  (`UsageLimitExceeded`, `types.rs:148`).

## 14. Errors

The error model (`ConvexError<TData>`, prod redaction, deterministic vs retryable codes, what the
client receives) is in EDC §7.3-7.4 and §14. Addition: the HTTP status for each `ErrorCode`:
`BadRequest`/`PaginationLimit` → 400, `Unauthenticated` → 401, `Forbidden` → 403, `NotFound` → 404,
`Conflict` → 409, `RateLimited` → 429, `OCC`/`Overloaded`/`RejectedBeforeExecution` → 503
(`be:crates/errors/src/lib.rs:712-733`). Scheduled-job failures surface only as `failed` state and
log lines (§6).

## 15. Observability

- **Function logs**: every execution emits a `FunctionExecution` event (error, time, usage, OCC
  info, `will_retry`, scheduler info) and `console.*` emits `Console` events
  (`be:crates/common/src/log_streaming.rs:303-360`). Request ids appear in redacted errors (EDC §7.4).
- **Log streams**: sinks are Datadog, Webhook, Axiom, Sentry, PostHog logs, PostHog error tracking,
  S3 export (`be:crates/model/src/log_sinks/types/mod.rs:168-210`). Other topics: deployment audit
  log, scheduler stats, **scheduled job lag**, storage usage (`log_streaming.rs:326-352`).
- **Deployment audit log**: env var changes, config pushes, index builds, pause/unpause, imports,
  table deletes, canceling scheduled functions, exports, integrations, and dashboard document
  edits (`AddDocuments`, `DeleteDocuments`, `UpdateDocuments`)
  (`be:crates/model/src/deployment_audit_log/types.rs:123-266`).
- **Scheduler visibility**: the executor logs how far behind it is every 5 s while lagging
  (`be:crates/application/src/scheduled_jobs/mod.rs:295-322`).
- **Tracing**: sampled spans for scheduler work (`scheduled_jobs/mod.rs:413-417`); Sentry tags per
  execution. **UNVERIFIED**: an OpenTelemetry export.
- **Dashboard**: logs, history (audit), schedules (functions and crons), files, data, schema
  (`be:npm-packages/dashboard/src/pages/t/[team]/[project]/[deploymentName]/`).

## 16. API surface

- **RPC**: named functions over WebSocket or HTTP (`/api/query`, `/api/mutation`, `/api/action`),
  covered in EDC §7, §9, §12.
- **REST**: only what you write as HTTP actions (§11).
- **OpenAPI**: the backend serves `/public_openapi.json` for its own platform API
  (`be:crates/local_backend/src/router.rs:403-409`). For app functions, `npx convex function-spec`
  dumps argument and return validators as JSON (`js:src/cli/functionSpec.ts:7-30`).
- **Client SDK generation**: `convex/_generated/api` codegen (EDC §16). No API versioning; old
  clients get `ArgumentValidationError` (EDC §2).
- **CORS**: mirror-origin with credentials on `/api`; none on HTTP actions (§11). **CSRF**: no
  protection in the backend; token auth is in a header, not a cookie.

## 17. Operations

- **Dashboard** pages per deployment: data, files, functions (runner), history, logs, schedules
  (functions, crons), schema, settings (authentication, backups, components, custom domains,
  environment variables, integrations, pause deployment, snapshots, usage limits)
  (`be:npm-packages/dashboard/src/pages/t/[team]/[project]/[deploymentName]/` and its `settings/`,
  `schedules/` folders).
- **CLI**: `npx convex dev` (watch, push, codegen), `deploy`, `env`, `logs`, `run`, `import`,
  `export`, `function-spec`, deployment and token commands (`js:src/cli/`).
- **What `deploy` does**, in order: run `--cmd` with the deployment URL in the env; typecheck;
  codegen; bundle; push functions, indexes and schema; on a preview, run `--preview-run`. "If any
  step fails, the next steps do not run." (`js:src/cli/deploy.ts:50-58`).
- **Export** writes a ZIP: per table `<table>/documents.jsonl`, plus `_storage` files if asked
  (`be:crates/exports/src/zip_uploader.rs:33-57`; `be:crates/exports/src/lib.rs:191-229`). It reads
  every table **at one snapshot timestamp** ("TableIterator has an overhead proportional to the
  time since `snapshot_ts`", `lib.rs:349-354`).
- **Import**: modes `Append`, `Replace`, `ReplaceAll`, `RequireEmpty` (default)
  (`be:crates/model/src/snapshot_imports/types.rs:383-389`). Formats CSV, JSON, JSONL, ZIP. Data
  goes into **hidden tables**, schemas are checked against the simulated final mapping, and
  `finalize_import` swaps them in (`be:crates/application/src/snapshot_import/mod.rs:1-25`). `_id`s
  from a ZIP are preserved through table numbers (`:13-18`).
- **Backups / restore**: the dashboard has a backups page, and import has a
  `CloudRestore { source_cloud_backup_id }` requestor (`types.rs:392-395`). **UNVERIFIED**: how
  cloud backups are taken; the open-source backend has no point-in-time recovery. Self-hosters back
  up the SQL database.
- **Self-hosting**: Docker compose with `DATABASE_URL` / `POSTGRES_URL` / `MYSQL_URL` (SQLite by
  default), `INSTANCE_SECRET`, S3 buckets for files and exports
  (`be:self-hosted/docker/docker-compose.yml:21-44`; guides in `be:self-hosted/advanced/`).

## 18. Testing

- **`convex-test`** (not in these repos; a devDependency, e.g. `wp:package.json:93`) runs functions
  in-process. Components test the scheduler with **fake timers**:
  `vi.useFakeTimers()` then `await t.finishAllScheduledFunctions(vi.runAllTimers)`
  (`wf:src/component/workflow.test.ts:13`, `:64`). So the scheduler is drivable from a test.
- **`ConvexTestingHelper`** drives a real local backend (EDC §15).
- **Fault injection in the backend**: pause points around scheduled-job execution and commit
  (`SCHEDULED_JOB_EXECUTING`, `SCHEDULED_JOB_COMMITTING`, `CRON_JOB_EXECUTING`) let backend tests
  inject errors before running or committing (`be:crates/application/src/scheduled_jobs/mod.rs:775-806`;
  `be:crates/application/src/cron_jobs/mod.rs:456-460`).

## 19. Everything else

- **Text search**: `.searchIndex(name, { searchField, filterFields })` and
  `withSearchIndex(name, q => q.search(field, text).eq(…))` (`js:src/server/schema.ts:389-445`;
  `js:src/server/query.ts:89`). Tantivy with BM25 stats (`be:crates/search/src/lib.rs:82-138`).
  Up to 16 terms per query, terms over 32 chars dropped, 1,024 candidate revisions, 8 filters
  (`be:crates/search/src/constants.rs:9-21`). Reactive (§10).
- **Vector search**: `.vectorIndex(name, { vectorField, dimensions, filterFields })`
  (`js:src/server/schema.ts:480-535`, config types `:130-148`), queried only from actions with `ctx.vectorSearch`
  (`js:src/server/registration.ts:423`). Dimensions 2-4096, at most 256 results, filter of 64
  values (`be:crates/common/src/bootstrap_model/index/vector_index/dimensions.rs:5-6`;
  `be:crates/vector/src/lib.rs:59-61`). Backed by Qdrant segments.
- **Aggregates**: `@convex-dev/aggregate` keeps a B-tree (node size 16 by default) in component
  tables for O(log n) `count`, `sum`, `at`, `indexOf` by sort key and namespace
  (`agg:src/component/btree.ts:25`; `agg:src/client/index.ts:137-315`):

  ```ts
  const leaderboardByGame = new TableAggregate<{
    Namespace: Id<"games">;
    Key: number;
    DataModel: DataModel;
    TableName: "scores";
  }>(components.leaderboardByGame, {
    namespace: (doc) => doc.gameId,
    sortKey: (doc) => doc.score,
  });
  ```
  (`agg:README.md:127-135`)

  It stays in sync by being called in the same mutation, usually through
  `aggregate.trigger()` registered with helpers' Triggers (`agg:src/client/index.ts:1247-1259`).
  An `async: true` mode enqueues writes for a batch worker, with a dead-letter table
  (`agg:src/client/index.ts:837-856`; `agg:src/component/deadLetter.ts`).
- **Sharded counter**: `add` picks a random shard of N (default 16) so increments don't conflict;
  `count` reads all shards and "will contend with all mutations that update the counter"
  (`sc:src/component/public.ts:15-17`; `sc:src/client/index.ts:21-46`, `:101-104`).
- **AI**: `getServiceToken`/`getServiceUrl` reach a Convex-managed AI gateway from actions
  (`js:src/server/impl/actions_impl.ts:86-98`).
- **Sessions without auth** (helpers): a `SessionId` kept in `sessionStorage` (per tab, default) or
  `localStorage`, made with `crypto.randomUUID`, and passed as an arg
  (`helpers:packages/convex-helpers/react/sessions.ts:122-148`;
  `helpers:packages/convex-helpers/server/sessions.ts:68-71`).
- **Validators and Zod** (helpers): `literals`, `nullable`, `partial`, `typedV`, `brandedString`
  (`helpers:packages/convex-helpers/validators.ts:53-501`); `zCustomQuery`, `zCustomMutation`,
  `zid`, `zodToConvex` (`helpers:packages/convex-helpers/server/zod4.ts:106-428`).
- **i18n, feature flags, payments, analytics:** none in core. **Data erasure:** a delete is a
  delete, but old revisions stay until `DOCUMENT_RETENTION_DELAY` (14 days, EDC §9).

## 20. Public API catalog

Core sync exports are in EDC §16. Platform exports:

| Package | Export | Signature | Purpose |
|---|---|---|---|
| convex/server | `Scheduler.runAfter` | `runAfter<FuncRef …>(delayMs: number, functionReference: FuncRef, ...args: OptionalRestArgs<FuncRef>): Promise<Id<"_scheduled_functions">>` (`js:src/server/scheduler.ts:102-106`) | schedule after a delay, in the caller's tx |
| | `Scheduler.runAt` | `runAt<FuncRef …>(timestamp: number \| Date, functionReference: FuncRef, ...args: OptionalRestArgs<FuncRef>): Promise<Id<"_scheduled_functions">>` (`:134-138`) | schedule at a time |
| | `Scheduler.cancel` | `cancel(id: Id<"_scheduled_functions">): Promise<void>` (`:162`) | cancel |
| | `cronJobs` | `export const cronJobs = () => new Crons();` (`js:src/server/cron.ts:198`) | static crons |
| | `Crons.interval` / `hourly` / `daily` / `weekly` / `monthly` / `cron` | `interval<FuncRef …>(cronIdentifier: string, schedule: Interval, functionReference: FuncRef, ...args: OptionalRestArgs<FuncRef>)` (`:321-326`; others `:370-551`) | |
| | `httpRouter` / `HttpRouter.route` | `export const httpRouter = () => new HttpRouter();` (`js:src/server/router.ts:47`); `route = (spec: RouteSpec) =>` (`:161`) | HTTP routing |
| | `httpActionGeneric` | `(func: (ctx: GenericActionCtx<GenericDataModel>, request: Request) => Promise<Response>) => PublicHttpAction` (`js:src/server/impl/registration_impl.ts:741-746`) | HTTP endpoint |
| | `internalMutationGeneric` etc. | `MutationBuilder<any, "internal">` (`registration_impl.ts`, EDC §16) | not callable by clients |
| | `defineApp` | `defineApp<Env extends EnvDefinition = EnvDefinition>(options?: { httpPrefix?: string; env?: Env; })` (`js:src/server/components/index.ts:737`) | app config with typed env |
| | `defineComponent` | `defineComponent<…>(name: string, …)` (`:674`) | component config |
| | `createFunctionHandle` | `async function createFunctionHandle<…>(functionReference)` (`:65`) | storable reference to a function |
| | `StorageWriter.generateUploadUrl` | `generateUploadUrl(): Promise<string>` (`js:src/server/storage.ts:170`) | signed upload URL, 1 h |
| | `StorageActionWriter.store` | `store(blob: Blob, options?: { sha256?: string }): Promise<GenericId<"_storage">>` (`:203-206`) | store from an action |
| | `GenericActionCtx.vectorSearch` | `vectorSearch<TableName …, IndexName …>(tableName: TableName, indexName: IndexName, query: Expand<VectorSearchQuery<…>>): Promise<Array<{ _id: Id<TableName>; _score: number }>>` (`js:src/server/registration.ts:423-432`) | vector query |
| convex-helpers | `customQuery` / `customMutation` / `customAction` / `customCtx` | (`server/customFunctions.ts:265`, `:353`, `:445`, `:173`) | middleware |
| | `Triggers` | `class Triggers<DataModel, Ctx> { register(tableName, trigger); wrapDB }` (`server/triggers.ts:69-96`) | in-tx triggers |
| | `wrapDatabaseReader` / `wrapDatabaseWriter` | (`server/rowLevelSecurity.ts:165`, `:174`) | RLS |
| | `corsRouter` | `(http: HttpRouter, corsConfig?: CorsConfig) => CorsHttpRouter` (`server/cors.ts:99`) | CORS |
| | `HttpRouterWithHono` | class (`server/hono.ts:87`) | Hono as router |
| | `makeActionRetrier` | (`server/retries.ts:56`) | older in-app retrier |
| @convex-dev/workpool | `Workpool` | `new Workpool(component, options: WorkpoolOptions)`; `enqueueAction(ctx, fn, fnArgs, options?): Promise<WorkId>` (`wp:src/client/index.ts:68`, `:95-105`) | bounded, retrying queue |
| | `enqueueMutation` / `enqueueQuery` / `*Batch` / `cancel` / `cancelAll` / `status` | (`:170`, `:230`, `:130`, `:286`, `:297`, `:317`) | |
| | `vOnCompleteArgs` | (`:405`) | onComplete validator |
| @convex-dev/workflow | `WorkflowManager` | `define({ args, returns }).handler(async (step, args) => …)`, `start`, `status`, `cancel`, `cleanup`, `sendEvent` (`wf:src/client/index.ts:498-816`) | durable workflows |
| @convex-dev/action-retrier | `ActionRetrier` | `run<F>(ctx, reference: F, args?, options?)`, `status`, `cancel`, `cleanup` (`ar:src/client/index.ts:73-237`) | retry an action |
| @convex-dev/rate-limiter | `RateLimiter` | `limit(ctx, name, options?): Promise<RateLimitReturns>`, `check`, `reset`, `getValue`, `hookAPI` (`rl:src/client/index.ts:71-256`) | rate limits |
| @convex-dev/aggregate | `TableAggregate` / `DirectAggregate` | `count`, `sum`, `at`, `indexOf`, `insert`, `replace`, `delete`, `trigger()` (`agg:src/client/index.ts:137-1259`) | ordered aggregates |
| @convex-dev/migrations | `Migrations` | `define({ table, migrateOne, batchSize?, customRange?, parallelize? })`, `runner(…)` (`mig:src/client/index.ts:42`, `:146`, `:342`) | data migrations |
| @convex-dev/crons | `Crons` | `register(ctx, schedule, fn, args, name?)`, `get`, `list`, `delete` (`crons:src/client/index.ts:15-126`) | runtime crons |
| @convex-dev/resend | `Resend` | `sendEmail(ctx, { from, to, subject, html … }): Promise<EmailId>`, `status`, `cancelEmail`, `handleResendEventWebhook(ctx, req)` (`resend:src/client/index.ts:265-490`) | email outbox |
| @convex-dev/sharded-counter | `ShardedCounter` | `add`, `inc`, `dec`, `count` (`sc:src/client/index.ts:15-104`) | hot counters |

## 21. Gaps for syncmesh

EC was read at lines 1-160, §9 (935-1115), §11.5, §12-§13 (1212-1440), §17-§22 (1525-1645),
§23.5 (1786-1801) and §28-§31 (2129-2260).

### 21.1 The transactional outbox: `after()` on a judging authority

**What Convex does (§6.1-§6.3).** The scheduled-job row is an ordinary write in the mutation's
transaction. Rollback, OCC retry or a thrown error removes it; commit publishes it; the executor
wakes on the commit through a read-set subscription. A scheduled **mutation** is exactly-once
because its completion state commits with its own writes. A scheduled **action** is at-most-once in
core (`InProgress` committed before the call); at-least-once comes from workpool or the action
retrier, which tell you to be idempotent, and Resend shows how: the outbox row id is the
provider's `Idempotency-Key` (§8).

**Mapping onto EC.** EC §28 item 8 asks for `after(() => …)` through a transactional outbox keyed
for idempotency. The syncmesh authority judges an event in one SQL transaction (EC §11.5, §13.9):
ladder, `.server` guard, replay of `.handler`, verdict. The shape that copies Convex:

```ts
// ★ sketch, not shipped: `after` exists only in the .server context
export const create = createInvoice
  .server(async ({ input, db, errors, after }) => {
    if (input.amountCents > await creditLimit(db, input.customerId)) throw errors.CREDIT_LIMIT();
    after(sendInvoiceEmail, { invoiceId: input.invoiceId });        // a .server-only procedure
  })
  .handler(async ({ input, db, id, now, principal }) => { … });
```

1. **`after(target, input, options?)` inserts a row into an `authority-only` outbox table** (EC §6
   `replicate: "authority-only"`) using the judging transaction, exactly as `SchedulerModel::schedule`
   uses `self.tx` (`be:crates/model/src/scheduled_jobs/mod.rs:238-328`). Refused means the guard or
   handler threw before commit (EC §9.5), so the row is gone with everything else. Corrected means
   the authority's replay is what committed, so the job sees the authority's effects, not the
   device's.
2. **Only `.server` gets `after`.** `.handler` also runs on the device, offline; a side effect there
   would fire before any verdict, or twice. The build plugin already strips `.server` from device
   bundles (EC §9.6), so `after`'s targets never ship to phones.
3. **Release on a final verdict.** If the authority commits the verdict and its checkpoint in one
   transaction, the outbox rows become dispatchable at that commit, the same as Convex. If
   checkpoints are batched (`checkpointEvery: 5 s`, EC §20), the rows commit with the verdict but
   carry the event id, and the dispatcher only takes rows whose event a **fsynced checkpoint** covers
   (EC §13.7 "checkpoints are fsynced before emission"). That stops a side effect from running for a
   verdict a crash could lose before it was signed.
4. **The idempotency key is the event, not a session.** `key = (author, partition, seq) + after-index`
   (or a caller-named key). Rung 3 of the ladder already dedups redelivered events before judging
   (EC §12), so a resend can't register a second job. The key goes to the provider, Resend-style
   (`resend:src/component/lib.ts:574-580`), so a dispatcher crash between "sent" and "marked sent"
   is harmless.
5. **Dispatch is at-least-once with a bounded retry and a terminal state.** Copy workpool's
   `{ maxAttempts, initialBackoffMs, base }` and `NonRetryableError` (§6.5), not the core
   scheduler's unbounded system-error retry (§6.2). A job out of attempts becomes a `$recovery`
   issue, the EC §13.8 way.
6. **One dispatcher per partition**, under the advisory-lock lease EC already uses for checkpoint
   writers (EC §13.7, §30.3 #10). A `NOTIFY` wakes it (EC §30.3 #5); the `next_at` index is polled as
   a fallback, which is Convex's subscribe-then-sleep loop (`scheduled_jobs/mod.rs:246-362`).
7. **The job's writes are authority events.** A `.server` procedure run by the dispatcher writes
   through the mesh like `server.$correct` (EC §13.9), so devices see its results in the next
   checkpoint. The pattern "mutation schedules an action, action calls a mutation to record the
   result" becomes "verdict enqueues a job, job writes an authority event".

**What changes because the write was made offline, days earlier.**

| Issue | Convex | syncmesh needs |
|---|---|---|
| Clock for `delay` | `runAfter` adds `delayMs` to the isolate's `Date.now()`, which is commit time (`js:src/server/impl/scheduler_impl.ts:99`) | `now` in a handler is the **event's stamp** (EC §4), possibly days old. `after(…, { delay })` must count from the **verdict** (`checkpoint.at`), and `{ at }` must be an absolute `Temporal.Instant`. Never derive a delay from `now` |
| Stale effects | n/a | `after(…, { notAfter: Temporal.Duration })`: drop the job, with a recorded reason, if the event is older than that when judged. "Your code is 123456" from a 3-day-old write is useless |
| Whose code decides | the code deployed at commit | the authority's **current** `.server` code chooses the side effect for an event the device wrote under older code (EC §28 item 7, §30.3 #9). The procedure version should ride on the job row |
| Identity | scheduled jobs run with `Identity::Unknown` (`scheduled_jobs/mod.rs:1074`) | the job carries the event's `principal` (from the grant judged at `basis`, EC §13.6) as data. The grant may be revoked by dispatch time; the job runs as the authority **on behalf of** that principal, and the doc says so |
| Burst on reconnect | at most 1,000 scheduled per transaction (`knobs.rs:500-501`) | a phone back after a week uploads hundreds of events; group commit (EC §30.3 #4) puts all their `after` rows in one transaction. Cap per batch, and serialize by key (workpool `maxParallelism`) so an outage doesn't become an email storm |
| Authority outage | n/a | no verdicts, so no side effects, for the whole outage (EC §13.7). Stated plainly: side effects are delayed by authority downtime, not by device downtime |
| Refusal side effects | a failed scheduled mutation is marked `Failed` in a **new** transaction (`scheduled_jobs/mod.rs:900-920`) | the author may be offline when refused. An `onRefused` outbox row, written in the transaction that records the refusal in the checkpoint, lets the app tell them by email or push |
| Restore from backup | `maxObservedTimestamp` guard (EDC §7.7) | EC §13.7 adopts newer checkpoints from the mesh "as binding before judging anything". Their outbox rows were in the lost database, so those jobs are gone, or re-created if the events are re-judged. The event-derived key makes a re-created job deduplicate at the provider; a lost job needs the outbox in the backup's WAL or a rule to re-derive it. **Open** |
| Stand-in checkpointer | n/a | a stand-in (EC §13.7) that judges `.server` steps needs the same outbox and dispatcher, or must not judge procedures that call `after`. **Open** |

**Verdict: steal**, with the clock, staleness, identity and burst rules above. It closes EC §28
item 8.

### 21.2 Other gaps

| Capability (this dossier) | EC today | Verdict | Shape in syncmesh |
|---|---|---|---|
| **Durable scheduler**: `runAfter`/`runAt`/`cancel`, a status row per job, one-week retention (§6.1-6.3) | §20: "a scheduled job is plain app code calling a `.server` procedure" with `setInterval`; §30.3 #10 mentions the advisory lock | **steal** | the `after` outbox of 21.1 is the scheduler. Expose job state through `$inspect` and a `.server` query; `Temporal.Instant`/`Duration` only |
| **Crons declared in code, diffed at deploy**, UTC, splayed, missed runs skipped and logged, last 5 runs kept (§6.4) | `setInterval` in app code (§20) | **steal** | `createServer({ crons: { sweepStale: { every: Temporal.Duration.from({ hours: 1 }), run: issues.sweepStale } } })`, run by the partition lease holder. Choose skip-missed explicitly; add `tz` (the crons component has it, `crons:src/component/public.ts:38`) |
| **Work pools**: per-pool parallelism, retry policy, `onComplete` run inside the completion transaction (§6.5) | nothing | **steal** | `after(…, { pool: "email" })` with `createServer({ pools: { email: { parallelism: 4, retry: { attempts: 5, backoff: … } } } })`; `onComplete` is a `.server` procedure whose writes are authority events |
| **Workflows**: journaled replay, `sleep`, `awaitEvent`, determinism by patching (§6.6) | §4 already replays `.handler` deterministically with `id()`/`now` from the event, and lints `crypto.randomUUID()`/`Temporal.Now` | **adapt later** | the same idea, server-only: a workflow is a `.server` chain whose steps are `after` jobs and whose journal is an authority-only table. Note workflow's honest TODOs (`Date` locale methods unpatched, `wf:src/client/environment.ts:75-80`) match EC §28 item 3 |
| **Middleware** with `input → handler → onSuccess` in the transaction (§2) | §28 item 11 wants `.use(mw)` with client and server halves | **steal** | `onSuccess` inside the transaction is the right slot for audit rows. Add `onError` (Convex has none). On the device half, middleware must be deterministic like `.handler` |
| **In-transaction triggers** (§2) | rules see `old`/`next` (EC §8) but nothing reacts to a write | **adapt** | an authority-side trigger runs in the judging transaction and writes authority events; a device-side trigger would need replay determinism. Convex's own warning about trigger graphs seeing half-done state (`triggers.ts:142-147`) argues for keeping it authority-only |
| **Rate limits**: token bucket or fixed window, sharded, transactional with the caller, `reserve` + `retryAfter` (§13) | `RateLimited` is a retryable error (§21); rung 0 has per-peer and per-IP budgets (§12); §28 item 11 lists per-user limits as open | **adapt** | an offline write can't be rate-limited when made. At the authority, refusing a days-old event for "too many requests" punishes the author for being offline. Limit **dispatch** (`after` jobs, `.server`-only calls, grant requests) per principal; for writes, use grant-level quotas checked at `basis` |
| **Aggregates** (B-tree count/sum/rank kept in the same transaction) and **sharded counters** (§19) | `counter` merge kind as a PN-counter (§14); §30.3 #10: aggregates re-run in full | **adapt** for aggregates, **skip** sharded counters | an authority-only aggregate table maintained in the judging transaction serves `.server` queries; devices keep computing locally. The PN-counter already avoids the write contention sharded counters exist for |
| **Data migrations**: batched, resumable by cursor, dry run by throw-to-roll-back, serial lists (§3) | §6: "a breaking change is a new partition kind plus a `.server` migration procedure"; §28 item 12: the flow isn't written | **adapt** | each batch is one authority transaction emitting authority events, so devices receive the change through checkpoints; resume from a cursor row; dry run = run the batch and refuse to commit. Old-schema events still arriving from offline devices are parked (EC §12 rung 5) or judged by the versioned handler (§30.3 #9) |
| **Files over HTTP**: 1 h signed upload URL, SHA-256 check, `_storage` metadata, range serving (§9) | §19: content-addressed blobs (`BlobHash`), `put`/`fetch`/`retain`/`release`, served only to peers covered for the partition | **adapt** | EC's model is better for peers. Add for thin clients and web: `$blobs(instance).uploadUrl({ validFor })` signed by the authority, and HTTP serving that checks the caller's read policy (Convex URLs are bearer links, §9). Define unreferenced-blob GC, which Convex lacks |
| **Text search** (reactive, BM25) and **vector search** (actions only) (§19) | nothing | **adapt** | devices: SQLite FTS5 over the local replica, which works offline; the authority: a `.server` query. Vectors: authority-only, never on devices |
| **Env vars**: system table, transactional reads, typed declaration in `defineApp({ env })`, limits, audit (§12) | `process.env.X!` in the §20 example | **steal** the typed declaration | `createServer({ env: { ISSUER_SEED: z.string(), … } })` validated at boot, available as `env` in `.server` ctx. The build plugin must fail if `env` is reachable from a device bundle |
| **Components**: isolated table namespaces, env bound by the parent, calls as subtransactions that roll back alone (§2, §3, §5) | nothing; reuse is npm packages of procedures | **adapt** | the subtransaction rule is worth stating for `.server` calling another procedure: a caught failure undoes only the callee's writes. A packaging unit for reusable backend modules (auth, email) can wait |
| **HTTP actions**: raw `Request → Response` routes for webhooks; incoming Svix verification (§7, §11) | procedures with routes over oRPC (§9) | **steal** | `createServer({ routes: { "POST /webhooks/resend": handler } })` for bodies that aren't procedure input, plus a `verifyWebhook` helper. The handler writes through the mesh as the authority |
| **Outgoing signed webhooks** (only for log sinks; HMAC without timestamp) (§7) | nothing | **steal, better** | an `after` target that POSTs with an Ed25519 signature by the authority key over `(timestamp, body)`. syncmesh already has the key and the verifier |
| **Log streams and deployment audit log** (§15) | `onTelemetry` (§20); §30.3 #10 OpenTelemetry metrics | **steal** the audit log | events are already signed and hash-chained, so data writes are audited. Admin acts aren't: `$policy.set`, grant revocation, `$correct`, env changes, migrations, impersonation need an append-only log, and the checkpoint already hashes `policy` and `revocations` (EC §13.1) |
| **Impersonation** (`ActingUser`) (§4) | nothing | **adapt** | an admin "acting as" a user must never sign with that user's device key. The writes are authority events tagged `{ actingFor: principal, by: admin }`, judged under the user's rules |
| **Admin keys / deploy keys** (§4, §12) | issuer and authority seeds in env (§20) | **adapt** | separate a deploy credential (push code, run migrations) from the authority signing key; §28 item 9 (key rotation) is still open |
| **Preview deployments** created per branch, seeded by `--preview-run` (§3, §17) | nothing | **adapt** | a preview authority needs its **own authority key and epoch**, so a device can never mix a preview chain with production (EC §13.7 epoch rule). Seed by running a `.server` procedure |
| **Export / import**: one-snapshot ZIP; import into hidden tables, then atomic swap; modes (§17) | certified snapshots for join (§13.2); restore from backup (§13.7) | **adapt** | export = a certified snapshot plus JSONL for humans (and GDPR access requests). Import must become authority events, or devices never see it; a hidden-table swap would bypass the ladder (EC §12 "direct database writes are blocked") |
| **Testing the scheduler with fake time** (`finishAllScheduledFunctions`) (§18) | `@syncmesh/testing`: `advance(duration)` on the mock authority (§22) | **steal** | add `drainJobs()` and make `advance` fire due `after` jobs and crons; add the offline cases from 21.1 to the rejection suite |
| **Health checks, pause, usage limits** (§13) | `$status` (§22) | **steal** small | `/healthz` reporting checkpoint lag, outbox depth and lease ownership |
| **Internal procedures** (not callable by clients) (§2) | none named; any routed procedure is callable | **steal** | `after` and cron targets should be unroutable: a `.server`-only procedure without `.route()`, or an explicit `.internal()`, that HTTP and peers can't reach |

### 21.3 What EC already does better

- **Idempotency is keyed by the event**, which is signed and durable on the device, not by an
  in-memory `(sessionId, requestId)` that dies with the tab (EDC §7.7, §11; EC §2 invariant 2).
  Convex's components rebuild this by hand (Resend's `idempotencyKey`, workpool's `workId`).
- **The device keeps a durable outbox** (EC §13.8 "outbox = log"); Convex loses pending mutations on
  reload (EDC §11).
- **Default deny and `old`/`next` rules** versus Convex's default allow and an RLS wrapper that
  doesn't check a patch's new value (EDC §4).
- **Counters merge as PN-counters**; Convex needs a sharded-counter component to dodge OCC and still
  contends on read (§19).
- **Blobs are content-addressed and scoped to a partition's grants**; Convex file URLs are bearer
  links and orphans are never collected (§9).
- **Determinism is designed in** (`id()` and `now` from the event, a lint), where Convex's workflow
  component patches `Math.random` and `Date` at runtime and admits gaps
  (`wf:src/client/environment.ts:75-80`).
- **Every data write is signed and hash-chained**, so the data audit trail Convex keeps for
  dashboard edits only (§15) is built in.
