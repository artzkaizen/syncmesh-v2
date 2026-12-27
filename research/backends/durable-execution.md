# Durable execution and background work: Temporal, Inngest, Trigger.dev v4, DBOS

The question: **what does a complete backend need for background work and durable execution that
`research/engine-complete.md` (EC) doesn't have?** EC already has a deterministic, replayed write
(`.handler`), an authority that judges it (§4, §13.4) and one SQL transaction per write (§11.5).
It lists side effects in `.server` (§28 #8), handler determinism (§28 #3), procedure versioning
(§30.3 #9) and scheduled jobs (§20, §30.3 #10) as open. These four products each solve those
problems, in four different ways, and are read here from source.

| Tag | Product | Repo | Commit (date) | Clone | Main package version |
|---|---|---|---|---|---|
| `tsdk:` | Temporal TypeScript SDK | github.com/temporalio/sdk-typescript | `8161cd1cac3567fa4722b9754c33328cb917154b` (2026-10-05) | `/tmp/temporal-20261006` | `@temporalio/workflow`, `worker`, `client`, `activity`, `testing`, `common` all `1.24.0` |
| `tcore:` | Temporal Core (Rust, git submodule of the SDK) | github.com/temporalio/sdk-core | `2deeab98d64a6bc1fac4eab5a942e7889acf8077` | `/tmp/temporal-20261006/packages/core-bridge/sdk-core` | — |
| `ijs:` | Inngest TypeScript SDK | github.com/inngest/inngest-js | `aff5f1f2d6b1b73f4a7c5069810703e49db08213` (2026-10-01) | `/tmp/inngest-js-20261006` | `inngest` `4.21.1`, `@inngest/test` `1.0.0` |
| `igo:` | Inngest server (Go) | github.com/inngest/inngest | `6a2b98ccc6c0dc661b0f3eb74f4e3013d7d2e11a` (2026-10-05) | `/tmp/inngest-go-20261006` | `pkg/inngest/version/version.go:6` says `"dev"` |
| `trg:` | Trigger.dev v4 | github.com/triggerdotdev/trigger.dev | `eb04c3191e3698c3ec4e07fb384c1ed3d9855923` (2026-10-05) | `/tmp/trigger-20261006` | `@trigger.dev/sdk` and `@trigger.dev/core` `4.7.2` |
| `dbos:` | DBOS Transact TS | github.com/dbos-inc/dbos-transact-ts | `762d68745291e658734effd434837d20b4319dd9` (2026-10-02) | `/tmp/dbos-20261006` | repo says `0.0.0-placeholder` (set at publish); npm `@dbos-inc/dbos-sdk` latest is `5.2.11` (from `npm view`, not the repo) |

Not cloned: the Temporal server (Go). Everything Temporal does on the server side (history
storage, retry timers, schedule firing, deployment routing) is **UNVERIFIED** here; only the SDK
and Core are read. Trigger.dev's CRIU checkpoint service is not in the repo either (§11).

**The four models in one table.** Everything below elaborates this.

| | Temporal | Inngest | Trigger.dev v4 | DBOS |
|---|---|---|---|---|
| How a run survives a crash | **replay** the workflow function against an event history | **replay** the function over HTTP; finished steps answered from a memo map | **checkpoint the process** (CRIU) at a wait, restore later; a retry starts `run()` from the top | **replay** the workflow; finished steps answered from `operation_outputs` rows in Postgres |
| Where state lives | Temporal server (not read) | Redis state store + queue (Lua) | Postgres (Prisma) + Redis (queue, locks) | your Postgres (`dbos` schema) |
| Step identity | command sequence number, checked against history | user string id, sha1-hashed, collision-indexed | none: no step memo | per-workflow counter `function_id`, name checked |
| Determinism enforcement | V8 sandbox replaces `Date`, `Math.random`, timers; bundler bans Node modules; Core fails a task on command/history mismatch | none at runtime; 3 ESLint rules | n/a (no replay) | none at runtime; name mismatch at a `function_id` throws; `DBOS.now()` / `DBOS.randomUUID()` are steps |
| Versioning | `patched()` markers in history; worker deployments `PINNED` / `AUTO_UPGRADE` | step ids by name; `StepNotFound` when renamed | a run is locked to the worker version it started on | app version = MD5 of all workflow sources; `DBOS.patch()` |
| Exactly-once | at-least-once activities | at-least-once steps | at-least-once runs | **exactly-once for transactions in the same Postgres** (completion row in the same transaction); at-least-once steps |
| Cron | server-side Schedules with overlap and catch-up policy | cron job id dedups each tick in the queue | Redis worker job per schedule instance, jittered | every process runs the loop; the workflow id `sched-<name>-<time>` is the primary key, so a tick runs once |

---

## 1. What it is and its processes

### Temporal
A platform. Processes: the Temporal server (not read), **workers** you run, and **clients**.
A worker long-polls task queues over gRPC through Core: `poll_workflow_task` /
`poll_activity_task` (`tcore:crates/sdk-core/src/worker/client.rs:470-517`). A workflow task
produces an **activation**; the TypeScript workflow code runs inside a V8 `vm` context
(`tsdk:packages/worker/src/workflow/vm.ts:76`, `vm.createContext({}, { microtaskMode: 'afterEvaluate' })`),
either one context per workflow or one reused per thread (`tsdk:packages/worker/src/worker.ts:605-613`,
option doc at `worker-options.ts:460-466`). Workflow code emits **commands** (start timer,
schedule activity); Core matches them against the history the server sent.

### Inngest
A platform with a self-hostable Go server and SDKs. Processes: the Inngest server (event API,
executor, Redis-backed queue and state, cron, debounce, pause matcher), and **your HTTP
endpoint** that serves functions. The server drives the function: it POSTs an `SDKRequest` with
the trigger event and the memoized step results (`igo:pkg/execution/driver/request.go:44-60`,
field `Actions map[string]any \`json:"steps"\``), signed with `X-Inngest-Signature`
(`igo:pkg/execution/driver/httpdriver/httpdriver.go:330`). The SDK answers `206` with opcodes
when it found new steps (`httpdriver.go:192-206`), or `200` with the result.

### Trigger.dev v4
A platform. Processes: the **webapp** (API, dashboard, run engine), the **run engine** library
(`trg:internal-packages/run-engine/src/engine/index.ts`, 3,478 lines), a Redis run queue, the
**supervisor** that starts a container per run (Docker or Kubernetes,
`trg:apps/supervisor/src/workloadManager/`), and a checkpoint service it calls over HTTP to
suspend and restore a run (`trg:packages/core/src/v3/serverOnly/checkpointClient.ts:23-34`,
`90-101`). The engine records each run's state as an execution snapshot
(`trg:internal-packages/database/prisma/schema.prisma:1433-1453`, `TaskRunExecutionStatus`).

### DBOS Transact
A **library** in your process; there is no server. Its state is a `dbos` schema in Postgres:
`workflow_status`, `operation_outputs`, `notifications`, `workflow_events`, `streams`,
`workflow_schedules`, `application_versions`, `queues`
(`dbos:src/sysdb_migrations/internal/migrations.ts:37-41`, `257`, `276`, `433`). Every process
runs a queue dispatch loop and a scheduler loop and recovers its own pending workflows on boot
(`dbos:src/dbos-executor.ts:390`, `1266-1287`). Processes coordinate only through Postgres rows
and `LISTEN/NOTIFY` (`migrations.ts:52-62`).

## 2. Programming model

### Temporal
A workflow is an exported async function in a bundle; activities are normal functions called
through a proxy (`tsdk:packages/workflow/src/workflow.ts:736`):

```ts
import { proxyActivities, sleep, patched, defineSignal, setHandler, condition } from "@temporalio/workflow";
import type * as activities from "./activities";

const { charge } = proxyActivities<typeof activities>({ startToCloseTimeout: "1 minute" });
export const approve = defineSignal<[boolean]>("approve");

export async function invoice(id: string): Promise<void> {
  let approved: boolean | undefined;
  setHandler(approve, (ok) => { approved = ok; });
  if (!(await condition(() => approved !== undefined, "3 days"))) return;
  if (patched("tax-v2")) { /* new branch */ }
  await charge(id);
  await sleep("1 day");
}
```

Order a call passes through: client interceptors → server → worker → workflow inbound
interceptors (`tsdk:packages/workflow/src/interceptors.ts:59`) → your function → outbound
interceptors on each command (`interceptors.ts:135`) → activity inbound interceptors on the
activity worker (`tsdk:packages/worker/src/interceptors.ts:38`). Updates take an optional
`validator` that runs before the handler (`tsdk:packages/workflow/src/workflow.ts:1580-1600`,
`interfaces.ts:804`).

### Inngest
A function is `createFunction(options, handler)` (`ijs:packages/inngest/src/components/Inngest.ts:1190`);
everything durable is a `step.*` call:

```ts
export const remind = inngest.createFunction(
  { id: "invoice-reminder", triggers: [{ event: "invoice/created" }],
    concurrency: { key: "event.data.customerId", limit: 1 },
    cancelOn: [{ event: "invoice/paid", if: "async.data.id == event.data.id" }] },
  async ({ event, step }) => {
    await step.sleep("wait", "3d");
    await step.run("email", () => sendReminder(event.data.id));
  },
);
```

Middleware hooks, in the order the class declares them: `onRegister`, `transformFunctionInput`,
`wrapRequest`, `wrapFunctionHandler`, `onRunStart`, `onMemoizationEnd`, `transformStepInput`,
`wrapStep`, `wrapStepHandler`, `onStepStart` / `onStepComplete` / `onStepError`,
`transformSendEvent` / `wrapSendEvent`, `onRunComplete` / `onRunError`
(`ijs:packages/inngest/src/components/middleware/middleware.ts:369-566`).

### Trigger.dev v4
A task is `task({ id, run, ...options })` (`trg:packages/trigger-sdk/src/v3/tasks.ts:90`).
Options include `retry`, `queue`, `concurrency`, `maxDuration`, `ttl`, `init`, `cleanup`,
`middleware`, `onStart`, `onSuccess`, `onFailure`, `catchError`, `onWait`, `onResume`
(`trg:packages/core/src/v3/types/tasks.ts:206-398`):

```ts
import { task, wait, idempotencyKeys } from "@trigger.dev/sdk";

export const charge = task({
  id: "charge-invoice",
  retry: { maxAttempts: 5 },
  run: async (payload: { invoiceId: string }) => {
    const token = await wait.createToken({ timeout: "1d" });
    const approval = await wait.forToken<{ ok: boolean }>(token);
    // ...
  },
});

await charge.trigger({ invoiceId }, {
  idempotencyKey: await idempotencyKeys.create(invoiceId), idempotencyKeyTTL: "1h", concurrencyKey: customerId,
});
```

### DBOS
Workflows and steps are registered functions (`dbos:src/dbos.ts:1780`, `2079`); a workflow is
started with an id (`dbos.ts:1347`, `StartWorkflowParams` at `151-168`):

```ts
import { DBOS } from "@dbos-inc/dbos-sdk";

const charge = DBOS.registerStep(async (id: string) => stripe.charge(id), { name: "charge", retriesAllowed: true, maxAttempts: 5 });
const invoice = DBOS.registerWorkflow(async (id: string) => {
  await charge(id);
  await DBOS.sleep(86_400_000);
}, { name: "invoice" });

const handle = await DBOS.startWorkflow(invoice, { workflowID: `invoice-${id}` })(id);
```

Order inside a step call: reserve the next `function_id` synchronously
(`dbos:src/dbos-executor.ts:908`) → check cancellation → look up a recorded result at
`(workflow, function_id)` and return it if found → run with retries → record the result
(`dbos-executor.ts:940-1108`).

## 3. Data

### Temporal
History lives in the server (not read, **UNVERIFIED**). The SDK gives workflow code no database;
state is local variables rebuilt by replay. `continueAsNew` throws a `ContinueAsNew` command to
start a fresh history with new arguments (`tsdk:packages/workflow/src/workflow.ts:1212-1278`).

### Inngest
Run state is Redis hashes written by Lua: `new.lua` refuses to recreate a run whose events key
exists (`igo:pkg/execution/state/redis_state/lua/new.lua:21-23`); `saveResponse.lua` refuses a
second, different output for a step and treats an identical one as idempotent
(`saveResponse.lua:23-32`). No app database access is provided.

### Trigger.dev v4
Postgres via Prisma: `TaskRun` carries `idempotencyKey`, `idempotencyKeyExpiresAt`, `queue`,
`concurrencyKey`, `lockedToVersionId`, `priorityMs`, `delayUntil`, `ttl`, `maxAttempts`
(`trg:internal-packages/database/prisma/schema.prisma:1054-1148`), unique on
`(runtimeEnvironmentId, taskIdentifier, idempotencyKey)` (`schema.prisma:1259`). `Waitpoint` rows
(`RUN`, `DATETIME`, `MANUAL`, `BATCH`) block runs (`schema.prisma:1492-1567`).

### DBOS
The whole engine is SQL. `operation_outputs` has primary key `(workflow_uuid, function_id)`
(`dbos:src/sysdb_migrations/internal/migrations.ts:37`); `workflow_status` has primary key
`workflow_uuid` (`:39`). Migrations are an ordered TypeScript array of SQL strings, some marked
`online` and built `CONCURRENTLY` (`migrations.ts:16-23`, `475-481`). App data stays in your
database through a "data source" (Drizzle, Knex, Kysely, Prisma, TypeORM, node-postgres,
postgres.js: `dbos:packages/*-datasource`), which adds a `transaction_completion` table
(`dbos:src/datasource.ts:354-365`).

## 4. Identity
n/a for all four. Temporal and Trigger.dev authenticate workers and API callers with API keys
or mTLS; Inngest signs requests with a signing key (`igo:pkg/execution/driver/httpdriver/util.go:23`);
DBOS stores an `authenticated_user` column but has no sign-in (`migrations.ts:39`).

## 5. Authorization and tenancy
- **Temporal:** namespaces on the server (**UNVERIFIED**, server not read).
- **Inngest:** account → environment → app → function; concurrency `scope: "fn" | "env" | "account"` (`ijs:packages/inngest/src/types.ts:1527`).
- **Trigger.dev:** organization → project → runtime environment; every run is scoped by `runtimeEnvironmentId` (`schema.prisma:1259`); the idempotency path re-checks the parent run is in the caller's environment (`trg:apps/webapp/app/runEngine/concerns/idempotencyKeys.server.ts:489-500`).
- **DBOS:** none beyond Postgres roles (`dbos:src/system_database.ts` `getDbosSchemaPermissionsSql`, from line 367) and an `application_name` column that keeps several apps apart in one schema (`migrations.ts:766-788`).

## 6. Background work

This is the section that matters. Each product gets the same rows: durable steps, timers and
waits, retries, idempotency, flow control, failure and dead letters, scheduling, exactly-once.

### Temporal

**Steps.** Activities are at-least-once calls scheduled by a command; their result comes back in
history and is replayed, not re-run. Local activities record a marker instead
(`tcore:crates/sdk-core/src/worker/workflow/machines/workflow_machines.rs:360-375`).

**Timers.** `sleep(ms)` allocates a timer sequence number and pushes a `startTimer` command
(`tsdk:packages/workflow/src/workflow.ts:189-200`); a plain `setTimeout` is rewritten to the
same command inside the sandbox (`global-overrides.ts:51-88`).

**Waits.** Signals, queries and updates by name (`workflow.ts:1426`, `1445`, `1462`); `condition(fn, timeout)` blocks
until state changes (`workflow.ts:1357-1371`).

**Retries and timeouts.** `RetryPolicy { initialInterval, backoffCoefficient, maximumInterval,
maximumAttempts, nonRetryableErrorTypes }` (`tsdk:packages/common/src/retry-policy.ts:9-45`).
Activity timeouts: `scheduleToCloseTimeout`, `startToCloseTimeout`, `scheduleToStartTimeout`,
`heartbeatTimeout` (`common/src/activity-options.ts:103-137`); an activity calls
`Context.heartbeat(details)` (`tsdk:packages/activity/src/index.ts:419`) and reads
`cancellationSignal` (`:355`). `ApplicationFailure.nonRetryable(...)` and a per-failure
`nextRetryDelay` (`common/src/failure.ts:193-253`).

**Idempotency.** The workflow id is the key. Reuse policy: `ALLOW_DUPLICATE`,
`ALLOW_DUPLICATE_FAILED_ONLY`, `REJECT_DUPLICATE`, `TERMINATE_IF_RUNNING`
(`common/src/workflow-options.ts:17-37`), plus a conflict policy for a running workflow.

**Long histories.** `continueAsNew` (`workflow.ts:1212-1278`).

**Scheduling.** Server-side Schedules created by the client (`tsdk:packages/client/src/schedule-client.ts:206-209`)
with `overlap` (`SKIP`, `BUFFER_ONE`, `BUFFER_ALL`, `CANCEL_OTHER`, `TERMINATE_OTHER`,
`ALLOW_ALL`; `client/src/schedule-types.ts:843-880`) and `catchupWindow` for ticks missed while
the server was down (`schedule-types.ts:43-54`).

**Side effects inside workflow code.** Sinks export data out of the sandbox and by default don't
run during replay (`callDuringReplay`, `tsdk:packages/worker/src/sinks.ts:33-46`), with a stated
caveat that a sink can still run twice.

### Inngest

**Steps.** `step.run(id, fn)` (`ijs:packages/inngest/src/components/InngestStepTools.ts:328`,
`757`). The id is sha1-hashed (`execution/engine.ts:3354-3356`); a repeated id gets an index
suffix (`resolveStepIdCollision`, `engine.ts:3395-3436`). On each request the function runs from
the top; a step whose hashed id is in `stepState` resolves at once (`engine.ts:2974-2989`). When
exactly one new step is found and the executor allows it, the SDK runs it inline
(`getEarlyExecRunStep`, `engine.ts:1618-1648`); otherwise it returns the planned steps and the
server calls back per step (`requestedRunStep`, `engine.ts:1590-1608`). A result is
JSON-round-tripped before resuming so a later replay sees the same value (`engine.ts:3016-3023`).
Server side: `handleGeneratorStep` saves the output, tolerates a duplicate, then re-enqueues
discovery (`igo:pkg/execution/executor/executor.go:4383-4440`).

**Opcodes.** `StepRun`, `StepPlanned`, `Sleep`, `WaitForEvent`, `WaitForSignal`,
`InvokeFunction`, `StepNotFound`, `RunComplete`, `DeferAdd`, … (`ijs:packages/inngest/src/types.ts:249-288`).

**Timers and waits.** `step.sleep(id, number | string | Temporal.DurationLike)`
(`InngestStepTools.ts:834-865`); `step.waitForEvent(id, { event, timeout, if | match })`, where
`match: "data.id"` becomes `event.data.id == async.data.id` (`InngestStepTools.ts:667-755`,
`723`). The server stores a `Pause` with an expression and expiry (`igo:pkg/execution/state/pause.go:173-200`)
and resumes the run when a later event matches (`executor.go:3684`). `step.invoke` calls another
function and waits for it (`InngestStepTools.ts:914`).

**Flow control** (all keys are expressions over event data; `ijs:packages/inngest/src/components/InngestFunction.ts`):

| Option | Line | Meaning |
|---|---|---|
| `concurrency: number \| { limit, key?, scope? } \| [two]` | 447, `types.ts:1499-1528` | concurrent steps per key |
| `throttle: { limit, period, key?, burst? }` | 524 | delay starts past the limit (queued) |
| `rateLimit: { limit, period, key? }` | 501 | drop starts past the limit (lossy) |
| `debounce: { period, key?, timeout? }` | 563 | run once after quiet; newest event wins |
| `batchEvents: { maxSize, timeout, key?, if? }` | 456 | one run per batch of events |
| `priority: { run }` | 599 | expression returning −600…600 s offset |
| `singleton: { key?, mode: "skip" \| "cancel" }` | 653 | one active run per key |
| `idempotency: string` | 493 | key expression; one run per key |
| `cancelOn: [{ event, if? }]` | 669, `types.ts:1535-1556` | cancel when a matching event arrives |
| `timeouts: { start?, finish? }` | 617 | cancel if queued or running too long |
| `retries: 0…20` | 676 | per step, default 3 |
| `onFailure` | 707 | handler after retries run out |

Server side, concurrency, throttle and rate limits are one Lua "constraint API": in-progress
leases counted per key with expiry, and GCRA for throttle and rate limit
(`igo:pkg/constraintapi/lua/acquire.lua:95`, `239-249`), with a constraint-check idempotency key
that skips GCRA on a retried request (`acquire.lua:167-168`). `cancelOn` is a `Pause` with
`Cancel: true` and a deterministic id so creating it is idempotent (`executor.go:819-834`).
Debounce: a debounce key holds the latest event and a queue item fires later
(`igo:pkg/execution/debounce/debounce.go:40-44`). Singleton: a lock per key, skip or cancel
(`igo:pkg/execution/singleton/singleton.go:69-72`).

**Retries.** Server backoff table 15 s, 30 s, 1 m … 2 h, plus up to 30 s jitter
(`igo:pkg/backoff/backoff.go:10-58`). The SDK throws `NonRetriableError` or `RetryAfterError`
(`ijs:packages/inngest/src/components/NonRetriableError.ts:10`, `RetryAfterError.ts:14`); the
server reads `x-inngest-no-retry` and the status code (`httpdriver/util.go:18`, `httpdriver.go:460`).

**Idempotency.** Run key = function id + (idempotency key, else the event's internal id, else the
batch id) (`igo:pkg/execution/executor/executor.go:715-737`), stored with `SET NX GET EX 24h`
(`igo:pkg/execution/state/redis_state/redis_state.go:400-428`; `FunctionIdempotencyPeriod = 24 * time.Hour`,
`igo:pkg/consts/consts.go:140`).

**Failure handler.** `onFailure` is registered as a second function triggered by
`inngest/function.failed` filtered to this function id, with 1 attempt
(`InngestFunction.ts:225-252`).

**Scheduling.** A cron tick is a queue item whose job id is
`{schedule}:{expr}:{fnID}:{fnVersion}:cron:schedule` (`igo:pkg/execution/cron/manager.go:154-156`),
so the queue dedups a tick; jitter is deterministic from a seed (`cron/cron.go:92-102`).

### Trigger.dev v4

**Steps.** None. There is no memo of work inside `run()`. A retry is a new attempt that runs
`run()` from the start (`trg:internal-packages/run-engine/src/engine/retrying.ts:49-128`).
Durability comes from (a) checkpointing the container at a wait and (b) child runs with
idempotency keys.

**Waits.** `wait.for` / `wait.until` (`trg:packages/trigger-sdk/src/v3/wait.ts:396`, `466`);
short waits under a threshold just `setTimeout` in-process (`wait.ts:407-419`). Wait tokens:
`wait.createToken`, `wait.forToken`, `completeToken` (`wait.ts:547-572`), with an optional
`idempotencyKey` and TTL on the token (`trg:packages/core/src/v3/schemas/api.ts:1819-1834`). The
engine blocks a run on waitpoints (`engine/index.ts:2206-2245`) and `completeWaitpoint` unblocks
it (`index.ts:2249`).

**Checkpoint and restore.** A run can be checkpointed in `RUN_CREATED`, `QUEUED`, `EXECUTING`,
`EXECUTING_WITH_WAITPOINTS`, `QUEUED_EXECUTING` (`engine/statuses.ts:21-31`). After the snapshot
exists the engine moves the run to `SUSPENDED` (`systems/checkpointSystem.ts:38-42`, `261`); a
checkpoint for a snapshot that is no longer the latest is discarded (`checkpointSystem.ts:89`).

**Retries.** `retry: { maxAttempts, factor, minTimeoutInMs, maxTimeoutInMs, randomize, outOfMemory }`
(`trg:packages/core/src/v3/schemas/schemas.ts:114-136`). An OOM can retry on a larger machine
(`retrying.ts:61-80`). `AbortTaskRunError` stops retries (`trg:packages/core/src/v3/errors.ts:53`).

**Idempotency.** `idempotencyKeys.create(key, { scope })` hashes the key with the parent run id
(scope `"run"`, the default) or run id + attempt (`"attempt"`) or nothing (`"global"`)
(`trg:packages/core/src/v3/idempotencyKeys.ts:142-178`). The server's default TTL is 30 days
(`trg:apps/webapp/app/runEngine/concerns/idempotencyKeys.server.ts:163-167`). An expired key, or
a key whose run failed or expired, is cleared and a new run created (`idempotencyKeys.server.ts:446-475`).

**Queues and keys.** `queue({ name, concurrencyLimit })` and named `concurrencyLimit({ name, total })`
shared across tasks (`trg:packages/trigger-sdk/src/v3/shared.ts:203-237`). Per trigger:
`queue`, `concurrency`, `concurrencyKey`, `delay`, `ttl`, `priority`, `version`, `debounce`
(`trg:packages/core/src/v3/types/tasks.ts:825-1020`). A `concurrencyKey` makes its own Redis
queue (`trg:internal-packages/run-engine/src/run-queue/keyProducer.ts:111-136`). Priority is a
negative offset in ms on the queue timestamp (`schema.prisma:1134-1136`).

**Scheduling.** `schedules.task({ id, cron, run })` (`trg:packages/trigger-sdk/src/v3/schedules/index.ts:74`).
The schedule engine enqueues one Redis job per instance, id `scheduled-task-instance:${instanceId}`
(`trg:internal-packages/schedule-engine/src/engine/index.ts:846-861`), moved up to 30 s early by
a hash of time and instance to spread load (`distributedScheduling.ts:5-37`). The trigger it makes
passes no idempotency key (`trg:apps/webapp/app/v3/scheduleEngine.server.ts:112-124`); so whether
a retried job can create a second run for one tick is **UNVERIFIED**.

**Locks.** Each run's state changes take a Redlock lock (`trg:internal-packages/run-engine/src/engine/locking.ts:66-67`).

### DBOS

**Steps.** `DBOS.registerStep` / `DBOS.runStep(fn, config)` (`dbos:src/dbos.ts:2079`, `2128`).
The step's position is a counter, reserved before any `await` (`dbos-executor.ts:908`). If
`operation_outputs` has a row at `(workflow, function_id)` it is returned, after checking the
recorded function name matches, else `DBOSUnexpectedStepError` (`dbos-executor.ts:940-952`). After
the step runs, the result is inserted with
`ON CONFLICT (workflow_uuid, function_id) DO UPDATE SET completed_at_epoch_ms = operation_outputs.completed_at_epoch_ms RETURNING completed_at_epoch_ms`;
a different completion time means another execution wrote it, which throws
`DBOSStepNondeterminismError` (`dbos:src/system_database.ts:5042-5100`).

**Ownership fence.** A claimed workflow gets an `owner_xid` (`system_database.ts:3742`). Before
writing a step result, the owner is re-read `FOR NO KEY UPDATE` in the same transaction
(`#checkOwner`, `system_database.ts:5118-5122`). A stale executor (one that lost its claim while
paused) gets `DBOSWorkflowConflictError` and stops, instead of recording.

**Transactions: exactly-once.** A data-source transaction inserts
`(workflow_id, function_num, output)` into `transaction_completion` **inside the user's own
transaction**, `ON CONFLICT DO NOTHING RETURNING`; zero rows means a concurrent execution already
committed this step, so the user transaction rolls back and the recorded result is returned
(`dbos:packages/drizzle-datasource/index.ts:138-156`, `182-262`). Before running, it checks for a
recorded result (`index.ts:119-136`, `204-207`). Serialization failures retry with backoff
1 ms × 1.5 up to 2 s (`index.ts:194-197`, `240-246`). The table: `dbos:src/datasource.ts:354-365`.
The system database has the same pattern for its own transactional steps
(`runTransactionalStep`, `system_database.ts:1781-1815`).

**Determinism helpers.** `DBOS.now()` and `DBOS.randomUUID()` are checkpointed internal steps
(`dbos.ts:1223-1240`). `DBOS.sleep` records its wake time as a step, so a restarted workflow
sleeps only the remainder (`dbos.ts:1190-1208`, `system_database.ts:2827-2831`).

**Retries.** Step config `retriesAllowed`, `intervalSeconds`, `maxAttempts` (default 3),
`backoffRate` (default 2), `shouldRetry(err)`, `timeoutMS` (`dbos:src/step.ts:7-20`); the interval
is capped at 1 h (`dbos-executor.ts:914`, `1010-1080`). Workflow-level `maxRecoveryAttempts`
moves a workflow to status `MAX_RECOVERY_ATTEMPTS_EXCEEDED`, the dead-letter state
(`dbos:src/workflow.ts:81-83`, `227`; `system_database.ts:1317`).

**Idempotency.** The workflow id is the primary key. Starting with an existing id returns the
existing workflow, or throws `DBOSConflictingWorkflowError` if its name, class or config differ
(`system_database.ts:1275-1287`). A queue `deduplicationID` is unique per queue while not null
(`migrations.ts:479`), with policy `'reject' | 'return-existing'` (`system_database.ts:359-364`).

**Queues.** `DBOS.registerQueue(name, { workerConcurrency, globalConcurrency, rateLimit,
partitionConcurrency, partitionWorkerConcurrency, partitionRateLimit, ... })`
(`dbos.ts:2549`, `wfqueue.ts:43-73`). Dequeue is one Postgres transaction
(`system_database.ts:3569-3772`):
1. If the queue shares a budget across processes, `BEGIN ISOLATION LEVEL REPEATABLE READ`, or
   `SERIALIZABLE` when partitions also share a queue-wide budget (`:3593-3596`).
2. Count rate-limited starts in the window and running (`PENDING`) workflows (`:3600-3628`).
3. `SELECT … ORDER BY priority, created_at LIMIT n` with `FOR UPDATE NOWAIT` (shared budget) or
   `FOR UPDATE SKIP LOCKED` (`:3698-3715`), **only rows of this application version** (`:3688-3693`).
4. `UPDATE … SET status = 'PENDING', owner_xid, executor_id, started_at_epoch_ms … RETURNING`
   (`:3739-3762`).

**Enqueue from SQL.** `dbos.enqueue_workflow(workflow_name, queue_name, positional_args, …,
workflow_id, deduplication_id, priority, delay_until_epoch_ms, …)` is a Postgres function
(`migrations.ts:798-830`), so any SQL session can enqueue; the test calls it from a plain client
(`dbos:tests/pg-client-functions.test.ts:106-115`). Calling it inside an app transaction makes the
enqueue commit or roll back with that transaction by Postgres semantics; no test does that
(**UNVERIFIED** by test).

**Scheduling.** Every process runs the scheduler loop. Each tick's workflow id is
`sched-${scheduleName}-${date.toISOString()}` (`dbos:src/scheduler/scheduler.ts:289`), so the
primary key makes two processes' ticks collapse into one run; the pre-check is "for performance
only, not needed for correctness" (`scheduler.ts:292-296`). With `automaticBackfill`, ticks
missed since `last_fired_at` are enqueued on restart (`scheduler.ts:176-195`). A tick is enqueued
to the **latest** application version (`scheduler.ts:324-332`). API: `DBOS.createSchedule`,
`pauseSchedule`, `backfillSchedule`, `triggerSchedule` (`dbos.ts:2304-2492`).

**Debounce.** `Debouncer` class (`dbos:src/debouncer.ts:144`), columns
`debounce_deadline_epoch_ms`, `is_debounced` (`migrations.ts:697-698`).

## 7. Events and integrations

- **Temporal:** signals, updates and queries are the inbound channel (`workflow.ts:1426-1600`); `signalWithStart` and `executeUpdateWithStart` on the client (`tsdk:packages/client/src/workflow-client.ts:714`, `757`). No outgoing webhooks in the SDK.
- **Inngest:** events are the whole model: `inngest.send` (`Inngest.ts:971`), triggers with expressions, `waitForEvent`, `cancelOn`, batching. An event idempotency header seeds the event id (`igo:pkg/event/id.go:14-24`).
- **Trigger.dev:** wait tokens complete over an HTTP callback; there is a `webhook-engine` package (`trg:internal-packages/webhook-engine`, not read, **UNVERIFIED**).
- **DBOS:** `DBOS.send` / `DBOS.recv` (messages to a workflow by topic) and `setEvent` / `getEvent` (`dbos.ts:1432-1574`), stored in `notifications` / `workflow_events` with a `pg_notify` trigger for wake-ups (`migrations.ts:52-62`). Kafka receivers are separate packages (`dbos:packages/kafkajs-receive`).

## 8. Messaging
n/a for all four: none sends email, SMS or push. They are where you would *call* a provider from,
which is the side-effect problem in §6 and §21.

## 9. Files
n/a for all four. (Inngest and Trigger.dev offload large payloads; not read.)

## 10. Realtime
- **Temporal:** queries read workflow state; no push.
- **Inngest:** a realtime package exists (`ijs:packages/realtime`, not read, **UNVERIFIED**).
- **Trigger.dev:** run metadata and streams to the frontend (`trg:packages/trigger-sdk/src/v3/streams.ts`, not read, **UNVERIFIED**).
- **DBOS:** `DBOS.writeStream` writes ordered rows to `streams` keyed `(workflow, key, offset)` (`dbos.ts:1610`, `migrations.ts` streaming block); readers poll or wake on notify.

## 11. Functions and compute

- **Temporal:** long-lived worker processes. Workflow code is bundled and run in a `vm` context with an isolate execution timeout per activation (`vm.ts:49-50`). Activities run as normal Node code.
- **Inngest:** your existing HTTP handler (any serverless platform). The SDK can run several steps in one request and checkpoint them (`checkpointing`, `InngestFunction.ts:768`); otherwise each step can be a separate request.
- **Trigger.dev:** one container per run, chosen by `machine` preset; long runs are suspended by the checkpoint service while waiting (`checkpointClient.ts:23-34`). The CRIU side is not in the repo (**UNVERIFIED**).
- **DBOS:** inside your own process; no extra compute.

## 12. Configuration, secrets and environments

- **Temporal:** `envconfig` package for connection profiles (`tsdk:packages/envconfig`, not read).
- **Inngest:** signing key and event key; environments and branch envs are server-side (`Inngest.ts:971-980` names the environment option).
- **Trigger.dev:** env vars managed by the platform (`trg:packages/trigger-sdk/src/v3/envvars.ts`, not read).
- **DBOS:** `DBOSConfig` with a JSON schema (`dbos:dbos-config.schema.json`); `applicationVersion` or `DBOS__APPVERSION` overrides the computed version (`dbos.ts:545-553`).

## 13. Reliability

| | Leases and fencing | Timeouts | Shutdown and recovery |
|---|---|---|---|
| Temporal | server task timeouts (**UNVERIFIED**); heartbeats keep an activity's lease | four activity timeouts, workflow run timeout | a task that fails with nondeterminism is retried until fixed, unless `workflowFailureErrorTypes` includes `NondeterminismError` (`worker-options.ts:562-590`) |
| Inngest | constraint leases with expiry, released early once a step's output is saved (`executor.go:4434`) | `timeouts.start`, `timeouts.finish` | the queue re-delivers a leased item after expiry (`redis_state/lua/queue/extendLease.lua`, not read in detail) |
| Trigger.dev | Redlock per run (`locking.ts:66`); stale snapshots discarded (`checkpointSystem.ts:89`) | `maxDuration`, `ttl` before start | `heartbeatRun` (`engine/index.ts:2413`) |
| DBOS | `owner_xid` checked `FOR NO KEY UPDATE` inside each write (`system_database.ts:5118-5122`) | step `timeoutMS`, workflow `timeoutMS` / deadline set at dequeue (`:3750-3754`) | on boot, re-enqueue this executor's `PENDING` workflows of this app version (`dbos-executor.ts:1266-1287`) |

## 14. Errors

- **Temporal:** `ApplicationFailure` with `type`, `nonRetryable`, `nextRetryDelay`, `category` (`common/src/failure.ts:193-253`); `DeterminismViolationError` for sandbox misuse (`global-overrides.ts:21-28`).
- **Inngest:** `NonRetriableError`, `RetryAfterError`, `StepError`; the HTTP status and `x-inngest-no-retry` header decide retry on the server (`httpdriver.go:460`).
- **Trigger.dev:** `AbortTaskRunError`, `OutOfMemoryError` (`trg:packages/core/src/v3/errors.ts:53`, `66`); `catchError` hook may decide retry.
- **DBOS:** typed errors including `DBOSWorkflowConflictError`, `DBOSUnexpectedStepError`, `DBOSStepNondeterminismError`, `DBOSMaxStepRetriesError` (`dbos:src/error.ts:25`, `106`, `253`).

## 15. Observability

- **Temporal:** interceptors on every call; sinks for logs and metrics out of the sandbox (`tsdk:packages/workflow/src/sinks.ts:77`); the server UI shows history (**UNVERIFIED**).
- **Inngest:** every step is a span (`executor.go:4404`); middleware hooks; an OTel package (`ijs:packages/otel`).
- **Trigger.dev:** OTel tracing per run, ClickHouse for run lists (`trg:internal-packages/clickhouse`, not read).
- **DBOS:** a span per step with retry config attributes (`dbos-executor.ts:915-928`); the state is SQL you can query; `forkWorkflow(id, startStep)` re-runs a workflow from a step (`dbos.ts:1125-1137`).

## 16. API surface

- **Temporal:** gRPC; typed client (`WorkflowClient.start`, `execute`, `signalWithStart`, `executeUpdateWithStart`; `workflow-client.ts:674-901`).
- **Inngest:** HTTP between server and app, signed; the SDK `serve()` adapters per framework (`ijs:packages/inngest/src/next.ts`, `express.ts`, …).
- **Trigger.dev:** REST API plus SDK (`tasks.trigger`, `batchTrigger`, `runs.*`).
- **DBOS:** the library API, a `DBOSClient` for other processes (`dbos:src/client.ts`), and the SQL function `enqueue_workflow` (§6).

## 17. Operations

- **Temporal:** `TestWorkflowEnvironment.createLocal` downloads and runs a dev server (`tsdk:packages/testing/src/testing-workflow-environment.ts:193`, `ephemeral-server.ts`).
- **Inngest:** the same Go binary runs as a dev server (`igo:pkg/devserver`).
- **Trigger.dev:** self-hosting with Docker (`trg:hosting`, `docker`).
- **DBOS:** a CLI (`dbos:src/cli`); cancel, resume and fork workflows (`dbos.ts:1043-1137`). Backups are your Postgres backups.

## 18. Testing

- **Temporal (best in class).** `Worker.runReplayHistory(options, history)` replays a recorded history against new code and throws `DeterminismViolationError` if they diverge (`tsdk:packages/worker/src/worker.ts:641-656`); `runReplayHistories` for many (`:663-700`). `TestWorkflowEnvironment.createTimeSkipping()` (`testing-workflow-environment.ts:163`) jumps time while the test awaits a result (`testing/src/client.ts:59-64`) or on `env.sleep(duration)` (`testing-workflow-environment.ts:350-356`). `MockActivityEnvironment` runs one activity alone (`testing/src/mocking-activity-environment.ts:34`).
- **Inngest.** `InngestTestEngine` runs a function in-process with mocked steps and returns checkpoints (`ijs:packages/test/src/InngestTestEngine.ts:213-324`).
- **Trigger.dev.** No general task test harness in the SDK (only chat-agent helpers, `trg:packages/trigger-sdk/src/v3/test/index.ts`); the engine's own tests use testcontainers (`trg:internal-packages/testcontainers`).
- **DBOS.** Tests run against real Postgres; `debugTriggerPoint` hooks inject failures at exact points such as after a step commit (`system_database.ts:1776`, `3719`). No time control.

## 19. Everything else

- **Temporal:** named deterministic random streams (`tsdk:packages/workflow/src/random-streams.ts:19-129`); Nexus operations across namespaces (`tsdk:packages/nexus`, not read).
- **Inngest:** `step.ai` wraps model calls as steps (`InngestStepTools.ts:762-811`); `step.fetch`; `defer` lazy ops (`ijs:packages/inngest/src/components/execution/lazyOps.ts`).
- **Trigger.dev:** AI chat and agent tooling (`trg:packages/trigger-sdk/src/v3/ai.ts`, `chat.ts`); `debounce` on trigger.
- **DBOS:** `Debouncer`; streams; Conductor (hosted control plane) via `conductorKey` (`dbos.ts:558-561`).

## 20. Public API catalog

| Package | Export | Signature (as declared) | Purpose |
|---|---|---|---|
| `@temporalio/workflow` | `proxyActivities` | `proxyActivities<A>(options: ActivityProxyOptions<A>): ActivityInterfaceFor<A>` | call activities from a workflow |
| `@temporalio/workflow` | `sleep` | `sleep(ms: Duration, options?: TimerOptions): Promise<void>` | durable timer |
| `@temporalio/workflow` | `condition` | `condition(fn: () => boolean, timeout: Duration): Promise<boolean>` | wait on workflow state |
| `@temporalio/workflow` | `defineSignal` / `defineQuery` / `defineUpdate`, `setHandler` | `setHandler(def, handler, options?)` | inbound messages; update `validator` |
| `@temporalio/workflow` | `patched` / `deprecatePatch` | `patched(patchId: string, options?): boolean` | branch for versioning |
| `@temporalio/workflow` | `continueAsNew` | `continueAsNew<F>(...args: Parameters<F>): Promise<never>` | restart with fresh history |
| `@temporalio/workflow` | `uuid4` | `uuid4(): string` | deterministic id from the seeded PRNG |
| `@temporalio/worker` | `Worker.create` / `Worker.runReplayHistory` | `runReplayHistory(options: ReplayWorkerOptions, history, workflowId?): Promise<void>` | run workers; replay test |
| `@temporalio/client` | `WorkflowClient.start`, `ScheduleClient.create` | `start<T>(workflowTypeOrFunc, options): Promise<WorkflowHandle<T>>` | start runs; create schedules |
| `@temporalio/testing` | `TestWorkflowEnvironment.createTimeSkipping` | `createTimeSkipping(opts?): Promise<TestWorkflowEnvironment>` | time-skipping server |
| `inngest` | `Inngest#createFunction` | `createFunction(options, handler)` | declare a function |
| `inngest` | `step.run` / `sleep` / `sleepUntil` / `waitForEvent` / `invoke` / `sendEvent` | `run(idOrOptions, fn)`; `sleep(idOrOptions, time: number \| string \| Temporal.DurationLike)` | durable steps |
| `inngest` | `NonRetriableError`, `RetryAfterError` | classes | retry control |
| `@inngest/test` | `InngestTestEngine` | `new InngestTestEngine({ function, steps?, ... })`; `execute()`, `executeStep()` | in-process tests |
| `@trigger.dev/sdk` | `task` / `schemaTask` / `schedules.task` | `task({ id, run, retry?, queue?, concurrency?, ... })` | declare a task |
| `@trigger.dev/sdk` | `wait.for` / `until` / `createToken` / `forToken` / `completeToken` | `forToken<T>(token: string \| { id: string }): ManualWaitpointPromise<T>` | waits and human-in-the-loop |
| `@trigger.dev/sdk` | `idempotencyKeys.create` / `reset` | `createIdempotencyKey(key: string \| string[], options?: { scope?: IdempotencyKeyScope }): Promise<IdempotencyKey>` | scoped idempotency keys |
| `@trigger.dev/sdk` | `queue`, `concurrencyLimit` | `queue(options: QueueOptions): Queue` | flow control |
| `@dbos-inc/dbos-sdk` | `DBOS.registerWorkflow` / `registerStep` / `runStep` | `registerStep(func, config: StepConfig & FunctionName = {})` | durable functions |
| `@dbos-inc/dbos-sdk` | `DBOS.startWorkflow` | `startWorkflow(target, params?: StartWorkflowParams): (...args) => Promise<WorkflowHandle<Return>>` | start by id or on a queue |
| `@dbos-inc/dbos-sdk` | `DBOS.sleep` / `now` / `randomUUID` | `now(): Promise<number>` | checkpointed time and ids |
| `@dbos-inc/dbos-sdk` | `DBOS.send` / `recv` / `setEvent` / `getEvent` | `recv<T>(topic?, options?): Promise<T \| null>` | messages and events |
| `@dbos-inc/dbos-sdk` | `DBOS.patch` / `deprecatePatch` | `patch(patchName: string): Promise<boolean>` | versioning |
| `@dbos-inc/dbos-sdk` | `DBOS.registerQueue`, `DBOS.createSchedule` | `registerQueue(name, options?): Promise<WorkflowQueue>` | queues and cron |
| `@dbos-inc/drizzle-datasource` | `DrizzleDataSource` | `invokeTransactionFunction(config, target, func, ...args)` | exactly-once DB transactions |
| SQL (`dbos` schema) | `enqueue_workflow` | `enqueue_workflow(workflow_name TEXT, queue_name TEXT, positional_args JSON[], …) RETURNS TEXT` | enqueue from any SQL session |

## 21. Gaps for syncmesh

### How syncmesh already maps onto these engines

syncmesh's `.handler` **is** a durable, replayed, deterministic function, with exactly one
durable step: its write set, committed in one SQL transaction (EC §11.5). The device run is the
"first execution", the authority's replay is the "replay", and the event is the "history" (EC §4,
§13.4). `id()` and `now` come from the event (EC §9.5), which is what Temporal's
sandbox does for `Date` (`vm-shared.ts:399`: activation timestamp) and what DBOS's `DBOS.now()`
does with an extra row (`dbos.ts:1223-1229`).

What syncmesh lacks is everything **after** the verdict: work that talks to the outside world,
spans many steps, waits for time or for another write, and must run once even though writes
arrive offline, late and in bursts. That is the subject of the gaps below.

### Gap table

| # | Capability | What they do (section) | Nearest EC | Verdict |
|---|---|---|---|---|
| G1 | Side effects with a transactional outbox | DBOS completion row inside the user transaction; `enqueue_workflow` in SQL (§6 DBOS) | §28 #8, §11.5, §13.9 | **steal**, with a named target, not a closure |
| G2 | Effects must follow the verdict, not the write | none of them has a judge | §4, §9.5, §13.4 | **adapt for the mesh** |
| G3 | Durable multi-step server work | Inngest `step.run` memo by name; DBOS `operation_outputs` by counter (§6) | §9.2 `.server` | **adapt**, after G1 |
| G4 | Determinism enforcement | Temporal sandbox + command/history check; DBOS name check (§6, §13) | §4, §28 #3 | **adapt**: detect, don't sandbox |
| G5 | Procedure versioning | DBOS source hash; Temporal `patched()` + pinned deployments; Trigger `lockedToVersion` (§6) | §30.3 #9, §28 #7 | **steal** the hash; **adapt** patches |
| G6 | Cron without a leader | DBOS deterministic tick id as PK; Inngest cron job id (§6) | §20, §30.3 #10 | **steal**; the lease becomes an optimisation |
| G7 | Flow control on effects | Inngest constraint API; DBOS Postgres dequeue (§6) | none | **steal** the DBOS SQL; **adapt** for reconnect bursts |
| G8 | Waits on later writes and deadlines | Inngest `waitForEvent` pauses; Temporal signals/`condition`; Trigger wait tokens (§6) | none | **adapt**: deadlines can't trust author time |
| G9 | Cancel pending effects by a later write | Inngest `cancelOn`, `singleton`, `debounce` (§6) | none | **steal** as an effect key |
| G10 | Retries, dead letters, failure handlers | all four (§6, §14) | §13.8, §21 | **steal** status rows; failure reaches the author as synced data |
| G11 | Fencing for the fleet | DBOS `owner_xid` check in the write tx; Trigger stale-snapshot discard (§13) | §13.7 | **steal** |
| G12 | Idempotency key retention | Inngest 24 h; Trigger 30 days, cleared on failure (§6) | §9.7, §23.5 | **steal** a TTL; scope by event |
| G13 | Replay tests and time control | Temporal `runReplayHistory`, time-skipping env (§18) | §22 | **steal** |
| G14 | Long histories | Temporal `continueAsNew` | §13.2 compaction | **skip**: compaction already covers it |
| G15 | Checkpoint-and-restore compute | Trigger.dev CRIU (§11) | — | **skip** |

### G1. Side effects through a transactional outbox (EC §28 #8)

**What they do.** DBOS gets exactly-once for a database transaction by writing a completion row
`(workflow_id, function_num, output)` **inside the user's transaction**, `ON CONFLICT DO NOTHING
RETURNING`; zero rows returned means someone else committed this step, so roll back and return
their result (`dbos:packages/drizzle-datasource/index.ts:138-156`, `182-262`). For anything
outside the database it gives only at-least-once with the step's position as a natural
idempotency key. It also exposes enqueue as a SQL function (`migrations.ts:798-830`), which
makes "enqueue in the same transaction as my write" possible.

**Verdict: steal.** The authority already commits event, verdict, state and operation row in one
transaction (EC §11.5, §13.9). Add one more insert to that transaction: an effect row.

```sql
-- in the authority's verdict transaction, beside the event and the state
INSERT INTO syncmesh_effects (event, n, target, input, key, status, not_before)
VALUES ($eventId, $n, 'billing.sendReceipt', $input, $key, 'pending', $notBefore)
ON CONFLICT (event, n) DO NOTHING;
```

- **The effect is named, not a closure.** EC §28 #8 writes `after(() => …)`. A closure can't
  survive a crash or a deploy; all four products name the durable unit (an activity type, a step
  id, a task id, a registered step). The smallest syncmesh shape reuses what exists: **an effect
  is a call to a `.server`-only leaf**, run by the authority after commit, with the effect row's
  key as its idempotency key (EC §9.7 already defines one per server call).

  ```ts
  // proposal: `after` on the .handler and .server contexts (EC §9.5)
  export const pay = payInvoice
    .handler(async ({ input, db, id, now, after }) => {
      await db.update(invoice).set({ status: "paid", paidAt: now }).where(eq(invoice.id, input.invoiceId));
      after(sendReceipt, { invoiceId: input.invoiceId });      // a .server leaf; runs once, after the verdict commits
    });
  ```

- **Key.** `(event id, n)`, where `n` counts `after` calls in one handler run, exactly as DBOS
  counts `function_id` (`dbos-executor.ts:908`). Pass the same key to the provider (a Stripe
  idempotency key), because the effect itself is at-least-once.
- **Exactly-once where it can be.** If the effect only writes the authority's own Postgres, run
  it as an authority write in its own transaction with the DBOS completion-row pattern. Anything
  outside is at-least-once plus the key. EC should say this in one line instead of "keyed for
  idempotency".
- **What EC loses by not having it.** Today an email sent from `.server` can run, then the
  transaction rolls back (§28 #8). With the effect row, a rolled-back verdict has no effect row.

### G2. Effects follow the verdict, not the write (adapt for the mesh)

None of the four has a device run and a judge. In syncmesh `.handler` runs **twice**: on the
device (offline, maybe never judged) and on the authority. Rules for `after`:

1. **Only the authority's run counts.** On the device `after` is recorded for the UI ("receipt
   pending") and never executed. The build plugin can strip the target from device bundles the
   same way it strips `.server` (EC §9.6).
2. **`accepted`**: the authority's replay registered the effects; they are inserted with the
   verdict. **`corrected`**: the authority's run decides which effects exist, not the device's
   (the device may have taken another branch). **`refused`**: no effects, because no row was
   written. This is better than any of the four products: a refused write can't send an email.
3. **Effects are not re-run on a re-judgement.** Rung 3 (dedup) answers a resent event with its
   stored outcome (EC §12), so no second insert. **Except** after a restore that starts a new
   epoch (EC §13.7): events are re-judged and effects may re-run; only the provider key saves
   you. Say so in §13.7.
4. **Lateness.** A phone offline for a week uploads 500 writes at once. Each effect row should
   carry `basisAt` (a signed time, EC §13.6) and `judgedAt`, and accept
   `{ staleAfter: Temporal.Duration }` measured from `basisAt` by default, so "send a reminder"
   about a six-day-old write can be skipped with a recorded reason. This is Trigger's `ttl` and
   Inngest's `timeouts.start`, but measured from when the write was made, which those products
   never need to distinguish.
5. **The effect's status is data.** Put effect status in a reserved, synced, per-partition table
   (like EC's operation rows), so the author's device learns "receipt sent" or "receipt failed"
   offline-first. Inngest, Trigger and DBOS keep status in server-only tables.

### G3. Durable multi-step server work (adapt, after G1)

**What they do.** Inngest memoizes steps by a **user-chosen name** (`engine.ts:3354-3436`);
DBOS by a **counter** with a name check (`dbos-executor.ts:940-952`); Temporal by **command
sequence** checked against history (`workflow_machines.rs:969`).

**Verdict: adapt.** The effect target (a `.server` leaf) may need several external calls: charge,
then email, then write the receipt number back. Give the effect run a `step(name, fn)` that
stores `(effect, name) → output` in a `syncmesh_effect_steps` table and returns the stored value
on retry. Use **names**, as Inngest does, not counters: a counter breaks when a deploy inserts a
step in the middle; a name breaks only when renamed, and Inngest reports that as `StepNotFound`
(`types.ts:270-277`).

Do not add steps to `.handler`. A handler must stay one transaction and do no I/O; its
"replay" is a different thing (judging), and memoizing inside it would let the device's run leak
into the authority's verdict.

Steps do not need a sandbox, because effects are never judged against a device run; the
determinism rules of G4 don't apply to them.

### G4. Determinism (EC §28 #3)

**What they do.**
- Temporal runs workflow code in a `vm` context and replaces `Date` with the activation time
  (`global-overrides.ts:30-39`), `Math.random` with a seeded Alea PRNG (`:108`,
  `internals.ts:547-548`), `setTimeout` with durable timers (`:51-88`), and makes `WeakRef` and
  `FinalizationRegistry` throw (`:21-28`). The bundler refuses Node built-ins except `assert`,
  `url`, `util` (`bundler.ts:21-31`). Core compares each command with the history and fails the
  task with `NonDeterministicError` on a mismatch (`workflow_machines.rs:969`,
  `machines/mod.rs:133-145`, `managed_run.rs:1103-1106`).
- DBOS has no sandbox; it catches a different step name at the same position
  (`DBOSUnexpectedStepError`) and a step result written by another execution
  (`DBOSStepNondeterminismError`, `system_database.ts:5085-5098`).
- Inngest has no runtime check, only lint rules (`ijs:packages/eslint-plugin/src/rules/`:
  `no-nested-steps`, `no-variable-mutation-in-step`, `await-inngest-send`).

**Verdict: adapt: detect, don't sandbox.** A `vm` sandbox is not available on Hermes (React
Native), and swapping globals in a shared realm is unsafe while other code runs between a
handler's `await`s. What syncmesh can do that Temporal can't, cheaply, at the authority:

1. **Tell "state moved" from "handler is nondeterministic."** EC §9.5 reports both as
   `corrected`. The authority has `deps` (the rows the handler read, EC §13.4). If every `deps`
   row has the same value at the authority as at the device and the effects still differ, the
   handler is nondeterministic. Report it as telemetry and a devtools warning, not as an ordinary
   correction. Temporal's equivalent is a hard failure; syncmesh can keep the correction (the
   authority's result is still safe) and add the signal.
2. **Run twice in development.** Replay the handler twice in one transaction (savepoint, roll
   back the first); if the two authority runs differ, the handler is nondeterministic regardless
   of state.
3. **Close the example EC itself names.** For unordered query iteration (§28 #3), have the
   handler's `db` append the primary key as the final `ORDER BY` term on reads inside `.handler`,
   so iteration order is total.
4. **Seeded randomness.** If a handler needs randomness, give it `ctx.random()` seeded from the
   event id, as Temporal seeds Alea from the run (`internals.ts:547`). Keep the lint on
   `Math.random` and `crypto.randomUUID`.

### G5. Procedure versioning (EC §30.3 #9, §28 #7)

**What they do.**
- **DBOS:** the app version is the MD5 of every workflow's source text, sorted, plus the DBOS
  version and app name (`dbos-executor.ts:1425-1446`). Dequeue and recovery pick only workflows
  stamped with this process's version (`system_database.ts:3688-3693`,
  `dbos-executor.ts:1266-1287`); cron ticks go to the latest version (`scheduler.ts:324-332`).
  `DBOS.patch(name)` writes a marker at the current step position (`dbos.ts:2177-2205`,
  `system_database.ts:1821-1860`).
- **Temporal:** `patched(id)` returns `true` on a fresh run (and records a marker) or on a replay
  whose history has the marker; `false` on old histories (`internals.ts:1268-1300`).
  `deprecatePatch` once no old histories remain (`workflow.ts:1340`). Worker deployments pin a
  run to a build (`PINNED`) or move it on the next task (`AUTO_UPGRADE`)
  (`common/src/worker-deployments.ts:21-31`).
- **Trigger.dev:** a run is locked to the worker version that dequeued it
  (`dequeueSystem.ts:572`, `613`; `schema.prisma:1128-1132`).

**Verdict: steal the hash, adapt the patch.**
- **The version field.** Put a **per-procedure** hash of the handler's source in the event core
  (EC §29 step 5 already plans "a procedure version"), computed by `@syncmesh/vite`. Per
  procedure, not per app as DBOS does, so an unrelated deploy doesn't orphan a week of offline
  writes.
- **What the authority keeps.** Old handler code by hash, so it judges an event with the code
  that wrote it (every event is effectively `PINNED`; there is no `AUTO_UPGRADE` for a write
  already made).
- **How long.** The lease bounds it. An event whose first covering checkpoint is more than
  `lease` of authority-up time past its basis is refused `LeaseExpired` anyway (EC §13.6). So the
  authority needs an old handler for at most `lease` after the last device that could hold it
  went quiet. EC should state that the deprecation window equals the lease.
- **Patches instead of old bundles.** For teams that don't want to ship old bundles: the build
  manifest lists the patch ids present in each handler version, and `ctx.patched("tax-v2")` in a
  handler returns whether **the event's** version had that patch. This is Temporal's marker, read
  from the event's version instead of a history.
- **Unknown version.** An event whose version the authority doesn't have and can't patch is
  judged by its effects without replay (EC §30.3 #9's second option), or refused with a typed
  `UnknownProcedureVersion`.

### G6. Scheduled jobs without a leader (EC §20, §30.3 #10)

**What they do.** DBOS runs the scheduler in **every** process; the tick's workflow id
`sched-<name>-<ISO time>` is the primary key, so duplicates collapse (`scheduler.ts:289-301`), and
missed ticks are backfilled from `last_fired_at` (`scheduler.ts:176-195`). Inngest's cron tick is
a queue item with a deterministic job id (`cron/manager.go:154-156`). Temporal adds an overlap
policy and a catch-up window (`schedule-types.ts:43-54`, `843-880`).

**Verdict: steal.** EC §20's `setInterval` runs once per instance, so a fleet of N runs the job N
times, and nothing runs while the process is down. §30.3 #10 proposes the advisory-lock lease.
The DBOS lesson: **correctness comes from the key, not the lease.** The lease only saves work.

```ts
// proposal: on createServer (EC §23.5); `sweepStale` is a .server leaf
createServer({
  // ...
  schedules: [{
    name: "sweep-stale", cron: "0 * * * *", procedure: sweepStale,
    input: ({ at }) => ({ before: at.subtract({ hours: 24 }) }),   // `at` is the nominal tick, a Temporal.Instant
    catchUp: "latest",                                             // "none" | "latest" | "all", after the authority was down
    overlap: "skip",
  }],
});
```

- The call's idempotency key is `(schedule name, nominal at)`, so any instance may fire it.
- The input gets the **nominal** tick time, never `Temporal.Now` at firing, which also keeps the
  call replayable.
- Per-partition jobs (one sweep per workspace) fan out as effects keyed
  `(name, at, partition)`.
- Devices never run schedules. The authority's own writes from a tick are authority events and
  sync like any other.

### G7. Flow control on effects (none in EC)

**What they do.** Inngest: per-key concurrency, throttle, rate limit, debounce, batch, priority,
singleton (§6 table). DBOS does the same in Postgres alone: rows claimed `FOR UPDATE SKIP LOCKED`,
or `FOR UPDATE NOWAIT` under `REPEATABLE READ` / `SERIALIZABLE` when a budget is shared across
processes; rate limits by counting starts in the window; partition keys for per-key limits
(`system_database.ts:3569-3772`).

**Verdict: steal the DBOS SQL**, since the authority is Postgres (EC §20) and syncmesh wants no
Redis on the simple path (EC §30.4). Options on `after`:
`{ key?, concurrency?, rateLimit?, debounce?, batch? }`, where `key` defaults to the event's
partition.

**Adapt for the mesh.** The burst shape is different: a reconnecting device delivers a week of
writes in one ingest batch (EC §30.3 #4 group commit). Per-author or per-partition `debounce`
and `batch` matter more here than in a server-born workload: 500 "comment added" effects from one
reconnect should become one digest. Inngest's `debounce: { key, period, timeout }`
(`InngestFunction.ts:563-597`) is the shape to copy.

### G8. Waiting on later writes, and deadlines (none in EC)

**What they do.** Inngest stores a `Pause` (event name, expression, expiry) and resumes the run
when a matching event arrives (`pause.go:173-200`, `executor.go:3684`). Temporal blocks on
`condition()` over state changed by signals (`workflow.ts:1357`). Trigger.dev blocks a run on a
`MANUAL` waitpoint completed by an HTTP call (`wait.ts:547-572`). DBOS uses `recv` on a topic
(`dbos.ts:1501`).

**Verdict: adapt.** In syncmesh the signal is a **write** to the mesh: "wait until this invoice
is approved, or 3 days". An effect step can wait on a row predicate, matched by the authority on
each accepted event that touches that row (Inngest's pause index by event name becomes an index
by `(table, key)`).

**The mesh-specific problem is the deadline.** An approval written offline on day 2 can arrive on
day 5. Which day counts? The author's HLC is author-chosen and can't decide it (EC invariant 8).
`basis.at` proves only that the write is *after* a time, not before. So the honest default is:
**a deadline is judged at the time the authority judges the write** (`judgedAt`). An app that
wants "written before the deadline" needs a time someone trusted saw it: the first relay's
custody receipt (EC `vouches`) is a candidate, but whether a relay receipt time should be
trusted for this is an open design question for EC §13.6.

### G9. Cancelling pending effects with a later write (none in EC)

Inngest's `cancelOn` is a pause with `Cancel: true` (`executor.go:819-834`); `singleton` with
`mode: "skip" | "cancel"` keeps one run per key (`singleton.go:69-72`).

**Verdict: steal as an effect key.** `after(sendReminder, input, { key: ["invoice", id],
onConflict: "replace" | "keep" | "cancel" })`. A later accepted write to the same invoice
(`paid`, `deleted`) can cancel the pending reminder by key. Because effects are inserted in the
verdict transaction (G1), cancel-on-write is a `DELETE … WHERE key = $1 AND status = 'pending'`
in the same transaction as the later verdict: no race.

### G10. Retries, dead letters and telling the author (EC §13.8, §21)

**What they do.** Retry policies everywhere (§6). DBOS has a dead-letter **status** rather than a
separate queue (`MAX_RECOVERY_ATTEMPTS_EXCEEDED`, `workflow.ts:227`). Inngest's `onFailure` is a
separate function on an internal failure event (`InngestFunction.ts:225-252`). Temporal lets one
failure carry `nonRetryable` and `nextRetryDelay` (`failure.ts:193-253`).

**Verdict: steal.**
- Retry class by typed error, as EC §21 already decides (better than Inngest's status-code and
  header heuristics, `httpdriver.go:460`). Add `nextRetryDelay` on a typed error, like Temporal.
- Exhausted effects get status `failed` in the effect table (DBOS-style), shown in
  `$recovery` and devtools, with an admin "retry from step" (DBOS `forkWorkflow`, `dbos.ts:1125`).
- **Adapt:** a failed effect can't roll back the write; it was accepted and may already be on
  other phones. Compensation is a new authority write (`server.$correct`, EC §13.9, or a
  `.server` mutation with `because`). An optional `onFailure` on `after` should be a `.server`
  leaf, so it is just another effect.

### G11. Fencing for the fleet (EC §13.7)

EC holds one checkpoint writer per partition with a Postgres advisory-lock lease. A paused
process can believe it still holds a session lock after Postgres has given it away. DBOS fences
every write: the owner column is re-read `FOR NO KEY UPDATE` **inside the write's transaction**
(`system_database.ts:5118-5122`), and the datasource repeats the check after inserting its
completion row (`datasource.ts:318-326`). Trigger discards a checkpoint for a stale snapshot
(`checkpointSystem.ts:89`).

**Verdict: steal.** Take the advisory lock with `pg_try_advisory_xact_lock` inside each
checkpoint and verdict transaction, or keep a `(partition, writer epoch)` row and check it `FOR
NO KEY UPDATE` in each transaction. Effect workers need no leader at all: every instance claims
pending effects with `SKIP LOCKED`, as DBOS's dispatch loop does.

### G12. Idempotency key retention (EC §9.7, §23.5)

EC §9.7 defines the key `(principal, x-request-id, hash(input))` and records failures. It says
nothing about how long keys live. Inngest keeps run keys 24 h (`consts.go:140`); Trigger defaults
to 30 days and clears a key whose run failed (`idempotencyKeys.server.ts:163-167`, `446-475`);
Trigger also scopes a child key to the parent run so retries of the parent reuse it
(`idempotencyKeys.ts:142-178`).

**Verdict: steal**, with one mesh rule: a `queuedLink` call can sit on a phone for as long as the
phone is offline (shipped `main:packages/orpc/src/queue.ts`), so the key's TTL must be at least
the partition's `lease`, or a drained call after a long outage runs twice. Effect keys `(event,
n)` live as long as the event's verdict row.

### G13. Replay tests and time control (EC §22)

Temporal's `Worker.runReplayHistory` (`worker.ts:641-656`) is the tool EC needs for G5: before a
deploy, replay a corpus of real events against the new handlers and fail CI on any event whose
effects change without a `patched()` guard. Its time-skipping environment (`testing/src/client.ts:59-64`)
is what `@syncmesh/testing`'s `advance(duration)` (EC §22) should also drive for schedules (G6),
`staleAfter` (G2) and waits (G8).

**Verdict: steal.** Add `replayEvents(router, events)` to `@syncmesh/testing`.

### G14 and G15. Skip

- **`continueAsNew`** exists because Temporal's history grows without bound. syncmesh compacts
  below the certified base (EC §13.2 step 5); a handler never sees its history.
- **Checkpoint-and-restore compute** (Trigger.dev) suspends a container. syncmesh's server work is
  short `.server` calls and effects; there is no long-lived process to freeze.

### What EC already does better

- **Determinism by construction.** `id()` and `now` derived from the event cost nothing. DBOS
  writes a row for every `DBOS.now()` and `DBOS.randomUUID()` (`dbos.ts:1223-1240`); Temporal
  needs a VM sandbox.
- **A mismatch has a defined outcome.** A replay that differs is `corrected` and the authority's
  result wins (EC §9.5). Temporal fails the workflow task and retries it until a fix is deployed
  (`worker-options.ts:562-590`); DBOS throws.
- **Verdicts are signed data.** A refusal sits in a hash-chained checkpoint (EC §13.1) and can't
  be lost or reordered. Run status in all four lives only in the server's tables.
- **Work is accepted offline.** None of the four accepts work when its server or database is
  unreachable: Temporal's client, Inngest's `send` and Trigger's `trigger` need the network, and
  DBOS needs Postgres. syncmesh's write is always accepted locally and its queue never blocks
  (EC §2 invariants 1 and 6, §13.8).
- **Retry decided by type.** EC §21 decides retry from a typed error class; Inngest's server
  infers it from the HTTP status and a header (`httpdriver.go:460`).

### Where this lands in EC

| EC place | Change |
|---|---|
| §9.5 contexts | `.handler` and `.server` get `after(target, input, options?)`; `.handler` gets `patched(id)` and `random()` |
| §11.5 / §13.9 | the verdict transaction also inserts effect rows and deletes cancelled ones |
| §13.6 | deadlines are judged at `judgedAt` by default; old handler versions are kept for `lease` |
| §13.7 | fencing inside each transaction; a new epoch re-runs effects (provider keys only) |
| §20 | `schedules` on `createServer`, keyed by nominal time; replaces `setInterval` |
| §21 | `nextRetryDelay` on typed errors; effect status `failed` |
| §22 | `replayEvents`; `advance()` drives schedules, waits and `staleAfter` |
| §28 #3, #8; §30.3 #9, #10 | closed by G4, G1–G2, G5, G6 respectively |
