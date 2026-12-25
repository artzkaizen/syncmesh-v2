# syncmesh — what a complete backend needs that the engine doesn't have yet

**What this is.** `research/engine-complete.md` (EC) specifies the sync engine back to front. This
file covers everything **else** a production backend needs: side effects, jobs, schedules,
webhooks, messaging, server context, middleware, errors over HTTP, versioning, identity extras,
rate limits, files over HTTP, live server queries, config and secrets, health, shutdown, backups,
migrations, observability and testing. For each one it says what nine backend platforms do (from
their source code), what EC has today, and what syncmesh should do about it: **steal**, **adapt
for the mesh**, or **skip**. It is a gap analysis and a set of proposals, not shipped code. Items
marked ★ don't exist yet. Nothing here reopens a decision EC records.

**How it was made.**
1. **Read.** Nine dossiers, each written from the platform's **source code** with `path:line`
   citations, in `research/backends/` (template: `research/backends/_TEMPLATE.md`). Each dossier's
   header lists its clones and commit SHAs. Anything a dossier couldn't trace to code is marked
   **UNVERIFIED** there and here.
2. **Check against EC.** Every dossier's §21 reads EC and lists, per capability, the nearest EC
   section and a verdict.
3. **Merge.** This file merges the nine §21s. Where dossiers disagree, the disagreement is stated
   and the evidence decides (§20 lists the ones left for you).

