# NestJS (and its ecosystem) — backend dossier

**Platform:** NestJS, a Node.js application framework, plus the official `@nestjs/*` modules and
BullMQ. Read from source on 2026-10-06. Line numbers are relative to each clone root.

| Tag | Repo | Commit | Clone path | Package @ version |
|---|---|---|---|---|
| `nest:` | https://github.com/nestjs/nest | `35142c3eca8edaaf6abc5984d915da2fbd458aa2` | `/tmp/nest-20261006` | `@nestjs/core`, `common`, `microservices`, `websockets`, `testing`, `platform-*` 12.1.2 |
| `sched:` | https://github.com/nestjs/schedule | `84d9c3f516395c0df14373a74d8cba467013a655` | `/tmp/nest-schedule-20261006` | `@nestjs/schedule` 12.0.2 |
| `nbull:` | https://github.com/nestjs/bull | `b9f9bb2c84bd8d2bd887928a324bd511442c3f0f` | `/tmp/nest-bull-20261006` | `@nestjs/bullmq` 12.0.0 (peer `bullmq` ^3–^6) |
| `bmq:` | https://github.com/taskforcesh/bullmq | `71c9ca72f32108e21f8d339b95ff750606806f60` | `/tmp/bullmq-20261006` | `bullmq` 6.3.11 |
| `thr:` | https://github.com/nestjs/throttler | `143e7e01e6c00906df2b068c1b92deeaba202194` | `/tmp/nest-throttler-20261006` | `@nestjs/throttler` 6.7.1 |
| `cqrs:` | https://github.com/nestjs/cqrs | `55fb4a0f8d3dbc5c0f593916576173ab10d1dc2f` | `/tmp/nest-cqrs-20261006` | `@nestjs/cqrs` 12.1.0 |
| `term:` | https://github.com/nestjs/terminus | `e2ccc7143d95b92b54b0d704b3d0159e8edf7b79` | `/tmp/nest-terminus-20261006` | `@nestjs/terminus` 12.1.0 |
| `cfg:` | https://github.com/nestjs/config | `6681d47e2cdf3c22887b8c731eb1814aac937088` | `/tmp/nest-config-20261006` | `@nestjs/config` 12.0.1 |
| `cache:` | https://github.com/nestjs/cache-manager | `66ef486fc3caf916c85d8ca7f5ecb029a779c553` | `/tmp/nest-cache-20261006` | `@nestjs/cache-manager` 12.0.0 (`cache-manager` ≥6, `keyv` ≥5) |
| `swag:` | https://github.com/nestjs/swagger | `a799c9fa9b2d2d0331e569085721d61bb5aebd4d` | `/tmp/nest-swagger-20261006` | `@nestjs/swagger` 12.0.2 |
| `ee:` | https://github.com/nestjs/event-emitter | `2eb15a748914f039b3e532be5ae6b53a686e03b6` | `/tmp/nest-ee-20261006` | `@nestjs/event-emitter` 12.0.1 (`eventemitter2` 6.4.9) |
| `pass:` | https://github.com/nestjs/passport | `ea30aeaee06593d0eadacb936e31815db0e1de63` | `/tmp/nest-passport-20261006` | `@nestjs/passport` 12.0.0 |
| `jwt:` | https://github.com/nestjs/jwt | `41d4f9082a7a16859b3eb9f4d7b719947cb8afa6` | `/tmp/nest-jwt-20261006` | `@nestjs/jwt` 12.0.2 (`jsonwebtoken` 9.0.3) |

syncmesh code is cited as `main:<path>:<line>` (commit `638eed6`, the commit EC is written
against). EC means `research/engine-complete.md`.

---

## 1. What it is and its processes

**A framework, not a platform.** Nest gives one Node process a module system, a dependency
injection (DI) container and a request pipeline on top of an HTTP adapter (Express or Fastify). It
runs no database, no auth server, no file store and no mail service. Everything else is a library
module wired into the same container.

Processes you can run, all from one codebase:

| Process | Created by | What it is |
|---|---|---|
| HTTP app | `NestFactory.create(AppModule)` — `nest:packages/core/nest-factory.ts:69` | the DI container + an HTTP adapter |
| microservice | `NestFactory.createMicroservice(AppModule, { transport })` — `nest:packages/core/nest-factory.ts:135` | the same container listening on TCP, Redis, NATS, MQTT, gRPC, RabbitMQ or Kafka (`nest:packages/microservices/enums/transport.enum.ts:1-9`) |
| hybrid app | `app.connectMicroservice(opts, { inheritAppConfig })` then `app.startAllMicroservices()` — `nest:packages/core/nest-application.ts:329-367` | one process serving HTTP **and** one or more transports, sharing providers |
| standalone context | `NestFactory.createApplicationContext(AppModule)` — `nest:packages/core/nest-factory.ts:177` | the container with no listener: CLIs, cron-only workers, scripts |
| queue worker | `@Processor('q') class X extends WorkerHost` (`nbull:packages/bullmq/lib/hosts/worker-host.class.ts:3-16`) inside any of the above | a BullMQ `Worker` per processor, pulling from Redis |

Processes talk through whatever the app chooses: HTTP, a microservice transport
(`ClientProxy.send` / `.emit`, `nest:packages/microservices/client/client-proxy.ts:86,111`), or
Redis via BullMQ. Nest itself has no inter-process protocol and no shared state.

**Startup.** `NestApplication.init()` (`nest:packages/core/nest-application.ts:188-218`) loads the
socket and microservice modules, applies CORS/security options, registers body parsers, then:
`registerModules` → `registerRouter` (middleware first, then routes, `:228-229`) → `callInitHook`
(`onModuleInit`) → `registerRouterHooks` → `callBootstrapHook` (`onApplicationBootstrap`).

---

## 2. Programming model

### 2.1 Declaring things

Everything is a class with decorators. Metadata goes on the class with `reflect-metadata`; the
container reads it at boot.

```ts
@Module({ imports: [UsersModule], controllers: [InvoicesController], providers: [InvoicesService] })
export class InvoicesModule {}

@Controller("invoices")
export class InvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @Post()
  @UseGuards(AuthGuard("jwt"))
  create(@Body() body: CreateInvoiceDto) { return this.invoices.create(body); }
}
```

| Decorator | Where |
|---|---|
| `@Module` | `nest:packages/common/decorators/modules/module.decorator.ts:18` |
| `@Global` | `nest:packages/common/decorators/modules/global.decorator.ts:14` |
| `@Injectable({ scope, durable })` | `nest:packages/common/decorators/core/injectable.decorator.ts:46` |
| `@Inject(token)`, `@Optional()` | `nest:packages/common/decorators/core/inject.decorator.ts:38`, `optional.decorator.ts:20` |
| `@Controller`, `@Get`, `@Post` | `nest:packages/common/decorators/core/controller.decorator.ts:56-151`, `decorators/http/request-mapping.decorator.ts:48,57` |
| `@UseGuards`, `@UseInterceptors`, `@UsePipes`, `@UseFilters`, `@Catch` | `nest:packages/common/decorators/core/use-guards.decorator.ts:28`, `use-interceptors.decorator.ts:28`, `use-pipes.decorator.ts:29`, `exception-filters.decorator.ts:29`, `catch.decorator.ts:21` |
| `createParamDecorator`, `SetMetadata` + `Reflector` | `nest:packages/common/decorators/http/create-route-param-metadata.decorator.ts:22`, `decorators/core/set-metadata.decorator.ts:22`, `nest:packages/core/services/reflector.service.ts:44` |

### 2.2 The DI container

- **Tokens and providers.** A provider is a class, `{ provide, useValue }`, `{ provide,
  useFactory, inject }` or `{ provide, useClass }`. The injector reads constructor param types from
  `design:paramtypes` (`nest:packages/core/injector/injector.ts:489-491`) or the factory's `inject`
  list (`:334`, `:484-485`), resolves each, and fails with `UnknownDependenciesException`
  (`:676`, `:714`). Circular references need `forwardRef(() => X)` (`:565-567`, `:601-616`).
- **Module scoping.** A provider is visible in its own module and in modules that import a module
  that **exports** it. Lookup walks imports and checks `exports.has(name)`
  (`nest:packages/core/injector/injector.ts:665-760`). `@Global()` modules are added as an import to
  every module (`nest:packages/core/injector/container.ts:177-221`, `:326-341`).