**Sources** (cited as `(tag §n, path:line)`, the path inside that dossier's clone):

| Tag | Dossier | Platform, version read |
|---|---|---|
| SB | `backends/supabase.md` | Supabase: GoTrue, Realtime, Storage, supabase-js, CLI, edge-runtime, postgres image (13 clones) |
| AW | `backends/appwrite.md` | Appwrite 2.3.0 with its utopia-php packages, utopia-php/database 7.4.0, sdk-generator |
| EN | `backends/encore.md` | Encore.ts (`encoredev/encore` `95da458`) and `encoredev/infra` |
| NJ | `backends/nestjs.md` | NestJS 12.1.2 plus schedule, BullMQ 6.3.11, throttler, cqrs, terminus, config, cache, swagger, event-emitter, passport, jwt |
| EF | `backends/effect.md` | Effect v4 (4.0.1, `Effect-TS/effect` `5630677`; `effect-smol` is archived) |
| PB | `backends/pocketbase.md` | PocketBase v0.40.4, js-sdk 0.28.1 |
| AD | `backends/adonisjs.md` | AdonisJS v7 (core 7.6.0), 37 packages incl. `@adonisjs/queue` 0.6.2 |
| DX | `backends/durable-execution.md` | Temporal TS SDK, Inngest (JS + Go server), Trigger.dev v4, DBOS Transact TS 5.2.11 |
| CX | `backends/convex-platform.md` | Convex backend platform: scheduler, crons, components (workpool, workflow, rate-limiter, migrations, resend …). The sync side is `research/engines/convex.md` |

**What `main` ships today** (checked at `638eed6`; this branch, `api-surface-d26`, is 125 commits
behind it): per-socket rate limits in the relay (`relay/src/limits.ts`: `RateLimit`, `RelayLimits`),
`onTelemetry`, an idempotency store for server calls (`orpc/src/idempotency.ts`), OpenAPI from the
contract (`orpc/src/contract.ts:159`), the device outbox (`transport/src/outbox.ts`) and the CDC
manual outbox (`cdc/src/manual.ts`). **None** of the following exists on `main`: a scheduler,
webhooks, email, OpenTelemetry, request middleware, server context, shutdown hooks, health
endpoints.

---

## Part I — The rule that changes everything

### 1. Effects follow the verdict, not the write

Every one of the nine platforms makes the same assumption: **the request is the write.** The
handler runs once, online; when it returns, its email is sent, its job is queued, its webhook is
fired. "After commit" is the right moment for a side effect, and that is where they put it:

| Platform | Its "after" | Where it breaks even before the mesh |
|---|---|---|
| Supabase | pg_net `http_post` after commit; pgmq `send` in the transaction | pg_net is an unlogged table: a crash loses requests, no retries, 6 h response log (SB §6, §7). Storage enqueues its upload webhook **before** the upload's transaction commits (SB §7) |
| Appwrite | events queued in the request's shutdown hook | no outbox; a fan-out retry re-runs deliveries that already succeeded (AW §6, §7) |
| Encore.ts | `topic.publish()` at call time | not part of the SQL transaction; only the Go SDK has an outbox (EN §6.4) |
| NestJS + BullMQ | `queue.add()` in the controller | outside any DB transaction; `jobId` dedupe forgets after `removeOnComplete` (NJ §6.3, `addStandardJob-9.lua:88-93`) |
| PocketBase | `OnRecordAfterCreateSuccess` | in memory: a crash between commit and callback loses it (PB §2, §3) |
| AdonisJS | `trx.after('commit')`, `mail.sendLater` | in memory, errors swallowed, and from reading the code it fires on a savepoint release before the outer commit (AD §3, `lucid:src/transaction_client/index.ts:307-329`; not run) |
| Convex | `ctx.scheduler.runAfter` inserts a row **in the mutation's transaction** | correct: rollback drops the row, commit wakes the scheduler (CX §6.1, `be:crates/model/src/scheduled_jobs/mod.rs:238-328`) |
| DBOS | completion row `(workflow, step)` inside the user's transaction | correct, and exactly-once for database work (DX §6, `drizzle-datasource/index.ts:138-262`) |
| Effect | `PersistedQueue` joining the ambient SQL transaction | likely correct; traced, not run (EF §6, §21.5 **UNVERIFIED**) |

In syncmesh a write lands on a device first, as a signed event, and is judged later, sometimes
weeks later, by the authority: `accepted`, `corrected` (the authority's replay wins) or `refused`
(EC §4, §9.5). It is final only when a signed checkpoint covers it (EC §13.1, invariant 11). So:

1. **Nothing with an outside effect may run in `.handler`.** It runs on the author's device,
   offline, and again in the authority's replay (EC §4). Other peers never run it; they fold the
   signed changes. An email in `.handler` would go out twice, and the device's copy goes out before
   any verdict, so it is sent even for writes that are later refused. `.server` runs on the
   authority only. This is PocketBase's model hook (PB §21.1).
2. **A `.server` step runs before the replay** (EC §9.2). An effect executed there can fire for a
   write the replay then refuses, or fire twice when the replay is retried (EC §13.4, §13.8)
   (NJ §21.1).
3. **The verdict can be computed more than once for one event**: `deps` ordering, transient
   retries, failover (EC §13.4, §13.7, §13.8).
4. **A verdict is final only inside a durable checkpoint.** A restored authority re-adopts signed
   checkpoints from the mesh (EC §13.7); a verdict that was committed but never checkpointed can be
   lost, and an email sent for it can't be unsent.

**Therefore: an effect is recorded during judging, committed in the same transaction as the
verdict, and released only when the verdict is final.** That is EC §28 item 8 ("`after(() => …)`
through a transactional outbox, keyed for idempotency"), made precise in §2. Every dossier reached
it independently. Convex and DBOS show it working.

What this buys that no platform has: **a refused write can't send an email.** Supabase can't offer
that, because its writes are never pending (SB §21.2).

---

## Part II — The gaps

### 2. Side effects: `after()` and the transactional outbox ★

**EC today:** §28 item 8, one sentence. §20 has no effect mechanism.

**What they do.**
- Convex writes the scheduled-job row with the mutation's own transaction (`self.tx`); a scheduled
  mutation is exactly-once because its completion commits with its writes; a scheduled action is
  at-most-once in core, at-least-once through the workpool or action retrier. The Resend component
  passes the outbox row id as the provider's `Idempotency-Key` (CX §6.1-6.3, §8,
  `resend:src/component/lib.ts:574-580`).
- DBOS inserts `(workflow_id, function_num, output)` inside the user's transaction with
  `ON CONFLICT DO NOTHING RETURNING`; zero rows means another execution committed this step (DX §6,
  `drizzle-datasource/index.ts:138-156`). Its enqueue is also a SQL function, so "enqueue in my
  transaction" works (`migrations.ts:798-830`).
- pgmq is a table with a visibility timeout and a read count; pg-boss adds a retry limit and a
  dead-letter table (SB §6).

**The shape** (★, extends EC §9.5 contexts):

```ts
// procedures/invoices.ts — EC §9.3's `create`, plus `after`
import { createInvoice, sendInvoiceEmail } from "../contract/invoices.js";

export const sendEmail = sendInvoiceEmail                       // an effect target: a .server-only, internal procedure (§6)
  .server(async ({ input, db, effect, context: { mailer } }) => {   // ★ `effect`: the outbox row's key and attempt
    const [row] = await db.select().from(invoice).where(eq(invoice.id, input.invoiceId));   // reads the authority's row
    await mailer.send({ template: "invoice", to: row.customerEmail, idempotencyKey: effect.key });
  });

export const create = createInvoice
  .server(async ({ input, db, errors, after }) => {
    if (input.amountCents > await creditLimit(db, input.customerId)) throw errors.CREDIT_LIMIT();
    after(sendEmail, { invoiceId: input.invoiceId });             // ★ recorded, not run
  })
  .handler(async ({ input, db, id, now, principal }) => { /* EC §9.3 */ });
```

**Rules.**

| # | Rule | Why (source) |
|---|---|---|
| 1 | `after(target, input, options?)` inserts an outbox row **in the authority's judging transaction** (EC §11.5, §13.9). | Convex `self.tx`; DBOS completion row. Refused ⇒ the transaction rolls back ⇒ no row |
| 2 | **The target is a named procedure, not a closure.** EC §28 #8 writes `after(() => …)`; a closure can't survive a crash or a deploy. | All four durable-execution products name the durable unit (DX §21 G1) |
| 3 | **The key is `(event id, n)`**, `event id = (author, partition, seq)`, `n` = the `after` call's index in that run. Rung 3 dedup (EC §12) means a resent event never inserts twice. The key is passed to the provider. | DBOS counts `function_id` the same way (`dbos-executor.ts:908`); Resend; BullMQ forgets ids, so the row, not the queue, is the ledger (NJ §21.2 #11) |
| 4 | **Released when the covering checkpoint is fsynced** (EC §13.7 "durability"), not merely when the verdict commits. | A restored authority can lose an uncheckpointed verdict (Part I fact 4). SB §21.2 rule 4 notes the committed verdict suffices on a single authority with no stand-in; the checkpoint rule is the one that also holds with a stand-in |
| 5 | **`corrected` sends the authority's version.** The target reads state at dispatch, so it sees the replay's rows, not the device's. | EN §21.2 #2, AW §21.2, CX §21.1 |
| 6 | **At-least-once, bounded retry, terminal `failed` state.** `{ attempts, backoff }`, a non-retryable error type, `failed` rows visible and re-drivable (§3). Not Convex core's unbounded system-error retry. | CX §6.5 workpool; pgmq + pg-boss (SB §6); DBOS dead-letter status (DX §21 G10) |
| 7 | **Exactly-once where it can be:** if the target only writes the authority's own Postgres, it commits a completion row in its own transaction (DBOS pattern). Anything outside is at-least-once plus the key. EC should say this in one line instead of "keyed for idempotency". | DX §21 G1 |
| 8 | **Workers claim with `FOR UPDATE SKIP LOCKED`**; no leader needed for dispatch. `NOTIFY` wakes them (EC §30.3 #5); polling the `next_at` index is the fallback. | DBOS dispatch loop; Adonis queue `knex_adapter.ts:155-190`; Encore's Go relay uses plain `FOR UPDATE` and relays block each other (EN §6.4) |
| 9 | **The target's writes are authority events**, with `because` (EC §9.9), so devices see them in the next checkpoint. Never raw SQL (EC §13.9 refuses it). | "Mutation schedules action, action calls mutation" becomes "verdict enqueues effect, effect writes authority event" (CX §21.1 #7) |
| 10 | **Effect status is a synced row** in a reserved per-partition table, like the operation rows, so the author's device sees "receipt sent" or "receipt failed" offline-first. | DX §21 G2 #5. Inngest, Trigger.dev and DBOS keep status in server-only tables |

**What changes because the write was made offline, days earlier** (CX §21.1, DX §21 G2):

| Issue | Rule |
|---|---|
| clock for `delay` | `now` in a handler is the event's stamp, possibly days old (EC §4). `after(…, { delay })` counts from the **verdict** (the covering checkpoint's `at`); `{ at }` takes a `Temporal.Instant`. Never derive a delay from `now` |
| stale effects | `after(…, { staleAfter: Temporal.Duration })`, measured from the event's signed `basis` checkpoint `at`: skip with a recorded reason. "Your code is 123456" from a 3-day-old write is useless |
| identity | the row carries the event's `principal` (from the grant judged at `basis`, EC §13.6) as data. The effect runs as the authority **on behalf of** that principal. Convex runs scheduled jobs with no identity at all (`scheduled_jobs/mod.rs:1074`) |
| reconnect bursts | a phone back after a week uploads hundreds of events; group commit (EC §30.3 #4) puts all their rows in one transaction. Per-key `debounce` and `batch` (§3) turn 500 "comment added" effects into one digest |
| authority outage | no verdicts, so no effects, for the whole outage (EC §13.7). Effects are delayed by authority downtime, never by device downtime. State it |
| restore from backup | a new epoch re-judges events (EC §13.7) and may re-run effects; only the provider-side key prevents duplicates. Effects of adopted checkpoints whose rows were in the lost database are **lost unless re-derived** (CX §21.1, open) |
| stand-in checkpointer | a stand-in (EC §13.7) that judges `.server` steps needs the same outbox and dispatcher, or must not judge procedures that call `after` (CX §21.1, open) |
| erasure | erasing an account (EC §28 #10) must also erase its pending effect payloads and blob references (SB §21.1 #19) |

**Where `after` is allowed** is the one point the dossiers split on. §20 D-B lays it out.

**Refusals need an effect too.** The author is usually offline when refused. EC delivers the
refusal in-app via `onOverruled` (EC §11). An effect written in the transaction that records the
refusal lets the app email or push them (PB §21.1 after-error hook; CX §21.1 `onRefused`). §20 D-C.

### 3. Background work: retries, dead letters, pools, flow control, waits ★

**EC today:** nothing. §13.8 describes the device's queue; the server has none.

The outbox in §2 **is** the queue. A second job API isn't needed: a job is a `.server`-only
procedure enqueued with `after` (NJ §21.2 #9; AD §21.2 #3: "don't add a general job queue").

| Capability | Who does it (source) | Shape ★ |
|---|---|---|
| retry policy as one value | Effect `Schedule` composes exponential, jitter, cap (EF §6); Temporal `nextRetryDelay` on one failure (DX §6, `failure.ts:193-253`) | one `RetryPolicy` `{ first: Temporal.Duration, factor, cap, jitter: "equal" \| "full", times? }`, used by `after`, `queuedLink`, the device queue (EC §13.8) and transports, replacing one-off backoffs such as `transport/src/admission.ts` `createBackoff` (EF §21.2 G4) |
| retryable by type | Effect `SqlError` reasons carry `isRetryable` (EF §6); BullMQ `UnrecoverableError` (NJ §6.3); Convex workpool `NonRetryableError` (CX §6.5) | a `retryable` flag on the `TaggedError` class, decided once at the driver boundary (SQLSTATE `40001`/`40P01` ⇒ retryable). Satisfies EC §13.8 "never from message text" |
| dead letters | DBOS a status, not a queue (`MAX_RECOVERY_ATTEMPTS_EXCEEDED`, DX §21 G10); BullMQ only a `failed` set (NJ §6.3); Appwrite `queue-retry` default limit 0 retries nothing, crashed jobs reaped after ~25 h (AW §6) | status `failed` on the outbox row, carrying the originating event id. Server-side `$inspect.effects({ status: "failed" })` and a retry verb; a `$recovery` issue (EC §22). Retry **per target**, never a fan-out as a unit (AW §21.2) |
| pools | Convex workpool: per-pool parallelism, retry policy, `onComplete` inside the completion transaction (CX §6.5) | `createServer({ pools: { email: { parallelism: 4, retry } } })`, `after(…, { pool: "email" })` |
| flow control | Inngest: per-key concurrency, throttle, rate limit, debounce, batch, priority, singleton; DBOS does the same in Postgres alone (`FOR UPDATE SKIP LOCKED`, or `NOWAIT` under `REPEATABLE READ` for a shared budget; DX §6, `system_database.ts:3569-3772`) | `after(…, { key?, concurrency?, rateLimit?, debounce?, batch? })`, `key` defaulting to the partition. Steal the **DBOS SQL**: the authority is Postgres and the simple path wants no Redis (EC §30.4). Inngest's `debounce: { key, period, timeout }` is the shape (`InngestFunction.ts:563-597`) |
| cancel by a later write | Inngest `cancelOn`, `singleton` (DX §6, `executor.go:819-834`) | `after(sendReminder, input, { key: ["invoice", id], onConflict: "replace" \| "keep" \| "cancel" })`. A later accepted write to the same invoice deletes the pending row **in its own verdict transaction**: no race (DX §21 G9) |
| multi-step effects | Inngest memoizes `step.run` by **name** (`engine.ts:3354-3436`); DBOS by counter; Temporal by command sequence (DX §6) | inside an effect target only: `step(name, fn)` storing `(effect, name) → output`. **Names, not counters**: a counter breaks when a deploy inserts a step (DX §21 G3; EF §21.1 item 3 agrees). Never inside `.handler`, which must stay one transaction with no I/O |
| waits on a later write | Inngest `waitForEvent` pause; Temporal `condition`; Trigger.dev wait tokens (DX §6) | **adapt, later.** The signal is a write: an effect step waits on a row predicate, matched by the authority on each accepted event touching `(table, key)`. **Deadlines can't trust the author:** an approval written offline on day 2 may arrive on day 5. Default: a deadline is judged at the time the authority judges the write. Whether a relay's custody receipt time should count is an open question for EC §13.6 (DX §21 G8) |
| workflows and sagas | `@effect/workflow`, Convex workflow, Temporal (EF §6, CX §6.6, DX §6) | **skip a workflow engine.** The durable state is already the replicated rows; "wait for approval" is a row plus a procedure; a timeout is a schedule (§4); compensation is an authority correction with `because` (EF §21.2 G14). Revisit only for multi-day external call chains, built from `after` + `step` + schedules |
| checkpoint-and-restore compute | Trigger.dev CRIU (DX §11) | **skip**: syncmesh server work is short |
| `continueAsNew` | Temporal, for unbounded history | **skip**: EC compacts below the base (EC §13.2) |

### 4. Schedules ★

**EC today:** §20 `setInterval(() => server.api.issues.sweepStale(…))`; §30.3 #10 "scheduled
jobs reuse the advisory-lock lease". `setInterval` runs on every fleet instance, retries nothing,
catches up nothing, and isn't drained at shutdown (AD §21.2 #3).

| Platform | How cron runs | Lesson |
|---|---|---|
| DBOS | **every** process fires each tick; the run id `sched-<name>-<ISO time>` is the primary key, so duplicates collapse; missed ticks backfilled from `last_fired_at` (DX §6, `scheduler.ts:176-195`, `:289-301`) | **correctness comes from the key, not the lease**; the lease only saves work |
| BullMQ | job schedulers dedupe ticks by `repeat:<id>:<millis>` (NJ §6, `addJobScheduler-11.lua:122`) | same |
| Effect `ClusterCron` | one persisted message per run time, `skipIfOlderThan` (default 1 day) (EF §6) | a skip window |
| Temporal | overlap policy, catch-up window (DX §6, `schedule-types.ts:43-54`) | explicit `overlap` and `catchUp` |
| Convex | crons declared in code, diffed at deploy, start times spread up to 60 s, missed runs skipped and logged, last 5 runs kept (CX §6.4) | declare in code; keep run history |
| pg_cron | run history in `cron.job_run_details`; never stacks overlapping runs; no retries (SB §6) | run history |
| Appwrite | start times spread by `crc32(id) % spread`; **no leader election** (in-memory store) (AW §6) | jitter by id; and what happens without a runner rule |
| NestJS `@Cron`, PocketBase | in-process, every instance fires, no lock (NJ §6.1, PB §6) | the failure mode |
| Encore | validated at build time; executed by the platform; **not run locally or self-hosted** (EN §6.3) | the failure mode |

**Shape** (★, on `createServer`, EC §23.5):

```ts
import { Temporal } from "@syncmesh/temporal";
import { sweepStale } from "./procedures/issues.js";   // an internal, .server-only procedure (§6)

export const server = await createServer({
  // … EC §20 options
  schedules: [{
    name: "sweep-stale",
    cron: "0 * * * *",                                   // or every: Temporal.Duration.from({ hours: 1 })
    tz: "Europe/London",
    procedure: sweepStale,
    input: ({ at }) => ({ before: at.subtract({ hours: 24 }) }),   // `at` = the nominal tick, a Temporal.Instant
    catchUp: "latest",                                   // "none" | "latest" | "all" after downtime
    overlap: "skip",
    skipIfOlderThan: Temporal.Duration.from({ days: 1 }),
  }],
});
```

- The call's idempotency key is `(schedule name, nominal at)`. The shipped idempotency store
  (`orpc/src/idempotency.ts`) then dedupes across instances even before a lease exists (NJ §21.2
  #13). The lease from EC §13.7 just stops N instances doing the work N times.
- The input gets the **nominal** tick time, never `Temporal.Now` at firing (DX §21 G6).
- Each run is recorded: status, error, start, end (pg_cron's `job_run_details`), shown in the
  server console (§15).
- Per-partition jobs fan out as effects keyed `(name, at, partition)`.
- Devices never run schedules. A tick's writes are authority events (EC §13.9 CDC door: rules rung
  skipped) and land in the next checkpoint.
- It runs in `dev` too, which Encore's doesn't.

### 5. Events, webhooks and messaging ★

**EC today:** none. `onTelemetry` is logging, not integration.

**Outgoing webhooks.** Every platform does them badly:

| Platform | Signing | Retries and log |
|---|---|---|
| Supabase database webhooks | unsigned; 1 s timeout | none; response log kept 6 h (SB §7) |
| Appwrite | HMAC-SHA1 over URL + body, no timestamp, no delivery id; TLS checks off by default | last failure only; auto-disable after 10 failures (AW §7) |
| Convex (log sinks only) | HMAC without a timestamp, so a captured batch can be replayed (CX §7) | — |
| GoTrue auth hooks | Standard Webhooks (SB §4) | 3 tries |

Shape ★: a webhook is an `after` target (§2). Sign `timestamp + "." + body`. syncmesh already holds
the authority's Ed25519 key and every peer has the verifier, so sign with it (CX §21.2); HMAC-SHA256
per subscriber is the alternative for receivers that can't do Ed25519. The **delivery id is the
outbox key**, so the receiver dedupes. One delivery-log row **per attempt**, manual redelivery by
id, auto-pause after N failures, TLS verification on (AW §21.3). **Never hang a webhook off a
projection table:** devices and relays project too, and the authority projects events above the
base before judging them (SB §21.2).

**An event catalogue.** Appwrite names an event on every write route and expands wildcards;
functions and webhooks subscribe by pattern (AW §7). syncmesh's natural name is
`<procedure>.<outcome>` (`invoices.create.accepted`), plus table-level names derived from accepted
effects. Fan-out is from the **checkpoint**, not the request: a write that arrived over BLE a week
late fires its webhook when accepted (AW §21.2). Payloads carry both times: `writtenAt` (the
author's HLC, untrusted, invariant 8) and `acceptedAt` (the checkpoint's `at`); delivery is
ordered by checkpoint `n`.

**Cross-cutting consumers** (audit, analytics, search indexing) don't need a bus. They read the
checkpoint stream by checkpoint number, like a log offset (NJ §21.3). NestJS's in-memory
`EventBus` swallows errors by default and its sagas are lost on crash (NJ §7,
`cqrs:src/event-bus.ts:255-275`); skip it.

**Incoming webhooks.** Convex's HTTP actions are raw `Request → Response` routes for bodies that
aren't procedure input, with Svix verification (CX §7, §11). Shape ★:
`createServer({ routes: { "POST /webhooks/stripe": handler } })` plus a `verifyWebhook` helper; the
handler writes through the mesh as the authority.

**Email, SMS, push.** Supabase has auth email only; app email is do-it-yourself (SB §8). Appwrite
has providers, targets, topics and per-language templates (AW §8). PocketBase has a mailer port
and a test mailer (PB §8). syncmesh needs no messaging package: **every message is an `after`
effect**, sent once, only for accepted writes, keyed by the event (SB §21.1 #18). Two small pieces
are worth having: a `Mailer` port the outbox consumes, and a test double (§17).

**Push to wake devices** matters more here than anywhere else. A phone that is offline from the
mesh needs a push to come back and collect a verdict, a refusal or a new grant (AW §21.1 #7). A push
target is a per-device row the authority owns.

### 6. Server context, middleware, internal procedures ★

**EC today:** §28 item 11 lists `.use(mw)` with client and server halves and
`createServer({ context })` typed into `.server`, both unwritten. D5 (`principal` optional).

**Context (dependencies).** NestJS has a DI container with request scope that silently turns a
singleton controller into a per-request one when any dependency is request-scoped (NJ §2.2,
`instance-wrapper.ts:329-349`). Adonis has an IoC container that needs `reflect-metadata` (AD §2).
Encore has no DI: resources are module constants and request context is ambient through
`AsyncLocalStorage` (EN §2.3). Effect's `Layer` builds services (EF §2). **Steal the outcome, not
the mechanism** (NJ §21.4, AD §21.2 #5):

```ts
export const server = await createServer({
  // … EC §20
  context: { billing: createBilling(), mailer: resendMailer(secret("RESEND_KEY")) },   // ★ one plain object
});
// .server(async ({ input, db, context: { billing } }) => …)
```

- The type reaches `.server` steps in files that never see `createServer` by declaration merging
  (`declare module "@syncmesh/orpc" { interface Register { context: … } }`, as TanStack Router's
  `Register` does) or by oRPC's `$context`, which shipped `withMesh` already uses (NJ §21.4).
- `stop()` disposes `context` values that implement `Symbol.asyncDispose`, in reverse order (§14).
- The test override is a plain object: `testMesh({ context: { mailer: fakeMailer } })` (§17).
- `context` is **not** available in `.handler`: it runs on devices, and ambient state there breaks
  determinism (EN §21.2 #7).
- Skip request scope and per-tenant providers. Per-call values are already step-context fields
  (EC §9.5); derived per-call values come from middleware (NJ §21.2 #2-3).

**Middleware.** Every framework has an exact order. NestJS: middleware → guards → interceptors →
pipes → handler → interceptors → exception filters, with pipes inside the innermost interceptor
(NJ §2.4, `router-execution-context.ts:158-215`). Adonis: server → router → group (outer first) →
route, frozen at boot (AD §2). Encore: per-service list filtered by `target` tags, after auth and
validation; its analyser never looks inside middleware (EN §2.4). Effect: middleware whose server
half `provides` a typed service (`CurrentUser`) and a client half (EF §2, §16). Convex helpers:
`input → handler → onSuccess` inside the transaction, no `onError` (CX §2).

Shape ★: `procedure().use(mw)` and `createServer({ middleware: [mw] })`, where `mw` has `.client`
and `.server` halves and an optional `target: { tags }` read from route tags. Order: ladder →
input validation → server middleware → `.server` → replay of `.handler`.

**The mesh changes what middleware may do** (EN §21.2 #6, AD §21.2 #4, EF §21.2 G8):
- Most writes don't arrive as HTTP requests. They arrive over a mesh link or relay, and the server
  half runs **at judging time**, possibly days later, with no `Request` (EC §9.5 `request?`). It
  sees the principal from the grant at `basis`. A middleware that reads a header can only guard
  `.server`-only procedures, and the types should say so.
- The server half wraps the **replay** too, so it must not write; otherwise every replay differs
  and every write is `corrected`. It may refuse (throw a declared error) or add context.
- The device half wraps the device run and must be deterministic; it can't see secrets.
- A middleware that `provides` a principal also answers D5.
- Add `onError` (Convex has none); an `onSuccess` inside the transaction is the right slot for
  audit rows (CX §21.2).

**Input transforms are device code too.** A schema whose transform parses dates in the local zone
or defaults from `Date.now()` runs differently on the device and in the replay, and every write
comes back `corrected`. Lint or document it next to EC §9.5 determinism (NJ §21.2 #7).

**Internal procedures.** Encore's `expose: false` is the default: such endpoints answer 404 to
anything but another service and are omitted from generated clients (EN §5,
`core:api/endpoint.rs:770-775`). Convex has `internalMutation` (CX §2). EC has nothing: every routed
procedure is callable (EN §21.2 #5). Effect targets and schedule targets must not be reachable over
HTTP or from peers. Shape ★: `route({ …, internal: true })` as prefix data, so the device bundle gets
no stub, `contractJson`/OpenAPI omit it, and the HTTP door refuses it from any caller but the
server.

**Components.** Convex components are sandboxed sub-apps with their own tables; a caught failure in
a component call rolls back only the callee's writes (CX §2, §3). The packaging unit can wait. The
subtransaction rule is worth stating now for a `.server` step that calls another procedure
(CX §21.2).

### 7. Errors ★

**EC today:** typed `TaggedError`s; terminal vs retryable by type; "throws a **declared** error ⇒
refused" (EC §9.5, §21). Two things are missing.

**An undeclared throw during judging.** EC is silent. Refusing would let one server bug (a null
dereference after a deploy) permanently refuse a week of offline users' writes. BullMQ splits
`UnrecoverableError` from everything else (NJ §21.2 #8, `bmq:src/classes/job.ts:706-724`); Effect
splits typed failures (`Fail`) from defects (`Die`), and workflows can `SuspendOnFailure` and
`resume` (EF §6, §14). Rule ★:

| Throw during `.server` or the replay | Outcome |
|---|---|
| a declared error (`errors.X()`) | `refused` with the typed error, final |
| a retryable typed error (SQL serialization failure, timeout) | not a verdict: retried with `RetryPolicy` (§3) |
| anything else (`Panic`, `UnhandledException`, a `TypeError`) | **not a verdict**: the event is parked, reported (`onDefect` beside `onTelemetry`), and re-judged after a fix by an operator call. Never refused |

`@syncmesh/result` already exports `Panic` and `UnhandledException` (EC §24).

**HTTP status for the thin-client door.** EC types errors but never says which status each gets at
the HTTP door or for `.server`-only calls, or which are logged. Encore has a fixed 16-code table
and hides an undeclared throw's message (EN §14); PostgREST maps SQLSTATE to HTTP (SB §14); Adonis
splits `report` from `handle` and ignores 4xx in logs (AD §14). Shape ★, one fixed table:

| Error | Status |
|---|---|
| `InputInvalid`, `SchemaViolation` | 400 / 422 |
| `PolicyDenied`, `Refused` (most reasons) | 403 |
| update or delete of a row the caller can't read | **404**, so a refusal doesn't confirm the row exists (PB §5) |
| `Stale`, `Conflict`, `IdempotencyConflict` | 409 |
| `RateLimited` | 429 with `Retry-After` |
| `AuthorityUnreachable` | 503 |
| undeclared throw | 500, message hidden, logged |

A refusal that arrives inside a checkpoint has no status; it stays a value on the operation.
Refusals are outcomes, not errors to log (AD §21.2 #13).

### 8. Versioning and determinism ★

**EC today:** §30.3 #9 (a procedure version in the core; old handlers kept for a window, or accept
by effects) and §28 item 3 (determinism by lint, which can't catch an unordered query).

**Versioning.**
- DBOS hashes every workflow's source into the app version; recovery and dequeue pick only
  workflows stamped with the running version; `DBOS.patch(name)` writes a marker (DX §6,
  `dbos-executor.ts:1425-1446`).
- Temporal's `patched(id)` returns true on a fresh run or a replay whose history has the marker;
  `deprecatePatch` once no old histories remain; deployments pin a run to a build (DX §6,
  `internals.ts:1268-1300`).
- NestJS dispatches by request version to side-by-side handlers (NJ §16).
- Appwrite upgrades old requests through filter chains V16-V28 (AW §16).
- Effect's workflow has **no** versioning API at all (EF §21.1).

Shape ★ (DX §21 G5, EN §21.2 #1, NJ §21.2 #21, AW §21.8):
- `@syncmesh/vite` computes a **per-procedure** hash of each handler's source and writes it into
  the event core (EC §29 step 5 already plans "a procedure version"). Per procedure, not per app,
  so an unrelated deploy doesn't orphan a week of offline writes.
- The authority keeps old handler code by hash and judges each event with the code that wrote it.
- **How long: the lease bounds it.** An event whose first covering checkpoint is more than `lease`
  past its basis is refused `LeaseExpired` anyway (EC §13.6). So the deprecation window equals the
  lease. EC should state this.
- For teams that don't want to keep old bundles: `ctx.patched("tax-v2")` in a handler returns
  whether **the event's** version had that patch, read from the build manifest. This is Temporal's
  marker, read from the event instead of a history.
- Or an **input upgrader**: a pure function that lifts an old event's input to the new shape
  before replay, so "keep old handlers" can often be "keep an upgrader" (AW §21.8).
- An unknown version is judged by its effects without replay (EC §30.3 #9's second option), or
  refused with a typed `UnknownProcedureVersion`.
- Effects and schedules also carry the procedure version (CX §21.1).
- Key anything persisted by a name the developer chooses, never by position or build hash alone,
  so a harmless refactor doesn't change the key (EF §21.1 item 3).

**Determinism: detect it, don't sandbox it.** Temporal runs workflows in a `vm` context with `Date`,
`Math.random` and timers replaced, `WeakRef` throwing and most Node built-ins refused, and fails the
task on a command mismatch (DX §6, `global-overrides.ts:30-108`, `workflow_machines.rs:969`). A `vm`
sandbox doesn't exist on Hermes, and swapping globals in a shared realm is unsafe between
`await`s. What syncmesh can do instead (DX §21 G4, EF §21.1):
1. **Tell "state moved" from "nondeterministic".** EC §9.5 reports both as `corrected`. If every
   `deps` row (EC §13.4) matched at the authority and the effects still differ, the handler is
   nondeterministic: keep the correction (the authority's result is still safe), and raise a
   telemetry and devtools warning. The `corrected` rate per procedure becomes an alarm metric
   (EF §21.2 G9).
2. **Run twice in development**: replay inside a savepoint, roll back, replay again, compare.
3. **Close the example EC itself names**: the handler's `db` appends the primary key as the last
   `ORDER BY` term on reads inside `.handler`, so iteration order is total.
4. **Seeded randomness**: `ctx.random()` seeded from the event id, like `id()` (Temporal seeds Alea
   from the run, `internals.ts:547`).
5. **One analyser.** Encore's parser finds every resource and which service uses it and fails the
   build on misuse; `api()` itself is the identity function (EN §2.2). `@syncmesh/vite` should
   emit a **manifest** (every procedure's route, kind, terminals, `internal` flag, build hash; per
   step: tables read and written, `secret()`s, effect targets) and fail the build when a secret,
   an effect target or a server-only module is reachable from `.client` or `.handler`. The
   determinism lint runs in the same pass. Learn from Encore's misses: report every error (its
   database-outside-a-service error is built and dropped, `legacymeta/mod.rs:638-644`), and analyse
   middleware, which Encore treats as opaque (EN §21.2 #1).

### 9. Identity extras ★

**EC today:** Better Auth as a session source, the grant exchange with `memberships`, grants per
partition, delegation, revocation rows, `lease` (EC §7). Identity breadth (SSO, passkeys, OAuth,
OTP) stays with Better Auth; every dossier agrees on skipping it.

| Gap | Who does it (source) | Shape ★ |
|---|---|---|
| refuse at grant exchange | GoTrue `before-user-created`, `customize-access-token` hooks (SB §4) | `memberships` already is the custom-token hook. Add `beforeGrant` that can refuse (ban, plan limit) with a typed error (SB §21.1 #5) |
| MFA level in grants | GoTrue puts `aal`/`amr` in the JWT; factor changes need AAL2 (SB §4). Appwrite `mfaProtected`: factor within 30 min (AW §4) | copy `aal` into the grant's claims at exchange, so a rule (`claims.aal.equals("aal2")`) or a `.server` guard can require step-up, and offline peers can check it. Stale for at most `validFor`. "Fresh factor in the last 30 min" can only be a `.server` guard (AW §21.1 #12) |
| sign out everywhere, password reset | GoTrue checks the session; PostgREST, Storage and Realtime only check `exp`, so logout lags to token expiry (SB §4) | EC already states its bound (`lease`). Missing: revoking a session writes `_revocations` for every grant minted from it (SB §21.1 #7) |
| revoke an account or device in one row | PocketBase rotates a per-user `tokenKey` (PB §4) | a `_revocations` row naming an **account** or a **device** voids every grant issued before it, judged at `basis` (PB §21.2) |
| anonymous first, account later | GoTrue `signInAnonymously` + `linkIdentity` (SB §4); Appwrite anonymous session (AW §4) | a device key with no account already is an anonymous identity. Missing: a grant for an anonymous principal (a personal partition), and a link step that re-issues grants to the account and re-attributes `_links` (EC §7.5) **without re-signing old events** (SB §21.1 #8, AW §21.6) |
| impersonation | Appwrite marks the impersonator, read-only unless the route opts in (AW §4); Convex `ActingUser` (CX §4); PocketBase's token isn't marked (PB §4) | never sign with the user's device key. The issuer mints a short-lived grant whose principal is the target and whose claims carry `actingFor`/`impersonatedBy`; every event under it is marked, so the checkpoint chain is the audit trail. **Read-only by default**; no `mayIssue` |
| service principals and keys | Supabase: one `service_role` key bypassing RLS (SB §4). Appwrite: keys with scopes and expiry, a short-lived key minted per function run, a scope label per route (AW §4, §11). Adonis: hashed tokens with a prefix and CRC32 for secret scanning (AD §4) | named service principals for `caller` (a CLI, another service), whose calls are authority writes with an audit trail, **never** a bypass of `.server` guards. Scopes as prefix data on the procedure (shows in `contractJson`). Keys stored hashed, prefixed and checksummed; `lastUsedAt`; a per-job ephemeral key for effect targets. A key is a principal at the HTTP door only and never gets a device grant |
| new-device alert | PocketBase `_authOrigins` fingerprint (IP + UA) + email (PB §4) | the grant exchange already sees a new device public key, a stronger fingerprint. Send through the outbox |
| per-environment trust | — | every environment, each preview included, has its own issuer and authority keys; devices refuse a chain from another environment's key; the plugin bakes the environment's public keys into the build (EN §21.2 #19, CX §21.2) |

**Possible Appwrite hole, for the record:** from reading only, `POST /v1/users/:userId/sessions`
seems to let a keyless guest create a session for any user (AW §4). Not run; there may be a guard
elsewhere.

### 10. Rate limits, compute budgets, body limits ★

**EC today:** per-peer and per-IP budgets at rung 0 (shipped `RateLimit`), `RateLimited` retryable
(EC §21), per-user limits open (EC §28 #11).

**The mesh rule (eight of nine dossiers):** an offline write was already accepted on the device
(invariant 1); a phone back after a week legitimately sends a week of writes at once; counting by
the author's HLC is forbidden (invariant 8). So at ingest a per-principal limit may only **defer**
(stop reading the link, leave events above the base, park) and **never refuse**. Refusal is
reserved for a `.server` guard that decides a write is abusive on its merits (NJ §21.2 #15, EF §21.2
G5, AD §21.2 #8, AW §21.5, CX §21.2, PB §21.2). Supabase's dossier alone suggests a `RateLimited`
refusal at the authority (SB §21.1 #17); that contradicts invariants 1 and 6, so this file doesn't
adopt it.

| Where | Shape ★ | Source |
|---|---|---|
| HTTP door and `.server`-only calls | `procedure().rateLimit({ key: ({ principal }) => principal.account, limit: 100, per: Temporal.Duration.from({ minutes: 1 }) })`, enforced before `.server`, answering `RateLimited` with `Retry-After`. `reset: "onSuccess"` for sign-in-style routes | Effect `RateLimiter` (EF §13); Appwrite `abuse-*` labels and `abuse-reset` (AW §13); NestJS throttler keyed by `getTracker` (NJ §13) |
| mesh ingest | backpressure per link or device; never refuse | above |
| dispatch | limit `after` effects, grant requests and server calls per principal | Convex rate-limiter, transactional with the caller (CX §13) |
| abuse signal | count `refused` verdicts per principal (Adonis `penalize` counts failures only) | AD §21.2 #8 |
| quotas | grant-level quotas checked at `basis`, not request counts | CX §21.2 |
| compute | a CPU and wall-clock budget per `.server` step and per replay, so one slow handler can't stall a partition's serialized writer (EC §30.3 #4) | Supabase edge-runtime: 256 MB, CPU 1 s/2 s, wall 400 s, typed shutdown reasons (SB §11) |
| body limits | `route({ …, bodyLimit })` as prefix data, defaulting from the input schema and blob columns | Encore per-endpoint `bodyLimit`, default 2 MiB (EN §2.1); PocketBase per-collection (PB §13) |
| sensitive input | `route({ …, sensitive: true })` keeps the input out of telemetry and, once commitments land (EC §30.3 #7), sends the body only toward the authority | Encore `sensitive` (EN §15) |

### 11. Files over HTTP ★

**EC today:** mesh blobs keyed `(partition, hash)`, chunked, resumable, served only to covered
peers (EC §19). That is better than every platform for peers: Convex file URLs are bearer links and
orphans are never collected (CX §9). What's missing is the thin-client and browser side.

| Gap | Who does it (source) | Shape ★ |
|---|---|---|
| signed download URL | `<img src>` can't send a grant. PocketBase short-lived file token (PB §9); Encore `signedDownloadUrl` (EN §9); Appwrite file tokens (AW §9) | the HTTP door mints a URL signed by the authority over `(partition, hash, exp)` for a caller covered for that partition, a few minutes long. Any relay can verify it offline (AW §21.7) |
| signed upload URL | Convex 1 h upload URL + SHA-256 check (CX §9); Encore `signedUploadUrl` (EN §9); Adonis `getSignedUploadUrl` (AD §9) | `$blobs(instance).uploadUrl({ validFor })`, a `.server` call that checks the partition grant and signs a URL for key `partition/hash`. The authority **hash-checks the object** before any event may reference it |
| a blob uploaded offline | — | the event referencing it **parks** (like a missing dependency, EC §12 rung 13) until the object exists and its hash matches. The blob stays **pending** until an accepted event references it; pending blobs count against the author's quota and are swept after `retain` (SB §21.1 #12, EN §21.2 #10). Appwrite's rule fits: the file's create event fires only when the last chunk lands (AW §9) |
| resumable upload to the server | TUS (SB §9); Appwrite 5 MB chunks with `Content-Range` and a per-file lock (AW §9) | tus or `Content-Range` on the HTTP door; between peers the shipped `stream` verb suffices. files-sdk is the reference for the adapter contract |
| limits per partition | Supabase bucket `file_size_limit`, `allowed_mime_types` (SB §9); PocketBase `maxSize`/`mimeTypes` (PB §9); Effect `MaxFileSize`, `MaxParts` (EF §9) | `maxSize` / `mimeTypes` on the blob column, checked at the ladder's columns rung, plus magic-number checks in a `.server` guard (NJ §21.2 #29) |
| scanning | Appwrite ClamAV (AW §9) | **scanning is part of the verdict**: an event referencing an unscanned blob waits; an infected blob makes it `refused` with a reason; relays don't serve unscanned blobs (AW §21.7) |
| transforms | imgproxy (SB §9); Appwrite previews (AW §9); PocketBase lazy thumbs (PB §9) | a derivative is **a new content-addressed blob**, made by whoever holds the original and referenced from the row, so offline peers can serve it (PB §21.2). A server-side transform is a `.server` query cached by `(hash, params)` for thin clients |
| garbage collection | Convex never collects (CX §9) | define unreferenced-blob GC (EC §19's `retain`) |
| skip | S3 protocol compatibility (SB), public CDN buckets except for partitions declared public (EN), server-side encryption at rest (sealed partitions already cover it) | — |

### 12. Live server-only queries and caching ★

**EC today:** §28 item 11 "live updates for server-only queries: streaming or invalidation".

Every platform's realtime is weaker than EC's checkpoint chain: Supabase's change feed is
at-most-once and lost on disconnect (SB §10); Appwrite has no delivery guarantee or resume (AW §10);
PocketBase loses events on disconnect and runs one SQL rule check per client per subscription per
write (PB §10); Adonis Transmit sends no event ids (AD §10).

Shape ★ (EF §21.2 G12, SB §21.1 #13, EN §21.2 #11, NJ §21.2 #23, PB §21.2):
- A `.server` query declares the tables it reads (`.reads([invoice])`, or the manifest from §8
  supplies it). Each committed checkpoint carries the changed `(table, partition)` set; the
  authority re-runs subscribed queries for affected partitions and pushes the result.
  **The checkpoint is the invalidation.**
- Transport: SSE on `server.fetch` (simple, proxy-friendly) or the existing websocket. Every
  message carries the checkpoint number; a reconnect resumes "since checkpoint n".
- A `.server` query may also return an `AsyncIterable<Output>` (Encore's `streamOut`), with
  **bounded** queues (Encore's are unbounded, `core:api/websocket.rs:115-174`).
- A `.server` step may publish an ephemeral message to a presence-like topic (Supabase
  `realtime.send`); it is not an event.
- Appwrite's `permissionsChanged` re-resolves a socket's roles; steal it for move-outs (EC §8.6)
  (AW §21.1 #14).

**Caching.** NestJS's `CacheInterceptor` keys by URL with no user in the key, so one user's response
can be served to another (NJ §13). Adonis bentocache has L1/L2, a bus, grace periods and tags
(AD §13). Rule ★: a cache of a `.server` read is keyed by
`(principal, partition, procedure, hash(input), checkpoint n)`, or invalidated when the checkpoint
covering a write is emitted. **Never on ingest**: a write above the base isn't final
(AD §21.1). The checkpoint number is a free, correct invalidation key. Encore's typed cache over the
authority's own state is a skip: it adds a staleness source (EN §21.2 #18).

**Aggregates.** Convex keeps B-tree count/sum/rank in the same transaction (CX §19). An
authority-only aggregate table maintained in the judging transaction serves `.server` queries;
devices keep computing locally. Sharded counters are a skip: the PN-counter already avoids the
contention they exist for.

### 13. Config, secrets, environments ★

**EC today:** `hexToBytes(process.env.ISSUER_SEED!)` in its own server example (EC §20); "store the
private halves in your secret manager" (EC §7.2); key rotation open (EC §28 #9).

| Gap | Who does it (source) | Shape ★ |
|---|---|---|
| validated config at boot | Adonis `Env.create(schema)` with `file:` for mounted secrets (AD §12); NestJS `ConfigModule` with Standard Schema (NJ §12); Convex typed `defineApp({ env })` (CX §12); Effect `Config` (EF §12) | `createServer` validates its options and env with Standard Schema at boot and fails with **one** typed error listing every missing value |
| secrets that can't print | Effect `Redacted` prints `<redacted>` in `toString`/`toJSON`/inspect (EF §12); Adonis `Secret` (AD §12) | `Redacted<T>` in `@syncmesh/kernel` (a ~30-line wrapper) for seeds, the issuer key and database URLs, so they never reach logs, `onTelemetry` or devtools |
| secrets declared in code | Encore `secret("Name")` at module scope, loaded only into services that declare it (EN §12) | `secret("STRIPE_KEY")` from a server entry point; the plugin fails the build when one is reachable from device code (§8 item 5); a missing secret in production fails boot (Encore returns `""` locally, `config/secrets.ts:56-63`). The issuer and authority seeds become secrets |
| content-key versions | Appwrite stores a key version with each encrypted value (AW §12); Adonis `keys: [new, old]` (AD §12) | fits content keys and secret columns. **Not signing keys**: an offline peer must verify a handover, so issuer and authority rotation needs a signed record in the chain (EC §28 #9 stays open) |
| keys outside the database | Supabase Vault keeps secrets in the database with one root key (SB §12) | **skip**: the authority's keys must not live in the database they sign for |
| runtime-editable settings | PocketBase `_params` row, live reload (PB §12) | **skip**: config as code |
| environments and previews | Encore environment types (EN §12); Convex preview deployments seeded by `--preview-run` (CX §17); Supabase branches (SB §3) | one trust root per environment (§9 last row); a preview authority has its own key and epoch; seed by running a `.server` procedure |

### 14. Operations ★

**Health and readiness.** EC has `$status`, device-side only (EC §22). Terminus flips to
`shutting_down` before closing (NJ §13); Adonis `HealthChecks` reports `ok/warning/failed` with
caching (AD §13); Appwrite has `/v1/health/time`, which checks exactly the clock EC's rung 6 trusts
(AW §13). Shape ★: `server.fetch` answers `/syncmesh/healthz` (process up) and `/syncmesh/readyz`
(storage reachable, migrations at head, authority key loaded, checkpoint chain loaded), and
`server.health()` returns: checkpoint lag per partition (warning and failed thresholds; failed when
the last checkpoint is older than 2 × `checkpointEvery`), park depth, ingest backlog, oldest
unjudged event, outbox depth and oldest age, failed effects, schedule runs, lease ownership, native
signer installed (EC §30.3 #6), clock drift. One state Adonis lacks: an instance that lost the lease
is **live but not the writer**.

**Shutdown order.** EC names `stop()` and says nothing about it (EC §20). Encore turns its health
endpoint 503 at SIGTERM, keeps accepting through the load balancer's grace period, then drains
pub/sub, gateway, server, and flushes traces (EN §13). NestJS: prepareClose (503) → destroy →
beforeShutdown → dispose → shutdown (NJ §2.3). Effect scopes close in reverse (EF §13). Shape ★,
agreed across six dossiers:
1. readiness 503; stop accepting HTTP and new links; close websockets with a code that sends
   devices elsewhere;
2. finish judging the events already in the ingest batch and in-flight `.server` transactions;
3. **emit and fsync a final checkpoint** for every partition this instance writes;
4. release the checkpoint-writer leases, so another instance takes over now instead of at expiry;
5. drain or hand off the outbox claims;
6. close transports and custody sockets; dispose `context` values in reverse; flush telemetry.

Make `Server` `AsyncDisposable` (`await using server = …`) on TypeScript's `AsyncDisposableStack`;
no Effect needed (EF §21.2 G6).

**Fencing.** EC holds one checkpoint writer per partition with an advisory-lock lease (EC §13.7). A
paused process can believe it still holds a session lock after Postgres gave it away. DBOS re-reads
the owner `FOR NO KEY UPDATE` inside every write transaction (DX §13, `system_database.ts:5118`).
Shape ★: take `pg_try_advisory_xact_lock` inside each verdict and checkpoint transaction, or keep a
`(partition, writer epoch)` row checked in each transaction (DX §21 G11).

**Backups and restore.** EC's restore rule is better than point-in-time recovery for this model: a
restored authority must not forget verdicts peers hold (EC §13.7; SB §21.3). Missing: the
mechanism for SQLite authorities, and what restore does to effects (§2). PocketBase's `VACUUM INTO`
is an online consistent copy; it adds a daily `wal_checkpoint(TRUNCATE)` and `PRAGMA optimize`
(PB §17, `backup_create.go:210,256`). A backup must never be restored onto a device without
re-keying (EC §7.1).

**SQLite as the authority** (PB §21.4):
- `synchronous=NORMAL` can lose the last commits on power loss, which breaks "checkpoints are
  fsynced before emission". The authority adapter uses `FULL`, at least for the checkpoint
  transaction. Devices can keep `NORMAL`.
- One write connection plus a read pool; per-partition serialization collapses to one writer, so
  group commit matters more than on Postgres.
- `busy_timeout` before WAL in the connection string.
- Logs and telemetry in a separate database file, off the data write lock.
- Classify `SQLITE_BUSY` by the driver's error code, never by message text (PocketBase matches
  text, `db_retry.go:51-53`).
- A SQLite authority is one process; availability comes from the stand-in (EC §13.7).

**Migrations, seeds, imports.** EC: additive-only within a major, `ALTER` at boot, a breaking change
is a new partition kind plus a `.server` migration procedure (EC §6); the rename and split flow
isn't written (EC §28 #12).

| Piece | Who does it (source) | Shape ★ |
|---|---|---|
| history of boot `ALTER`s | Supabase `schema_migrations`, `db diff` against a shadow database (SB §3); Encore appends the done-marker to the migration's own statement, no down migrations (EN §3) | record each boot `ALTER` with the manifest hash in a history table; one fleet instance migrates under a lock |
| stable column ids | PocketBase field ids, so a rename diffs as a rename (PB §3) | stable column ids in `syncSchema`. The authority keeps a mapping for devices still sending the old shape |
| forward-only | Effect's migrator **silently skips** a migration with a lower id added later (EF §3) | fail instead. Skip `down()` for synced tables: devices hold events stamped with a `schemaVersion`, so a rollback orphans writes in flight (AD §21.2 #11) |
| data migrations | Convex `@convex-dev/migrations`: batched, resumable by cursor, dry run by throw-to-roll-back (CX §3) | each batch is one authority transaction emitting authority events, so devices receive the change; resume from a cursor row; dry run = run the batch and refuse to commit |
| seeds | Supabase hashed seed files (SB §3) | seeds are authority events, so a fresh device gets them by sync |
| factories | Adonis `factory.define().state().createMany()` (AD §3) | the same builder, but it produces signed events from a test device through a procedure, or a certified snapshot; the app role is `SELECT`-only (EC §13.9) |
| imports | Appwrite migrations from Firebase, Supabase, NHost, CSV (AW §3); Convex import into hidden tables then swap (CX §17) | an import is a batch of authority events (CDC door, rules rung skipped), checkpointed in pages, resumable by source cursor. Never a hidden-table swap, which bypasses the ladder |
| exports | Convex one-snapshot ZIP (CX §17) | a certified snapshot plus JSONL for people and for GDPR access requests |
| old-shape readers | Appwrite async attribute status `processing/available/failed` (AW §3) | a status per schema version on the authority; it keeps a reader for every live schema version |

**Server console.** EC's devtools panels are device-side (EC §22). PocketBase embeds an admin
dashboard with logs, backups and crons (PB §17); Encore has a local dashboard with traces, API
explorer and DB explorer, plus an MCP server (EN §15, §17); Convex's dashboard edits are its only
audit log (CX §15). Shape ★: a server panel in `@syncmesh/devtools` served by `createServer`:
ingest, parked and refused events, verdicts, the checkpoint chain, grants and revocations, effects
and dead letters, schedule runs, traces; an MCP endpoint over the same data. **Every write from it
is an authority event** (a correction, EC §13.9). Skip PocketBase's raw SQL write runner and an
infra manager (Vite+ and a compose file cover local infra).

**CLI.** Supabase `supabase start` runs everything locally (SB §17). The minimum ★ is `syncmesh dev`
starting an authority on SQLite or Postgres with fixed dev keys, never the demo's bundled seeds
(SB §21.1 #23).

### 15. Observability ★

**EC today:** `onTelemetry`, `$status`, `$inspect`, devtools (EC §22); OpenTelemetry metrics listed in
§30.3 #10.

- **A trace per event, not per request** (EN §21.2 #12, EF §21.2 G9). Encore traces every DB,
  publish, cache and service call automatically because context is ambient (EN §15). In syncmesh
  one write's story runs device commit → relay hops → ladder rungs → `.server` → replay → verdict →
  checkpoint → each effect, across days. The device write and the authority's judgment are
  **separate traces linked by event id** (span links), not parent and child. Trace ids never go into
  the signed core: they are author-chosen and would leak to every peer (invariant 8, EC §30.3 #7);
  they travel beside the body, toward the authority only.
- **The event id is the correlation id** in every effect, job and log line, so "this email came from
  that offline write" is one lookup (NJ §21.2 #24). The shipped `REQUEST_ID_HEADER` carries it for
  HTTP calls.
- **Zero-cost hooks.** Adonis publishes `diagnostics_channel` tracing channels (AD §15). Publish
  `tracingChannel("syncmesh:ingest" | "syncmesh:judge" | "syncmesh:checkpoint" |
  "syncmesh:effect")` so any APM subscribes without syncmesh depending on OpenTelemetry; ship an
  `onTelemetry` → OTLP adapter as its own package.
- **Metrics** to add to EC §30.3 #10's list: verdicts by outcome and `RefusalReason`; replay
  latency; `corrected` rate per procedure (the nondeterminism alarm, §8); outbox depth, oldest age,
  failed effects; schedule run outcomes; checkpoint lag.
- **Audit.** Data writes are already audited: every write is a signed event with its verdict
  (EC §13.1), better than every platform (Appwrite's audit log is off in self-hosting, AW §15;
  Encore has none, EN §15). Two gaps: a **query surface**, `server.$audit.list({ account, procedure,
  partition, outcome })`, and **admin acts as authority events**: grant mints, revocations,
  `$policy.set`, `$correct`, env changes, migrations and impersonation should land in the same chain
  (SB §21.1 #11, CX §21.2). How the audit trail meets erasure stays EC §28 #10.

### 16. The HTTP door ★

| Gap | Source | Shape ★ |
|---|---|---|
| CSRF | NestJS 12 fail-closed `Sec-Fetch-Site` check (NJ §16); Adonis Shield (AD §16); Effect has none (EF §16) | `caller` may read a Better Auth cookie (EC §20), so cookie-authenticated `.server` calls are CSRF-able. The grant exchange is safe (the device signs a nonce, EC §7.2). Reject cross-site unsafe methods by `Sec-Fetch-Site`/`Origin` before `caller` runs, or require a non-simple header (`x-request-id` is already sent for idempotency, EC §9.7). Mesh links are signed and unaffected |
| CORS | Adonis `origin(origin, ctx)` (AD §16) | a `cors` option on `createServer`, stated |
| versions for thin clients | Appwrite `X-Appwrite-Response-Format` + filter chains (AW §16) | a version header plus request/response transforms per version, for the HTTP door only. Mesh events use the procedure version (§8) |
| API docs | Effect Scalar/Swagger UI (EF §16) | a docs route over the shipped `server.openapi()` |
| SDKs in other languages | Appwrite sdk-generator, 20+ languages (AW §16) | **skip**: the contract prefix already yields OpenAPI; a mesh peer in another language needs the wire spec, not a generator |

### 17. Testing ★

**EC today:** `@syncmesh/testing` with `testMesh`, a mock authority (`refuseNext`, `failNext`,
`down`, `up`, `restore`, `advance`), a convergence harness, a rejection suite (EC §22, §23.8). It
can't yet assert anything about side effects.

| Gap | Source | Shape ★ |
|---|---|---|
| side-effect fakes | Adonis `mail.fake()`, `emitter.fake()`, `drive.fake()`, queue fake, each with assertions and `Symbol.dispose` restore (AD §18); Appwrite maildev and request catchers (AW §18); PocketBase `TestMailer` (PB §18) | `using effects = mesh.authority.effects.fake()`; `effects.assertNone()` after `refuseNext()`, `assertQueued(key)` after acceptance, `assertOnce(key)` across a forced retry. Copy the `using` restore exactly |
| drive effects and time | Convex `finishAllScheduledFunctions` with fake timers (CX §18); Temporal time-skipping environment (DX §18) | `drainEffects()`, `failNextEffect()`; `advance(duration)` also fires due effects, schedules, waits and `staleAfter` |
| rejection-suite rows | — | "refused ⇒ nothing sent", "accepted after a week offline ⇒ sent once", "duplicate arrival ⇒ sent once", "corrected ⇒ payload has the authority's values" (AW §21.9, EN §21.2 #14) |
| replay tests | Temporal `Worker.runReplayHistory` (DX §18, `worker.ts:641-656`) | `replayEvents(router, events)`: before a deploy, replay a corpus of real events against new handlers and fail CI on any event whose effects change without a `patched()` guard |
| hook counts | PocketBase `ExpectedEvents` (PB §18) | assert which procedures, guards, replays and effects ran, and how many times |
| real Postgres | Encore's Go SDK clones a migrated template database per test (EN §18) | `testMesh({ authority: postgresAuthority() })` cloning a migrated template database per test |
| partial fakes | Effect `Layer.mock` fails with `UnimplementedError` naming the method (EF §18) | adapter fakes (`SqlDriver`, `Transport`, `BlobStore`) that throw `Unimplemented: SqlDriver.exec` instead of `undefined is not a function` |
| in-memory server client | Effect `HttpApiTest` (EF §18) | a client over `server.fetch` typed from the router, so tests call procedures without a port |
| context override | NestJS `overrideProvider` (NJ §18) | falls out of a plain `context` object (§6) |

### 18. Everything else

| Capability | Verdict |
|---|---|
| **search** | devices use SQLite FTS5; the authority answers through `.server` queries (CX §19) |
| **vectors and AI** | authority-only, never on devices (CX §19, AW §19) |
| **i18n of refusals** | **skip** in the engine: `RefusalReason` is a closed enum and `because` is data; translation belongs in the app's `onOverruled` (AD §21.2 #20) |
| **feature flags, payments** | none of the nine ships them; **skip** |
| **teams, invitations** | Better Auth owns them; two notes: an invite email is an effect (§2), and "which member fields others see" is a column read rule (EC §8.6) (AW §21.1 #25) |
| **functions runtime, edge, Sites** | **skip**: syncmesh runs inside the app's own server (AW §21.1 #26) |
| **GraphQL, batch REST** | **skip**: a procedure is already one transaction and one event (PB §21.2) |
| **optimistic concurrency by client timestamp** | **skip**: Appwrite's `x-appwrite-timestamp` is author-chosen time (invariant 8); EC's replay + `deps` already detects state moved (AW §21.1 #27) |
| **erasure** | EC's plan (redactable bodies under commitments, EC §30.3 #7) is ahead of every platform; Appwrite's user-delete cascade is a useful checklist for non-mesh tables (AW §21.1 #23); erasure must also clear effect payloads (§2) |

---

## Part III — What EC already does better

Every dossier ends with this list. Merged:

| EC | The platforms |
|---|---|
| **Writes are accepted offline**, and the queue never blocks (invariants 1, 6) | supabase-js has no write queue (SB §19); Temporal, Inngest and Trigger.dev need the network, DBOS needs Postgres (DX §21) |
| **Every write gets one signed, final outcome** in a hash-chained checkpoint that can't be withheld or reordered (§13.1) | HTTP status at best; realtime at-most-once with no resume (SB §10, AW §10, PB §10, AD §10); run status in server-only tables (DX) |
| **A refused write sends nothing** (with §2) | every platform's effects fire on commit, and their writes are never pending |
| **Idempotency keyed by a signed, durable event**; server calls by `(principal, x-request-id, hash(input))` with `IdempotencyConflict` on mismatch (§9.7) | Convex by in-memory session (CX §21.3); Effect's cluster returns the stored reply by key alone, no payload check (EF §21.4); BullMQ forgets ids (NJ §6.3); Appwrite and PocketBase have none |
| **Authorization that works offline**: deterministic rules over whole `old`/`next` rows, default deny, one ladder at every door (§8, §12) | NestJS guards and Adonis Bouncer need the server; PocketBase's update rule sees raw `@request.body` before the write and skips rules in `app.Save()` (PB §21.3); Convex default-allow (CX §21.3); Appwrite has no old/new comparison (AW §21.10) |
| **Determinism by construction**: `id()` and `now` from the event | DBOS writes a row for every `DBOS.now()`; Temporal needs a VM sandbox (DX §21); Convex workflow patches globals at runtime and admits gaps (CX §21.3) |
| **A replay mismatch has a defined outcome** (`corrected`, the authority wins) | Temporal fails the task until a fix is deployed; DBOS throws (DX §21) |
| **Versioning is at least named** (§30.3 #9) | Effect's workflow has no API for it (EF §21.4) |
| **The contract is the prefix**: OpenAPI from data, no codegen, no decorators (§9.1, §9.4) | Nest decorators or a compiler plugin (NJ §16); Encore a generator per language (EN §16); Adonis no OpenAPI (AD §16) |
| **Restore keeps the verdicts peers hold** (§13.7) | PITR can silently forget them (SB §21.3); Appwrite has no backups in its repo (AW §17) |
| **Typed errors with an outcome class** (§21) | Supabase has four error shapes (SB §14); PocketBase classifies retries by message text (PB §21.3) |
| **Tenancy built in**: partitions and grants | Supabase leaves it to app RLS (SB §5) |
| **Effect's own local-first event log** orders by writer clock (UUIDv7), authorizes per batch, fails a whole batch as "Persistence failure" with no per-event verdict and no signed checkpoints (EF §21.4) | — |
| **Service calls through peers are signed end to end** (§9.7) | Encore signs only meta headers, and the self-host default service auth is `Noop`, so an API server reachable without the gateway trusts any `x-encore-meta-userid` (EN §21.3, `core:infracfg.rs:404-411`) |

---

## Part IV — Where it lands

### 19. Changes to EC, section by section

| EC place | Change ★ | This file |
|---|---|---|
| §2 invariants | add: "an effect runs only for a final `accepted` or `corrected` verdict, at least once, keyed by the event" | §1 |
| §6 schema | stable column ids; `bodyLimit`, `maxSize`/`mimeTypes` on blob columns; a history row per boot `ALTER` | §10, §11, §14 |
| §7.2 grant exchange | `beforeGrant`; `aal` into claims; anonymous principal and linking; new-device alert | §9 |
| §7.3 revocation | revocation by account or device; session revocation voids its grants; impersonation grants | §9 |
| §9.1 prefix | `route({ internal, bodyLimit, sensitive })`; `.rateLimit(…)`; scopes; `.use(mw)` | §6, §10 |
| §9.5 contexts | `.server` gets `after`, `context`; `.handler` gets `random()`, `patched(id)`; the undeclared-throw rule | §2, §6, §7, §8 |
| §9.6 build plugin | the manifest; per-procedure version hash; build errors for secrets and effect targets reachable from device code; the determinism pass | §8 |
| §11.5, §13.9 | the verdict transaction also inserts effect rows and deletes cancelled ones | §2, §3 |
| §12 rung 0 | per-principal limits defer at ingest, never refuse | §10 |
| §13.6 | deadlines judged at verdict time by default; the version window equals `lease` | §3, §8 |
| §13.7 | fencing inside each transaction; restore and stand-in rules for effects; SQLite authority durability | §2, §14 |
| §19 blobs | signed download and upload URLs, pending blobs, scanning as part of the verdict, derivatives as blobs, GC | §11 |
| §20 server | `context`, `middleware`, `schedules`, `pools`, `routes`, `cors`, validated config, `secret()`, health and readiness, the shutdown order, `AsyncDisposable` | §4, §6, §13, §14 |
| §21 errors | `retryable` on the class; `RetryPolicy`; the HTTP status table; `UnknownProcedureVersion` | §3, §7, §8 |
| §22 observability, testing | server console; trace per event; tracing channels; metrics; `$audit.list`; effect fakes, `drainEffects`, `replayEvents`, template-database tests | §14, §15, §17 |
| §23.5 `Server` | `$inspect.effects`, `$audit`, `health()`, `$keys` | §3, §9, §14, §15 |
| §28 items 3, 8, 11; §30.3 #9, #10 | closed or narrowed by §8, §2, §6 + §10 + §12, §8, §4 | — |

**Build order.** Most of this sits on EC §29 steps 2 (one write transaction) and 8 (procedure chains
and `@syncmesh/vite`). The outbox (§2) needs the verdict transaction from step 2. `context`,
`middleware`, `internal`, `after` and the manifest belong with step 8. Schedules, health, shutdown
and fencing can land with step 3 (the relay and the fleet). Effect fakes join `@syncmesh/testing`
(step 10) from the start.

### 20. Open decisions (yours)

| # | Decision | Options and evidence |
|---|---|---|
| D-A | **`after` target: named procedure or closure** | EC §28 #8 writes `after(() => …)`. Every dossier that addresses it, and all four durable-execution products, use a **named** unit, because a closure can't survive a crash or a deploy (DX §21 G1). A named target is a `.server`-only, `internal` procedure; the outbox row stores its name and input |
| D-B | **Where `after` may be called** | (a) **`.server` only** (CX, SB, AD, AW, EF): no device-bundle concern; rows commit with the judging transaction, so refusal rolls them back; the target reads the authority's state at dispatch, so `corrected` is covered. A `.handler`-only procedure adds a `.server` step to send anything. (b) **`.handler` and `.server`** (EN, DX, PB): the replay is what decides, so effects follow the branch the authority's run took; `after` is a typed no-op on the device and the plugin keeps targets out of device bundles. NJ §21.4 leaves it open. The difference shows only when the effect depends on a branch inside the handler |
| D-C | **Telling an offline author about a refusal** | an effect written in the transaction that records the refusal: a chain method (`.onRefused(target)`), or a server-wide `createServer({ onRefused })`. EC's `onOverruled` stays the in-app path |
| D-D | **Release point** | after the covering checkpoint is fsynced (this file's rule, from EC invariant 11), or at verdict commit on a single authority with no stand-in (SB §21.2 rule 4). The checkpoint rule costs up to one `checkpointEvery` of latency |
| D-E | **Context type plumbing** | declaration merging on a `Register` interface (no call-site change), or oRPC `$context` on a typed base builder (what `withMesh` already uses) |
| D-F | **Deadlines on late writes** | judged at verdict time (default here), or at the first relay's custody receipt, which would need relays trusted for time (EC §13.6) |
| D-G | **Old handlers vs patches vs upgraders** | keep old handler bundles by hash for `lease`; `ctx.patched(id)` from the manifest; or input upgraders. They combine; the question is which the docs teach first |

### 21. Unverified

From the dossiers' own lists; each is marked **UNVERIFIED** in its dossier.
- **Hosted-only behaviour.** Supabase branching, PITR and backups; Encore Cloud's provisioning,
  production cron, dead-letter queues and preview environments; Convex Cloud's backups and
  OpenTelemetry export; Appwrite's backups. None of it is in the open-source repos.
- **Not run.** Adonis's `after('commit')` firing on a savepoint release; Effect's `PersistedQueue`
  rolling back with the caller's transaction; DBOS `enqueue_workflow` committing with an app
  transaction; Appwrite's possible guest session hole.
- **Not cloned.** NestJS's typeorm, graphql, cli and mailer modules, `nestjs-cls`, CASL and BullMQ
  Pro; Adonis's `timekeeper`, `rate-limiter-flexible` and `@poppinss/middleware`; Temporal's Go
  server; Trigger.dev's CRIU service; `convex-test`.
- **Versions.** Supabase ships pgmq 1.5.1; the code read was upstream 1.13.1. `@adonisjs/queue`
  is pre-1.0 (0.6.2).
- **No numbers.** No dossier measured throughput or latency for any of this. The outbox, the
  schedules and the effect dispatcher belong in EC §29 step 0's load harness before anything is
  built on them.