- **Scopes.** `Scope.DEFAULT` (one per app), `TRANSIENT` (one per consumer), `REQUEST` (one per
  request) — `nest:packages/common/interfaces/scope-options.interface.ts:4-37`. **Request scope
  bubbles up:** a provider is non-static if it is `REQUEST` or any dependency is
  (`nest:packages/core/injector/instance-wrapper.ts:329-349`). A controller that depends on one
  request-scoped provider becomes request-scoped and is re-instantiated, with its whole subtree,
  on every request (`nest:packages/core/router/router-explorer.ts:186-200`, `:441-490`).
- **Per-request identity.** `ContextIdFactory.getByRequest(req)` makes a context id and stores it
  on the request (`nest:packages/core/helpers/context-id-factory.ts:57-84`); the container then
  registers the `REQUEST` provider for that id (`nest:packages/core/router/router-explorer.ts:494-512`,
  `nest:packages/core/injector/container.ts:364-365`). You inject it with `@Inject(REQUEST)`.
- **Durable providers.** `{ scope: Scope.REQUEST, durable: true }` plus a custom
  `ContextIdStrategy` (`ContextIdFactory.apply`, `nest:packages/core/helpers/context-id-factory.ts:91-93`)
  lets a request reuse a **per-tenant** subtree instead of a per-request one
  (`nest:packages/core/injector/instance-wrapper.ts:274-293`). This is Nest's multi-tenancy hook.
- **Dynamic access.** `ModuleRef.get` / `resolve` / `create`
  (`nest:packages/core/injector/module-ref.ts:26-159`).

### 2.3 Lifecycle hooks

| Hook | Called | Order |
|---|---|---|
| `onModuleInit` | `init()` → `callInitHook` (`nest:packages/core/nest-application-context.ts:434-439`) | modules by distance from the root; inside a module, providers grouped by dependency depth, each level awaited (`nest:packages/core/hooks/on-module-init.hook.ts:34-61`) |
| `onApplicationBootstrap` | after routes are registered (`:459-464`) | same order |
| `onModuleDestroy` | `close()` (`:445-454`) | **reverse** order |
| `beforeApplicationShutdown(signal)` | `close()` (`:484-493`) | reverse |
| `onApplicationShutdown(signal)` | `close()` after the server is disposed (`:470-479`) | reverse |

Request-scoped and transient providers get no hooks
(`nest:packages/core/hooks/utils/get-instances-grouped-by-hierarchy-level.ts:14-24`).

The shutdown sequence (`nest:packages/core/nest-application-context.ts:270-304`):

```
wait for init to settle → prepareClose (adapter stops accepting; Express returns 503 if
return503OnClosing) → onModuleDestroy → beforeApplicationShutdown → dispose (close sockets,
microservices, HTTP server) → onApplicationShutdown → remove signal listeners
```

It runs at most once; a second signal during shutdown awaits the same promise (`:283-290`,
`:388-395`). `app.enableShutdownHooks(signals?, { useProcessExit })` installs `process.on(signal)`
listeners that run it and then re-raise the signal or `process.exit(0)`
(`nest:packages/core/nest-application-context.ts:347-430`). Express's `beforeClose` sets
`isShuttingDown` and the optional 503 middleware rejects new requests
(`nest:packages/platform-express/adapters/express-adapter.ts:261-266`, `:366-371`).

### 2.4 The request pipeline: exact order, with code

**middleware → guards → interceptors (before) → pipes → handler → interceptors (after) →
response; any throw → exception filters.**

1. **Middleware.** Registered on the HTTP adapter before any route
   (`nest:packages/core/nest-application.ts:228-229`). A `NestMiddleware` is
   `use(req, res, next)` (`nest:packages/common/interfaces/middleware/nest-middleware.interface.ts:6-8`).
   Bound per route with `configure(consumer) { consumer.apply(M).forRoutes(...) }`
   (`nest:packages/core/middleware/middleware-module.ts:81-129`). A throw goes to an
   `ExceptionsHandler` built for the middleware, which sees **global** filters only (no class
   context): `nest:packages/core/middleware/middleware-module.ts:285-314`.
2. **The route proxy** wraps everything after middleware in one `try/catch`
   (`nest:packages/core/router/router-explorer.ts:438`, `nest:packages/core/router/router-proxy.ts:15-27`):
   ```ts
   try { await targetCallback(req, res, next); }
   catch (e) { exceptionsHandler.next(e, new ExecutionContextHost([req, res, next])); return res; }
   ```
3. **Guards, then interceptors.** The per-request function in
   `nest:packages/core/router/router-execution-context.ts:174-215`:
   ```ts
   fnCanActivate && (await fnCanActivate([req, res, next]));          // guards
   ...
   const resultOrDeferred = this.interceptorsConsumer.intercept(
     interceptors, [req, res, next], instance, callback,
     handler(args, req, res, next, handlerObservable$),               // pipes + handler, as `next`
     contextType);
   await fnHandleResponse(result, res, req, handlerObservable$);      // write the response
   ```
   Guards run in order; the first `false` stops (`nest:packages/core/guards/guards-consumer.ts:21-34`)
   and becomes `ForbiddenException` (`router-execution-context.ts:414-416`).
4. **Pipes run inside the innermost interceptor's `next.handle()`**, immediately before the
   handler (`router-execution-context.ts:158-172`):
   ```ts
   async () => {
     fnApplyPipes && (await fnApplyPipes(args, req, res, next));   // pipes transform each argument
     const result = callback.apply(instance, args);                  // the handler
     ...
   }
   ```
   So an interceptor's "before" code runs before validation, and a pipe failure surfaces through
   the interceptors' `catchError`.
5. **Interceptors** nest like onion layers: interceptor *i*'s `next.handle()` defers interceptor
   *i+1*, and the last one calls the handler (`nest:packages/core/interceptors/interceptors-consumer.ts:24-34`).
   Each returns an RxJS `Observable`, so "after" code is `.pipe(map(...))` on the result.
6. **Exception filters.** Chosen per route as `[...global, ...class, ...method]` then reversed
   (`nest:packages/core/router/router-exception-filters.ts:25-46`), so the method's filter is
   tried first; the first whose `@Catch(Type)` matches wins
   (`nest:packages/core/exceptions/exceptions-handler.ts:14-39`). With no match the
   `BaseExceptionFilter` replies (§14).

**Binding order inside each enhancer kind** is global → controller → method
(`nest:packages/core/helpers/context-creator.ts:16-41`). Global enhancers come from
`app.useGlobalGuards/Pipes/Interceptors/Filters` (`nest:packages/core/nest-application.ts:534-576`)
or, to get DI, from `APP_GUARD`-style provider tokens.

**Microservices and WebSockets** use the same enhancers with a different `ExecutionContext` type
(`getType()`, `switchToRpc()`, `switchToWs()` — `nest:packages/core/helpers/execution-context-host.ts:22-57`).
Order there is guards → interceptors → pipes → handler too
(`nest:packages/microservices/context/rpc-context-creator.ts:122-146`,
`nest:packages/websockets/context/ws-context-creator.ts:105-129`). Microservices add global
`registerPreRequestHook((context, next) => …)` that run **before guards**, meant for
AsyncLocalStorage setup (`nest:packages/common/interfaces/microservices/pre-request-hook.interface.ts:5-29`,
`nest:packages/microservices/context/rpc-context-creator.ts:130-150`).

---

## 3. Data

**n/a in Nest itself** — Nest ships no database layer, migrations, seeds, branching or
transactions. The ecosystem fills it: `@nestjs/typeorm`, `@nestjs/mongoose`, `@nestjs/sequelize`,
MikroORM and Prisma. Evidence of that ecosystem in code: Terminus ships health indicators for each
(`term:lib/health-indicator/database/` — `typeorm.health.ts`, `prisma.health.ts`,
`mikro-orm.health.ts`, `sequelize.health.ts`, `mongoose.health.ts`). Migrations, ordering and
rollback are whatever that ORM does. **UNVERIFIED** (not cloned): `@nestjs/typeorm` and the
community `nestjs-cls` transactional plugin that binds a transaction to AsyncLocalStorage.

---

## 4. Identity

**n/a in Nest itself.** The ecosystem uses Passport strategies behind a guard.

- `AuthGuard(type)` is a mixin guard. `canActivate` runs `passport.authenticate(type)` and writes
  the result to `request.user` (`pass:lib/auth.guard.ts:68-86`). `handleRequest` throws
  `UnauthorizedException` on no user (`:108-113`). `logIn` calls `request.logIn` for sessions
  (`:97-105`).
- `PassportStrategy(Strategy)` turns a Passport strategy into an injectable class whose
  `validate(...)` result becomes the user (`pass:lib/passport/passport.strategy.ts:55-105`).
- `JwtService` wraps `jsonwebtoken`: `sign`, `signAsync`, `verify`, `verifyAsync`, with
  `secretOrKeyProvider` for key rotation (`jwt:lib/jwt.service.ts:27-160`, `:203-218`).

Password login, OAuth, MFA, passkeys, refresh, revocation, API keys, impersonation and an admin API
are all the app's job or a third-party strategy. **UNVERIFIED:** which Passport strategies are in
common use.

---

## 5. Authorization and tenancy

**n/a as a model.** Nest gives the *place* (guards), not the rules. A guard reads metadata set by
`SetMetadata`/`Reflector` (e.g. `@Roles('admin')`) and the user from `request.user`, and returns a
boolean (§2.4). There are no organizations, teams, invitations or roles in Nest code. The closest
thing to tenancy is durable request-scoped providers keyed by a tenant id from a custom
`ContextIdStrategy` (§2.2). CASL is the usual library (**UNVERIFIED**, not cloned).

---

## 6. Background work

Two layers: `@nestjs/schedule` (in-process timers) and `@nestjs/bullmq` (a thin DI wrapper around
BullMQ). The job semantics live in BullMQ.

### 6.1 `@nestjs/schedule`

```ts
@Cron("0 */5 * * * *", { name: "sweep", timeZone: "Europe/London", waitForCompletion: true })
sweep() { … }
@Interval("poll", 10_000) poll() { … }
@Timeout(5_000) warmUp() { … }
```

- Decorators: `sched:lib/decorators/cron.decorator.ts:80`, `interval.decorator.ts:14-26`,
  `timeout.decorator.ts:14-26`. Cron options include `timeZone` / `utcOffset` (mutually exclusive),
  `waitForCompletion`, `threshold` (skip a late tick), `disabled`, `initialDelay`
  (`cron.decorator.ts:15-69`).
- Mounting: on `onApplicationBootstrap` it calls `setInterval`, `setTimeout` and
  `CronJob.from(...)` from the `cron` package (`sched:lib/scheduler.orchestrator.ts:38-112`); on
  `beforeApplicationShutdown` it clears all of them (`:44-48`, `:101-124`). Dynamic jobs go through
  `SchedulerRegistry.addCronJob/addInterval/addTimeout` (`sched:lib/scheduler.registry.ts:26-81`).
- **No coordination.** Every instance runs every job; there is no lock, lease or persistence in the
  module (verified by reading the whole orchestrator). Request-scoped providers get a warning and
  are skipped (`sched:lib/schedule.explorer.ts:40-42`, `:114-145`).

### 6.2 `@nestjs/bullmq`

```ts
@Module({ imports: [BullModule.forRoot({ connection }), BullModule.registerQueue({ name: "mail" })] })
@Processor("mail", { concurrency: 5, limiter: { max: 10, duration: 1_000 } })
export class MailProcessor extends WorkerHost {
  async process(job: Job<{ invoiceId: string }>) { … }
}
// producer
constructor(@InjectQueue("mail") private readonly mail: Queue) {}
await this.mail.add("invoice", { invoiceId }, { jobId: `invoice:${invoiceId}`, attempts: 5,
  backoff: { type: "exponential", delay: 1_000, jitter: 0.5 } });
```

- `BullModule.forRoot / registerQueue / registerFlowProducer` (`nbull:packages/bullmq/lib/bull.module.ts:96-373`);
  `@InjectQueue` (`nbull:packages/bullmq/lib/decorators/inject-queue.decorator.ts:10`);
  `@Processor` (`nbull:packages/bullmq/lib/decorators/processor.decorator.ts:30-66`).
- For each processor the explorer builds a `new Worker(queueName, processor, opts)`
  (`nbull:packages/bullmq/lib/bull.explorer.ts:167-213`). A request-scoped processor gets a fresh
  DI subtree per job, with the job as the "request" (`:179-200`).
- **Processors do not go through guards, interceptors, pipes or filters.** The processor is the
  bare `process` method, optionally wrapped by `ProcessorDecoratorService.decorate`, which is an
  identity function meant for override (`nbull:packages/bullmq/lib/instrument/processor-decorator.service.ts:5-18`).
- Workers close on `onApplicationShutdown` (`nbull:packages/bullmq/lib/bull.explorer.ts:61-63`).

### 6.3 BullMQ's semantics (the part that matters)

| Concern | What the code does |
|---|---|
| **Delivery** | at-least-once. A job is locked for `lockDuration`; a worker that stops renewing is "stalled", and the stalled checker moves the job back to `wait` up to `maxStalledCount` times (default 1), then to `failed` with "job stalled more than allowable limit" (`bmq:src/interfaces/worker-options.ts:66-81`, `:116-138`; `bmq:src/commands/moveStalledJobsToWait-9.lua:97-98`). A handler can therefore run twice |
| **Retries** | `attempts` and `backoff` per job (`bmq:src/interfaces/base-job-options.ts:31-39`). `shouldRetryJob` retries while `attemptsMade + 1 < attempts` **unless** the error is an `UnrecoverableError` (`bmq:src/classes/job.ts:706-724`); retries go to `delayed` with the computed delay or straight back to `wait` (`:735-799`) |
| **Backoff** | `fixed` and `exponential` = `2^(attempts-1) × delay`, each with optional `jitter` (`bmq:src/classes/backoffs.ts:9-35`); or a custom `backoffStrategy` on the queue; returning `-1` stops retrying (`job.ts:720`) |
| **Idempotent job ids** | `opts.jobId`: if a job hash with that id **still exists**, `add` returns the existing id and emits `duplicated` instead of enqueuing (`bmq:src/commands/addStandardJob-9.lua:88-93`, `includes/handleDuplicatedJob.lua:8-25`). Once `removeOnComplete` / `removeOnFail` deletes it, the same id enqueues again |
| **Deduplication** | `opts.deduplication = { id, ttl?, extend?, replace?, keepLastIfActive? }` (`bmq:src/types/deduplication-options.ts:4-41`): drop or debounce adds with the same key for a window, or keep "one active + one latest waiting" |
| **Dead letters** | no dead-letter queue. `grep -ri "dead.letter\|dlq"` over `bmq:src` finds nothing. The `failed` set is the dead letter; `removeOnFail` bounds it (`base-job-options.ts:63-74`); `Queue.retryJobs` re-queues failed jobs (`bmq:src/classes/queue.ts:884`) |
| **Rate limits** | per worker `limiter: { max, duration }` (`bmq:src/interfaces/rate-limiter-options.ts:1-13`, `worker-options.ts:39-42`); `queue.rateLimit(ms)` or throwing `Worker.RateLimitError()` pauses the queue for a window (`bmq:src/classes/queue.ts:535`, `bmq:src/classes/worker.ts:236-237`). Per-group keys are not in open-source BullMQ (**UNVERIFIED**: BullMQ Pro groups) |
| **Concurrency** | `concurrency` per worker (`worker-options.ts:34-36`); priorities 0–2,097,151 (`base-job-options.ts:13-20`) |
| **Flows** | `FlowProducer.add({ name, queueName, data, children })` adds a parent that waits for its children in other queues (`bmq:src/classes/flow-producer.ts:102-110`, `:235`); `failParentOnFailure`, `continueParentOnFailure`, `ignoreDependencyOnFailure` (`bmq:src/types/job-options.ts:18-30`) |
| **Distributed cron** | `queue.upsertJobScheduler(id, { pattern \| every }, template)` (`bmq:src/classes/queue.ts:472-480`). Each tick's job id is `repeat:<schedulerId>:<millis>` (`bmq:src/commands/addJobScheduler-11.lua:122`), so N instances adding the same tick produce one job |
| **Control errors** | `DelayedError`, `WaitingChildrenError`, `RateLimitError`, `UnrecoverableError` (`bmq:src/classes/errors/`, handled at `bmq:src/classes/worker.ts:1205-1210`) |
| **Shutdown** | `worker.close(force = false)` waits for active jobs unless `force` (`bmq:src/classes/worker.ts:1361-1388`) |
| **Transactional outbox** | none. `Queue.add` is a Redis call outside any database transaction; nothing ties it to the app's commit |

**Exactly-once** is not offered anywhere. The job id gives dedupe on enqueue while the record
lives; the handler must be idempotent.

---

## 7. Events and integrations

- **`@nestjs/event-emitter`**: `@OnEvent('invoice.created', { async, suppressErrors, prependListener })`
  over `eventemitter2`, in process. Listener errors are **swallowed by default**
  (`suppressErrors` defaults to `true`: `ee:lib/interfaces/on-event-options.interface.ts:21-23`,
  `ee:lib/event-subscribers.loader.ts:197-210`). Request-scoped listeners get a per-event DI
  subtree (`:148-160`).
- **`@nestjs/cqrs`**: `CommandBus.execute`, `QueryBus`, `EventBus.publish` (`cqrs:src/command-bus.ts:81-152`,
  `cqrs:src/event-bus.ts:110-236`). The default publisher is an in-memory RxJS `Subject`
  (`cqrs:src/helpers/default-pubsub.ts:8-19`); swap it via `eventPublisher` for a broker. Event
  handler errors go to an `UnhandledExceptionBus` and are logged, not rethrown, unless
  `rethrowUnhandled` (`cqrs:src/event-bus.ts:255-275`).
  - **Aggregates** buffer events with `apply()` and publish them only on `commit()`
    (`cqrs:src/mixins/with-aggregate-root.mixin.ts:50-108`) — the app calls `commit()` after its own
    persistence succeeds. This is the one place in the ecosystem with a "publish after the write
    is durable" shape.
  - **Sagas** are `(events$) => Observable<Command>`; each emitted command is executed on the
    command bus (`cqrs:src/event-bus.ts:279-385`). They live in memory, must be static scope
    (`:286-288`), and a crash loses any saga in flight.
- **Microservice events**: `@EventPattern` vs `@MessagePattern`
  (`nest:packages/microservices/decorators/event-pattern.decorator.ts:27`,
  `message-pattern.decorator.ts:27`). A packet without an `id` is an event (fire and forget);
  with an `id` it is a request with a reply (`nest:packages/microservices/server/server-rmq.ts:330-366`).
  RabbitMQ's default is `noAck = true` (`nest:packages/microservices/constants.ts:21`), i.e.
  at-most-once unless you turn acks on.
- **Database change events, outgoing webhooks (signing, retries, log), incoming webhook
  verification:** n/a — none in Nest or the official modules. `rawBody: true` on the app keeps the
  raw body for HMAC checks (`nest:packages/core/nest-application.ts:220-224`).

---

## 8. Messaging

**n/a** — no email, SMS, push or in-app notification module in Nest or the cloned official
modules. The ecosystem uses `@nestjs-modules/mailer` (nodemailer + templates) and provider SDKs
called from a BullMQ processor. **UNVERIFIED** (not cloned).

---

## 9. Files

Nest has uploads only, through Multer on Express: `FileInterceptor`, `FilesInterceptor`,
`FileFieldsInterceptor`, `AnyFilesInterceptor` (`nest:packages/platform-express/multer/interceptors/`,
`file.interceptor.ts:28`). Validation pipes: `ParseFilePipe` with `MaxFileSizeValidator` and
`FileTypeValidator`, which checks **magic numbers**, not just the client's MIME type
(`nest:packages/common/pipes/file/file-type.validator.ts:40-76`, `max-file-size.validator.ts:47`).
No resumable or multipart-to-object-store upload, signed URLs, transforms, scanning, CDN or quotas:
n/a — the app calls S3 or similar.

---

## 10. Realtime

- **Gateways.** `@WebSocketGateway(port?, opts)` + `@SubscribeMessage('event')`
  (`nest:packages/websockets/decorators/socket-gateway.decorator.ts:14-21`,
  `subscribe-message.decorator.ts:8`), with `OnGatewayInit/Connection/Disconnect` hooks
  (`nest:packages/websockets/interfaces/hooks/`, wired at `web-sockets-controller.ts:200-280`).
  Adapters: `platform-socket.io`, `platform-ws`. Guards/interceptors/pipes run per message (§2.4).
- **SSE.** `@Sse()` returns an `Observable<MessageEvent>` (`nest:packages/common/decorators/http/sse.decorator.ts:13`);
  each request gets an `AbortController` that fires on client disconnect
  (`nest:packages/core/router/router-execution-context.ts:186-192`, `:591`).
- No presence, rooms-as-a-service or database-to-client streaming beyond what socket.io gives.

---

## 11. Functions and compute

**n/a** — Nest is a long-running Node process. Serverless use means calling `app.init()` without
`listen()` and adapting the handler; logs flush on `init` for that reason
(`nest:packages/core/nest-application.ts:212-217`). No isolation, cold-start or limit handling of its
own.

---

## 12. Configuration, secrets and environments

`ConfigModule.forRoot({ envFilePath, ignoreEnvFile, load, validate | validationSchema, cache,
expandVariables, skipProcessEnv })` (`cfg:lib/config.module.ts:53-120`):

- Reads `.env` files in order, first value wins (`:200-215`), optionally expands `${VAR}`.
- Validates with a custom `validate(config)` or any **Standard Schema** (`validationSchema`)
  (`cfg:lib/config.module.ts:76-90`, `cfg:lib/interfaces/config-module-options.interface.ts:42-69`).
  Failure throws at boot.
- Namespaced config: `registerAs('db', () => ({ … }))` (`cfg:lib/utils/register-as.util.ts:28-33`).
- `ConfigService.get(path)` / `getOrThrow(path)`, with `{ infer: true }` for typed paths
  (`cfg:lib/config.service.ts:33-36`, `:91-226`).

No secret store, rotation or preview environments: n/a.

---

## 13. Reliability

| Concern | Nest |
|---|---|
| **Rate limiting** | `@nestjs/throttler`: a guard. Several named throttlers each with `limit`, `ttl`, `blockDuration` (`thr:src/throttler.guard.ts:84-176`). Key = `sha256(Class-handler-throttlerName-tracker)`, tracker = client IP normalized to an IPv6 subnet (`:254-256`, `:286-289`). Override `getTracker` for per-user keys. Storage interface `increment(key, ttl, limit, blockDuration, name)` (`thr:src/throttler-storage.interface.ts:8-14`); default is an in-memory `Map` (`thr:src/throttler.service.ts:17-27`). Sets `X-RateLimit-Limit/Remaining/Reset` and `Retry-After` (`:206-238`) |
| **Caching** | `@nestjs/cache-manager`: `CacheInterceptor` caches `GET` only (`cache:lib/interceptors/cache.interceptor.ts:42`, `:124-127`). Default key is the **request URL** (`:100-122`) — not the user — so per-user responses leak between users unless you set `@CacheKey` or override `trackBy`. TTL via `@CacheTTL` (`:54-71`). Stores are Keyv (`@keyv/redis` etc.) |
| **Timeouts, retries, circuit breakers** | none in core. Timeouts are written as an interceptor with RxJS `timeout()` (**UNVERIFIED** as an official module) |
| **Graceful shutdown** | §2.3: `enableShutdownHooks`, ordered hooks, 503 on closing, BullMQ workers drained, schedules cleared |
| **Health and readiness** | `@nestjs/terminus`: `HealthCheckService.check([() => indicator.check('db')...])` throws `ServiceUnavailableException` (503) if any is down (`term:lib/health-check/health-check.service.ts:46-65`). Indicators for HTTP, disk, memory, ORMs, microservices (`term:lib/health-indicator/`). On SIGTERM, `gracefulShutdownTimeoutMs` marks status `shutting_down` and waits before Nest continues closing, so a load balancer sees the probe fail first (`term:lib/health-check/health-check-executor.service.ts:64-78`, `:135`) |
| **Backpressure** | BullMQ `concurrency` and `limiter`; RabbitMQ `prefetchCount` (`nest:packages/microservices/server/server-rmq.ts:255-300`). Nothing for HTTP |

---

## 14. Errors

- `HttpException(response, status, { cause, description, errorCode })` with a subclass per status:
  `BadRequest`, `Unauthorized`, `Forbidden`, `NotFound`, `Conflict`, `Gone`, `PayloadTooLarge`,
  `UnprocessableEntity`, `ServiceUnavailable`, `GatewayTimeout` and more
  (`nest:packages/common/exceptions/`, base at `http.exception.ts:28-140`). `cause` and
  `errorCode` are kept on the instance (`:84-97`).
- `BaseExceptionFilter.catch`: an `HttpException` replies with its body and status, adding
  `errorCode` when set; anything else becomes `500 { statusCode, message: "Internal server error" }`
  and is logged, except `http-errors` / Fastify errors which keep their status
  (`nest:packages/core/exceptions/base-exception-filter.ts:26-110`).
- `ValidationPipe` (class-validator + class-transformer) throws `BadRequestException` with the
  constraint messages, or `errorHttpStatusCode` / `exceptionFactory`
  (`nest:packages/common/pipes/validation.pipe.ts:65-226`). `StandardSchemaValidationPipe`
  validates with any Standard Schema (`nest:packages/common/pipes/standard-schema-validation.pipe.ts:63-166`).
- Transport-specific: `RpcException` (`nest:packages/microservices/exceptions/rpc-exception.ts:6`),
  `WsException` (`nest:packages/websockets/errors/ws-exception.ts:3`).
- Errors are classes caught by `instanceof`; nothing makes a handler declare which errors it throws.

---

## 15. Observability

- `Logger` / `ConsoleLogger` with levels, context names, buffered logs until a custom logger is set,
  and a `json: true` mode (`nest:packages/common/services/logger.service.ts:79`,
  `console-logger.service.ts:38-54`, `:168`).
- No tracing, metrics or request ids in core: no OpenTelemetry import in `core`, `common` or
  `microservices`. The interceptor chain binds `AsyncResource` so AsyncLocalStorage survives
  (`nest:packages/core/interceptors/interceptors-consumer.ts:26-30`, `:49-54`).
- BullMQ has its own `telemetry` interface (`bmq:src/interfaces/telemetry.ts`) passed through by
  `@nestjs/bullmq` (`nbull:packages/bullmq/lib/bull.explorer.ts:203-208`); jobs carry propagation
  metadata (`bmq:src/classes/job.ts:745-756`).
- The graph inspector serializes the module/provider graph for Nest Devtools
  (`nest:packages/core/inspector/`). No audit log.

---

## 16. API surface

- REST by decorators; GraphQL via `@nestjs/graphql` (**UNVERIFIED**, not cloned); RPC via
  microservices (§1).
- **OpenAPI**: `SwaggerModule.createDocument(app, new DocumentBuilder()…build())` and
  `SwaggerModule.setup(path, app, doc)` (`swag:lib/swagger-module.ts:66`, `:422`,
  `swag:lib/document-builder.ts:42-215`). Schemas come from DTO classes plus `@ApiProperty`, or a
  TypeScript compiler plugin that reads property types (`swag:lib/plugin/visitors/`), or a
  Standard Schema's `~standard.jsonSchema` (`swag:lib/services/standard-schema-openapi.converter.ts:27-95`).
  `PartialType`, `PickType`, `OmitType`, `IntersectionType` keep DTOs and docs in step
  (`swag:lib/type-helpers/`). No client generator in the repo.
- **Versioning**: `app.enableVersioning({ type: URI | HEADER | MEDIA_TYPE | CUSTOM })`
  (`nest:packages/common/enums/version-type.enum.ts:4-8`, `nest:packages/core/nest-application.ts:419`);
  non-URI versions dispatch through a version filter that picks the handler for the request's
  version (`nest:packages/core/router/router-explorer.ts:202-218`). Old and new handlers live side by
  side.
- **CORS**: `app.enableCors(opts)` (`nest:packages/core/nest-application.ts:392`).
- **CSRF (new in 12)**: `app.enableCsrfProtection(opts)` checks `Sec-Fetch-Site` / `Origin` vs
  `Host` on unsafe methods and fails closed (`nest:packages/core/nest-application.ts:396`,
  `nest:packages/core/security/cross-origin-protection.ts:70-110`); `app.useSecurityHeaders()`
  (`nest-application.ts:404`). Both run through one hook so a 403 still carries the headers
  (`nest:packages/core/security/http-security-hook.ts:1-20`).

---

## 17. Operations

- CLI (`@nestjs/cli`, **UNVERIFIED**, not cloned): scaffolding and build.
- REPL: `repl(AppModule)` gives a shell with `get(Token)`, `debug()`, `methods()` against the live
  container (`nest:packages/core/repl/`).
- No admin dashboard, deployment, backups, point-in-time recovery, import/export: n/a — Nest is a
  library in a process the user deploys.

---

## 18. Testing

```ts
const moduleRef = await Test.createTestingModule({ imports: [InvoicesModule] })
  .overrideProvider(MailService).useValue({ send: vi.fn() })
  .overrideGuard(AuthGuard("jwt")).useValue({ canActivate: () => true })
  .compile();
```

`Test.createTestingModule` (`nest:packages/testing/test.ts:11`) returns a builder with
`overrideProvider`, `overrideGuard`, `overrideInterceptor`, `overridePipe`, `overrideFilter`,
`overrideModule`, `useMocker` and `compile` (`nest:packages/testing/testing-module.builder.ts:70-104`).
The point of DI here is that any dependency can be swapped by token. No time control and no
real-infrastructure helpers in Nest; BullMQ tests run against real Redis (**UNVERIFIED** beyond
`docker-compose.yml` in `nbull:`).

---

## 19. Everything else

Search, vectors/AI, i18n, feature flags, payments, analytics and GDPR erasure: n/a — none in Nest or
the cloned modules.

---

## 20. Public API catalog

| Package | Export | Signature (as declared, abridged) | Purpose |
|---|---|---|---|
| `@nestjs/core` | `NestFactory.create` | `create<T extends INestApplication>(module, httpAdapter?, options?): Promise<T>` (`nest-factory.ts:69-89`) | build the container + HTTP app |
| `@nestjs/core` | `NestFactory.createMicroservice` | `createMicroservice<T extends object>(module, options?): Promise<INestMicroservice>` (`:135`) | container on a transport |
| `@nestjs/core` | `NestFactory.createApplicationContext` | `createApplicationContext(module, options?): Promise<INestApplicationContext>` (`:177`) | container, no listener |
| `@nestjs/core` | `app.enableShutdownHooks` | `enableShutdownHooks(signals?: (ShutdownSignal \| string)[], options?: ShutdownHooksOptions): this` (`nest-application-context.ts:347`) | run hooks on signals |
| `@nestjs/core` | `ModuleRef` | `get(token, { strict })`, `resolve(token, contextId?)`, `create(type)`, `registerRequestByContextId(req, id)` (`module-ref.ts:26-159`) | dynamic DI |
| `@nestjs/core` | `ContextIdFactory` | `create()`, `getByRequest(req)`, `apply(strategy)` (`context-id-factory.ts:43-93`) | request/tenant context ids |
| `@nestjs/core` | `Reflector` | `get(key, target)`, `getAllAndOverride(key, targets)` (`reflector.service.ts:44`) | read decorator metadata in guards |
| `@nestjs/common` | `Injectable` | `Injectable(options?: { scope?: Scope; durable?: boolean }): ClassDecorator` (`injectable.decorator.ts:46`) | declare a provider |
| `@nestjs/common` | `Module` | `Module(metadata: { imports?, controllers?, providers?, exports? }): ClassDecorator` (`module.decorator.ts:18`) | declare a module |
| `@nestjs/common` | `CanActivate` | `canActivate(context: ExecutionContext): boolean \| Promise<boolean> \| Observable<boolean>` (`can-activate.interface.ts:14`) | guard |
| `@nestjs/common` | `NestInterceptor` | `intercept(context: ExecutionContext, next: CallHandler): Observable<R> \| Promise<Observable<R>>` (`nest-interceptor.interface.ts:27`) | wrap the handler |
| `@nestjs/common` | `PipeTransform` | `transform(value: T, metadata: ArgumentMetadata): R` (`pipe-transform.interface.ts:43`) | validate/transform an argument |
| `@nestjs/common` | `ExceptionFilter` | `catch(exception: T, host: ArgumentsHost): any` (`exception-filter.interface.ts:10`) | map errors to responses |
| `@nestjs/common` | `HttpException` | `new HttpException(response: string \| object, status: number, options?: { cause?; description?; errorCode? })` (`http.exception.ts:28-75`) | typed HTTP error |
| `@nestjs/common` | `ValidationPipe`, `StandardSchemaValidationPipe` | `new ValidationPipe({ whitelist?, transform?, exceptionFactory?, errorHttpStatusCode? })` (`validation.pipe.ts:65`) | input validation |
| `@nestjs/microservices` | `ClientProxy` | `send<R, I>(pattern, data: I): Observable<R>`; `emit<R, I>(pattern, data: I): Observable<R>` (`client-proxy.ts:86,111`) | request/reply vs event |
| `@nestjs/microservices` | `MessagePattern`, `EventPattern` | `MessagePattern(metadata?, transport?, extras?): MethodDecorator` (`message-pattern.decorator.ts:27`) | handler by pattern |
| `@nestjs/websockets` | `WebSocketGateway`, `SubscribeMessage` | `WebSocketGateway(port?, options?): ClassDecorator`; `SubscribeMessage(message): MethodDecorator` | WS handlers |
| `@nestjs/testing` | `Test.createTestingModule` | `createTestingModule(metadata: ModuleMetadata): TestingModuleBuilder` (`test.ts:11`) | test container with overrides |
| `@nestjs/schedule` | `Cron`, `Interval`, `Timeout`, `SchedulerRegistry` | `Cron(cronTime: string \| Date, options?: CronOptions): MethodDecorator` (`cron.decorator.ts:80`) | in-process timers |
| `@nestjs/bullmq` | `BullModule`, `Processor`, `WorkerHost`, `InjectQueue` | `abstract process(job: Job, token?: string): Promise<any>` (`worker-host.class.ts:15`) | queue workers by DI |
| `bullmq` | `Queue.add` | `add(name, data, opts?: JobsOptions): Promise<Job>` (`queue.ts:331-335`) | enqueue |
| `bullmq` | `Worker` | `new Worker(name, processor, opts: WorkerOptions)` (`worker.ts:240-262`) | consume |
| `bullmq` | `FlowProducer.add` | `add(flow: FlowJob, opts?: FlowOpts): Promise<JobNode>` (`flow-producer.ts:235`) | job trees |
| `bullmq` | `Queue.upsertJobScheduler` | `upsertJobScheduler(id, repeatOpts, template?)` (`queue.ts:472`) | distributed cron |
| `bullmq` | `UnrecoverableError` | `class UnrecoverableError extends Error` (`errors/unrecoverable-error.ts:10`) | fail without retry |
| `@nestjs/throttler` | `ThrottlerGuard`, `Throttle`, `SkipThrottle` | `handleRequest(props: ThrottlerRequest): Promise<boolean>`; `getTracker(req): Promise<string>` (`throttler.guard.ts:179,254`) | rate limit |
| `@nestjs/cqrs` | `CommandBus`, `EventBus`, `AggregateRoot`, `Saga` | `execute<R>(command: Command<R>): Promise<R>`; `publish(event)`; `apply(event)`, `commit()` | commands, events, sagas |
| `@nestjs/terminus` | `HealthCheckService.check`, `HealthIndicatorService.check(key).up()/down()` | `check(indicators: HealthIndicatorFunction[]): Promise<HealthCheckResult>` (`health-check.service.ts:46`) | health endpoints |
| `@nestjs/config` | `ConfigModule.forRoot`, `ConfigService`, `registerAs` | `getOrThrow<T>(path): Exclude<T, undefined>` (`config.service.ts:176`) | env loading + validation |
| `@nestjs/cache-manager` | `CacheModule`, `CacheInterceptor`, `CacheKey`, `CacheTTL` | `trackBy(context): string \| undefined` (`cache.interceptor.ts:100`) | response cache |
| `@nestjs/swagger` | `SwaggerModule.createDocument`, `DocumentBuilder` | `createDocument(app, config, options?): OpenAPIObject` (`swagger-module.ts:66`) | OpenAPI |
| `@nestjs/event-emitter` | `EventEmitter2`, `OnEvent` | `OnEvent(event, options?: { async?; suppressErrors?; prependListener? })` | in-process events |
| `@nestjs/passport` | `AuthGuard`, `PassportStrategy` | `AuthGuard(type?: string \| string[]): Type<IAuthGuard>` | auth guard |
| `@nestjs/jwt` | `JwtService` | `signAsync(payload, options?)`, `verifyAsync<T>(token, options?)` (`jwt.service.ts:68-160`) | JWT |

---

## 21. Gaps for syncmesh

### 21.1 The constraint that changes every pattern

In Nest a request is judged and its side effects run **in the same call**: guard, handler,
`queue.add(...)`, return. In syncmesh a write lands on the device first, as a signed event, and is
judged later by the authority's `.server` guard plus a **replay** of `.handler` (EC §4, §13.4). Four
facts follow, and every Nest pattern below has to respect them:

1. **`.handler` runs on the device and again in the replay** (EC §4 table). A side effect inside
   `.handler` fires on the phone, offline, before anyone judged it, and again on the server.
2. **The `.server` guard runs before the replay** (EC §9.2). A side effect in the guard fires even
   when the replay then refuses or corrects the write.
3. **The replay can run more than once** for one event: `deps` ordering, a transient error retried
   with backoff (EC §13.4, §13.8). Nest's "one request, one handler call" does not hold.
4. **A verdict is final only in a durable checkpoint** (EC invariant 11, §13.1). A restore from
   backup re-adopts signed checkpoints from the mesh (EC §13.7); a verdict that was committed but
   never checkpointed can be lost, and a side effect that fired for it can't be taken back.

So: **effects are recorded during the judging transaction, never executed in it, and dispatched
only once the verdict is `accepted` (or `corrected`) and covered by a durable checkpoint.** That is
EC §28 item 8's `after(() => …)` through a transactional outbox, made precise.

### 21.2 Capability table

| # | Capability | NestJS does (section) | Nearest EC | Verdict |
|---|---|---|---|---|
| 1 | **Server dependencies (DI)** | module-scoped providers resolved by token, singletons by default, swapped in tests (§2.2, §18) | §28 item 11 (`createServer({ context })`, named only); §23.3 `ServerContext` has no deps | **steal the outcome, not the mechanism**: one `context` object on `createServer`, typed into `.server`. See §21.4 |
| 2 | **Request-scoped providers** | per-request DI subtree; scope bubbles up and re-instantiates the controller per request (§2.2, `instance-wrapper.ts:329-349`) | §9.5 contexts already carry `principal`, `request?`, `db` per call | **skip**: per-call values are already step-context fields; derived per-call values come from middleware `next({ context })` (oRPC shape, already used by shipped `withMesh`, `main:packages/orpc/src/index.ts:137-160`) |
| 3 | **Durable per-tenant providers** | `durable: true` + `ContextIdStrategy` reuse a subtree per tenant (§2.2) | partitions (§7.3) | **adapt**: if needed later, a `context` entry may be a function of the partition, memoized and disposed with the server. Not now (build only what the epic needs) |
| 4 | **Lifecycle hooks** | `onModuleInit` … `onApplicationShutdown`, ordered by module distance, reverse on close (§2.3) | §20 `Server.stop()` (shipped, no order stated) | **steal the order**: `stop()` disposes `context` values that implement `Symbol.asyncDispose`, in reverse declaration order, after the server stops judging. No hook classes |
| 5 | **Middleware / interceptors** | onion of interceptors around pipes + handler; middleware on the HTTP adapter only (§2.4) | §28 item 11: `.use(mw)` with client and server halves | **adapt**: see §21.4. The server half must also run for events that arrive by relay or peer link, where there is no `Request` |
| 6 | **Guards** | `canActivate` → `ForbiddenException` before the handler (§2.4) | `permissions` rules (§8) on every peer + `.server` guard (§9.2) at the authority | **EC already better**: guards split into an offline-checkable rule and an authority-only check, and the authority's verdict is signed. Keep |
| 7 | **Pipes / validation** | `ValidationPipe` transforms then validates; `StandardSchemaValidationPipe` (§14) | `.input(schema)` Standard Schema (§9.3, shipped) | **EC already better** for types. **Adapt one rule:** the input transform runs on the device and again in the replay, so a schema with non-deterministic or runtime-dependent transforms (dates parsed with the local zone, defaults from `Date.now()`) makes the replay report `corrected`. Lint or document like §9.5 determinism |
| 8 | **Exception filters / error model** | `HttpException` hierarchy; unknown → 500 and logged (§14) | §21 errors; §9.5 "declared error ⇒ refused" | **adapt**: say what an **undeclared** throw in `.server` or the replay means. Steal BullMQ's split (`bmq:src/classes/job.ts:706-724`): a declared error is like `UnrecoverableError` → `refused` (final); any other throw is a bug or transient → **park and retry with backoff**, never a refusal, and alert. EC is silent on this, and refusing on a thrown `TypeError` would destroy the author's offline work |
| 9 | **Background jobs** | BullMQ via DI: attempts, exponential backoff with jitter, `jobId` dedupe, `UnrecoverableError`, stalled-job redelivery, flows (§6.2–6.3) | §20 "a scheduled job is plain app code"; §28 item 8 (`after` + outbox, named only) | **adapt**: §21.3. Jobs are `.server`-only procedures enqueued with `after(...)` from inside the judging transaction |
| 10 | **Transactional outbox** | none; `Queue.add` is outside any DB transaction (§6.3) | §28 item 8 | **build in syncmesh** (no Nest prior art): outbox rows written in the authority's verdict transaction (§11.5 step 6), dispatched after the covering checkpoint is fsynced (§13.7 "durability") |
| 11 | **Idempotency of effects** | `jobId` dedupes only while the job record exists (`addStandardJob-9.lua:88-93`); handlers must be idempotent | §9.7 idempotency key for server calls; shipped `IdempotencyStore` (`main:packages/orpc/src/idempotency.ts:11-25`) | **adapt**: effect key = `(eventId, n)` where `n` is the effect's index in that event's committed outbox. The outbox row, not the queue, is the dedupe ledger, because BullMQ forgets ids after `removeOnComplete` |
| 12 | **Dead letters** | none; the `failed` set plus `retryJobs` (§6.3) | §22 `$recovery`, `$inspect` (device side) | **steal**: a server-side `$inspect.effects({ status: "failed" })` and a retry verb. Name the dead letter "failed effect", with the originating `eventId` |
| 13 | **Cron / schedules** | `@Cron` in process, every instance fires, no lock (§6.1); BullMQ job schedulers dedupe ticks by `repeat:<id>:<millis>` (`addJobScheduler-11.lua:122`) | §20 `setInterval(() => server.api…)`; §30.3 #10 "scheduled jobs reuse the advisory-lock lease" | **steal BullMQ's tick id, not Nest's decorators**: a schedule tick calls a `.server`-only procedure with request id = `${name}:${tickInstant}`. The shipped idempotency store then dedupes across instances even before the lease exists. Time from the authority clock as `Temporal.Instant`, never the event stamp |
| 14 | **Events / CQRS / sagas** | in-memory `EventBus` and `EventEmitter2`, errors swallowed by default (§7); sagas are in-memory RxJS, lost on crash; `AggregateRoot.commit()` publishes only after persistence | accepted events + checkpoints (§13.1); cross-partition "saga" (§30.3 #10) | **skip the in-process bus**; **steal `commit()`'s timing** (it is `after`). Cross-partition workflows = an `after` effect that calls a `.server`-only procedure writing in the other partition as an authority event; each step keyed `(eventId, n)`, so a crash resumes instead of losing the saga |
| 15 | **Rate limiting** | `ThrottlerGuard`, key = class+handler+IP, in-memory by default, per-user via `getTracker` (§13) | §12 rung 0 per-peer/per-IP budgets (shipped `RateLimit`, `createBudget`); §28 item 11 per-user limits | **adapt**: key by `principal.account` + procedure (+ partition). For `.server`-last calls (online), throttle like Nest → `RateLimited` (retryable, §21). For **mesh writes, never refuse on rate**: a week-offline phone legitimately delivers a week of writes at once. Throttle by **delaying judgment** (park), not by refusing, and never key on author-chosen time (invariant 8) |
| 16 | **Caching** | `CacheInterceptor` keys by URL, `GET` only, no user in the key (§13) | §10 reads are local | **adapt** for `.server`-only queries only: key = `(principal, partition, procedure, input hash, checkpoint n)`. The checkpoint number is a free, correct invalidation key. Never URL-only |
| 17 | **Health and readiness** | Terminus: 503 when any indicator is down; `gracefulShutdownTimeoutMs` flips to `shutting_down` before close (§13) | §18 device `$status`; nothing server-side | **steal**: `server.health()` (or a route on `server.fetch`) reporting database, checkpoint lag, park depth, outbox backlog, oldest unjudged event age; readiness fails first on SIGTERM |
| 18 | **Graceful shutdown** | prepareClose (503) → destroy → beforeShutdown → dispose → shutdown, once (§2.3) | §20 `stop()` | **steal the order** for `stop()`: stop accepting HTTP and new links → finish in-flight judgments → emit and fsync a final checkpoint → drain or hand off outbox dispatch → close custody sockets → dispose `context`. Document it |
| 19 | **Config and secrets** | `ConfigModule` validates env with Standard Schema at boot (§12) | §20 reads `process.env.ISSUER_SEED!` | **skip** as a syncmesh feature (app concern). One small steal for docs: validate the seeds at boot with the same schema library instead of `!` |
| 20 | **OpenAPI** | DTO classes + decorators or a TS compiler plugin; also Standard Schema (§16) | §9.4 `server.openapi()` / `contractJson` from prefix data (shipped) | **EC already better**: the prefix is pure data, so no decorators or compiler plugin |
| 21 | **API versioning** | URI/header/media-type versions dispatch to side-by-side handlers (§16) | §30.3 #9 procedure version in the core; old handler versions kept for a window | **adapt**: dispatch the replay by the event's procedure version the way Nest's version filter dispatches by request version: the router keeps `{ [versionHash]: leaf }` for a deprecation window. Nest proves "old and new handlers side by side" is a workable API |
| 22 | **CSRF / CORS** | `enableCors`; `enableCsrfProtection` via `Sec-Fetch-Site`, fails closed (§16) | none (§20 `caller` reads cookie sessions via Better Auth) | **steal** for the HTTP door: when `caller` reads a cookie session, reject cross-site unsafe methods by `Sec-Fetch-Site` / `Origin` before `caller` runs. Mesh links are signed and unaffected |
| 23 | **Live server-only queries** | `@Sse()` with an abort signal per request (§10) | §28 item 11 "live updates for server-only queries" | **adapt**: an SSE response on `server.fetch` for `.server`-last GET procedures, re-run per checkpoint that touches the partition, aborted on disconnect |
| 24 | **Observability** | `Logger` with JSON; no tracing or request ids in core (§15); BullMQ telemetry | `onTelemetry` (shipped); `REQUEST_ID_HEADER` (shipped); OTel metrics §30.3 #10 | **steal**: carry the `eventId` as the correlation id into every effect, queue job and log line, so "this email came from that offline write" is one lookup |
| 25 | **Testing with fakes** | `overrideProvider(token).useValue(fake)` (§18) | §22 `@syncmesh/testing` `testMesh` | **steal**: `testMesh({ context: { mailer: fakeMailer } })` falls out of a plain `context` object; add `drainEffects()` and `failNextEffect()` to the mock authority, next to `refuseNext` |
| 26 | **Microservices / hybrid app** | one process on HTTP + transports; RMQ `noAck` true by default (at-most-once) (§7) | shipped `custody` (authority + relay in one `fetch`); NATS/Redis fan-out §30.3 #5 | **skip**; EC's custody already is the hybrid app. Caution from Nest's default: a fan-out adapter must ack after the event is stored, not on receipt |
| 27 | **WebSocket gateways** | per-message handlers with guards (§10) | mesh transports, presence (§18–19) | **skip**: the mesh replaces them |
| 28 | **Identity** | Passport strategies → `request.user` (§4) | §7.2 Better Auth, `caller` | **skip**: EC's on-ramp plus device keys covers it |
| 29 | **Files** | Multer + magic-number type check (§9) | §19 blobs | **adapt, small**: blob `put` has no content-type or size check per use; a `.server` guard on the procedure that references a blob can check its magic number at the authority |

### 21.3 Side effects after acceptance: how the Nest patterns change

| Nest pattern | Why it breaks on the mesh | What it becomes |
|---|---|---|
| `await this.queue.add("mail", data)` inside a controller | there is no single call: the write lands on a device, is judged later, maybe several times (§21.1 facts 1–3) | `after(api.mail.sendInvoice, { invoiceId })` inside a `.server` step or the replay. Buffered per judging attempt; only the attempt whose transaction commits writes its outbox rows |
| `jobId: \`invoice:${id}\`` for idempotency | BullMQ forgets the id after `removeOnComplete`; a re-judged event re-enqueues | outbox row id = `(eventId, n)`, unique in Postgres; the dispatcher may use it as the BullMQ `jobId` too, but correctness rests on the row |
| `this.eventBus.publish(new InvoiceCreated())` | in memory, errors swallowed by default (`cqrs:src/event-bus.ts:255-275`), fires before durability | no bus. Effects are listed per procedure with `after`; cross-cutting consumers (audit, analytics) read the **checkpoint stream** by checkpoint number like a log offset |
| `AggregateRoot.apply()` then `commit()` after save | this one is right: publish after persistence | it **is** `after`: record during judging, publish after the checkpoint |
| `@OnEvent("invoice.created")` email listener | fires in process on emit; lost on crash | an effect procedure; retried with backoff; failed effects visible (§21.2 #12) |
| `@Cron(...)` sweep | every instance fires (§6.1) | `.server`-only procedure called with a tick request id (§21.2 #13) |
| Saga: `events$ → command` | in memory, lost on crash | chained effects, each keyed `(eventId, n)`; the second step's write is an authority event in its own partition |
| `ThrottlerGuard` on POST | refusing an offline backlog loses real work | park-and-delay for mesh writes; refuse only for online `.server`-last calls |
| Email from a guard that later passes | the guard runs before replay (§21.1 fact 2) | never send from a guard; a guard only throws declared errors |

**What an effect sees.** It runs with the **authority's** effects of the write: on `corrected` the
row the author proposed is not the row that was kept, so the effect gets the replay's result, not
the event's input. Its input is captured when `after` is called, validated by the effect
procedure's own `.input` schema, and stored in the outbox row.

**When it fires.** Default: after the checkpoint covering the verdict is fsynced (EC §13.7). Cost:
up to `checkpointEvery` (5 s, EC §20) of latency. The cheaper alternative, firing on the verdict's
COMMIT, accepts the restore-from-backup window in §21.1 fact 4; that should be an explicit opt-in.

**Refused writes** produce no effects, by construction: the outbox rows were in the transaction
that wrote the refusal, and `after` calls made before a refusal are discarded with that attempt.
Device-side reactions to a refusal stay where EC puts them: `onOverruled` (§11.3) and `.client`.

### 21.4 Mapping Nest's DI and pipeline onto `procedure()` and `createServer`, without decorators or classes

| Nest | syncmesh shape | Notes |
|---|---|---|
| singleton providers in modules | `createServer({ context: { billing, mailer, queue } })` ★ (EC §28 item 11), typed into every `.server` step as `ctx.context` | built by the app before `createServer` (top-level `await`), so "init" is ordinary code, not `onModuleInit` |
| `onApplicationShutdown` | `server.stop()` awaits `context[k][Symbol.asyncDispose]?.()` in reverse key order | Nest's reverse-distance order, without hook interfaces |
| `@Inject(REQUEST)` | `principal`, `request?`, `db` already in the step context (EC §9.5) | `request` is absent for events from relays and peers; code must not branch on the door to decide a verdict, or HTTP and mesh writes get different judgments |
| global middleware (`app.use`) | `caller` on `createServer` for the HTTP door (EC §20); the ladder for the mesh doors (EC §12) | Nest middleware is HTTP-only; syncmesh has several doors, so per-door work stays in `caller` and the ladder |
| interceptors | `.use(mw)` ★ with `.client` / `.server` halves (EC §28 item 11), each `({ ctx, next }) => next({ context: extra })` like oRPC | the device half wraps `.handler` and must be deterministic (it runs before the signed event is made); the server half wraps guard + replay and may be impure (timing, logging) |
| guards | `.server(guard)` before `.handler`, plus `permissions` | already EC (§9.2, §8) |
| pipes | `.input(schema)` | already EC; determinism note in §21.2 #7 |
| exception filters | `.errors({ … })` declared errors → `refused` with the typed error; HTTP door maps them to statuses (oRPC) | add the undeclared-throw rule from §21.2 #8 |
| `@Processor` + `queue.add` | effect procedures (`.server` last) + `after(leaf, input)` ★ | jobs are procedures; no second job API |
| `Test.overrideProvider` | `testMesh({ context: { … } })` ★ | a plain object is the override |

The context **type** has to reach `.server` steps written in files that never see `createServer`.
Two ways that keep `procedure()` as it is:

```ts
// (a) declaration merging, as TanStack Router's `Register` does — no change at call sites
declare module "@syncmesh/orpc" {
  interface Register { context: { billing: Billing; mailer: Mailer } }
}

// (b) oRPC's own shape — what shipped `withMesh` already uses (`os.$context<CallerContext>()`)
//     — at the cost of a typed base builder per app
```

How it reads, using EC §9.3's `create` (★ marks the proposed additions: `context`, `after`):

```ts
// procedures/invoices.ts
import { createInvoice, sendInvoiceEmail } from "../contract/invoices.js";
import { invoice } from "../db/tables.js";

export const sendEmail = sendInvoiceEmail
  .server(async ({ input, context: { mailer } }) => {         // an effect: a .server-only procedure
    await mailer.send({ template: "invoice", invoiceId: input.invoiceId });
  });

export const create = createInvoice
  .server(async ({ input, db, errors, context: { billing } }) => {
    if (input.amountCents > await billing.creditLimit(db, input.customerId)) throw errors.CREDIT_LIMIT();
  })
  .handler(async ({ input, db, id, now, principal, after }) => {
    const invoiceId = id();
    await db.insert(invoice).values({ id: invoiceId, customerId: input.customerId,
      amountCents: input.amountCents, createdBy: principal.account, createdAt: now, status: "draft" });
    after(sendEmail, { invoiceId });   // ★ a no-op on the device; recorded in the outbox by the replay
  });
```

```ts
// server.ts — EC §20, plus the one ★ option
export const server = await createServer({
  schema, procedures: router, identity: authority, storage, trust, caller,
  context: { billing: createBilling(db), mailer: resendMailer(process.env.RESEND_KEY!) },   // ★
  checkpointEvery: Temporal.Duration.from({ seconds: 5 }),
});
```

Open question this raises (for EC §31, not decided here): `after` inside `.handler` is the natural
place, because the replay is what decides, but `.handler` is device code; `after` there must be a
typed no-op on the device and the effect leaf must never be bundled into the device (the
`@syncmesh/vite` split, EC §9.6, would treat `after`'s first argument as server-only). The
alternative, `after` only inside `.server`, runs before the replay and needs the guard to know the
replay's result, which it can't.

### 21.5 What EC already does better than NestJS

- **One chain shows where code runs** (EC §4). In Nest the order of guard, interceptor, pipe and
  filter depends on where each was bound (global, class, method) and is read off decorators across
  files (`nest:packages/core/helpers/context-creator.ts:16-41`); here it is the chain, top to bottom.
- **Typed, declared errors per procedure** (`.errors`) versus `instanceof` catching in filters.
- **Authorization that works offline and is signed.** Guards need the server; `permissions` run on
  every peer and the authority's verdict is in a signed checkpoint.
- **Idempotent server calls by request id are built in** (`main:packages/orpc/src/idempotency.ts`);
  Nest has nothing equivalent for HTTP.
- **OpenAPI from data, not decorators or a compiler plugin.**
- **One server is authority and relay** (`custody`), where Nest needs a hybrid app and a broker.
- **No reflection, no class graph, no scope bubbling.** Nest's request scope silently turns a
  singleton controller into a per-request one when any dependency is request-scoped
  (`instance-wrapper.ts:329-349`); a plain step context can't do that.

### 21.6 Not verified

- `@nestjs/typeorm`, `@nestjs/graphql`, `@nestjs/cli`, `@nestjs-modules/mailer`, `nestjs-cls`,
  CASL, and BullMQ Pro groups were not cloned; statements about them are marked UNVERIFIED above.
- The legacy `@nestjs/bull` package (Bull, not BullMQ) in `nbull:packages/bull` was not read.
- Kafka and gRPC transport delivery semantics were not traced; only RabbitMQ's ack default was.
- Nothing here was run; all behavior is read from source.
