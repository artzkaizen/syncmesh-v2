# Encore (Encore.ts): backend dossier

**Platform.** Encore, an open-source backend framework with "infrastructure from code": you
declare APIs, databases, topics, buckets, caches, cron jobs and secrets as plain TypeScript
values, and a static analyser reads them to provision infrastructure, wire services and
generate clients. This dossier covers Encore.ts (the TypeScript SDK on a Rust runtime). The Go
SDK is mentioned only where it has something the TS SDK lacks.

| Tag | Repo | Commit | Clone | Version |
|---|---|---|---|---|
| `enc:` | https://github.com/encoredev/encore | `95da45834d94b5406538b1935a6229d68362a4a2` (2026-10-05, after tag `v1.58.6` = `9545697`) | `/tmp/encore-20261006` | `encore.dev` npm 1.58.6 (the in-repo `package.json` says `0.0.0-devel`, set at publish); `encore-runtime-core` and `encore-tsparser` crates `0.1.0` |
| `infra:` | https://github.com/encoredev/infra (`x.encore.dev/infra`) | `d9357776e109ba39f370d7c9ff8ff78e698eab92` | `/tmp/encoreinfra-20261006` | Go only: the transactional outbox |

Paths below are relative to the clone root named by the tag. "The SDK" means
`enc:runtimes/js/encore.dev/`; "core" means `enc:runtimes/core/src/`; "napi" means
`enc:runtimes/js/src/`.

---

## 1. What it is and its processes

**A framework plus a toolchain plus an optional cloud.** Four pieces live in `enc:`:

| Piece | Language | What it does | Where |
|---|---|---|---|
| SDK `encore.dev` | TS | the API you write against: `api`, `Topic`, `SQLDatabase`, `Bucket`, `secret` … Nearly every declaration is an identity function or a thin class over the runtime | `runtimes/js/encore.dev/` |
| runtime | Rust (`encore-runtime-core`), loaded into Node through napi (`encore-runtime.node`) | HTTP server (axum), API gateway (pingora), request decoding and validation, auth, pub/sub, SQL pool, object storage, cache, tracing, logging, metrics, graceful shutdown | `runtimes/core/src/`, bridge `runtimes/js/src/` |
| parser and builder | Rust (`tsparser-encore`) | reads the TS source, finds every resource and which service uses it, emits protobuf metadata, generates `encore.gen/` (entrypoints, `~encore/clients`, `~encore/auth`), bundles with esbuild | `tsparser/` |
| CLI and daemon | Go (`encore`, `encored`) | local dev (`encore run`), local infrastructure, dev dashboard backend, trace store, client generation, `encore test`, `encore build docker` | `cli/`, `pkg/`, `v2/tsbuilder/` |

Encore Cloud (provisioning AWS/GCP from the metadata, preview environments, the hosted dashboard
UI, secret storage) is **not** in the repo; the CLI only calls its API
(`cli/cmd/encore/deploy.go:53`, `cli/daemon/secret/secret.go:163`).

**Processes in production.** One Node process per deployable unit runs the generated entrypoint
`encore.gen/internal/entrypoints/combined/main.ts` (all services and the gateway) or one entrypoint
per service and per gateway (`tsparser/src/builder/codegen.rs:157-268`, `:390-537`). The entrypoint
calls `registerHandlers(handlers); await run(import.meta.url)`
(`tsparser/src/builder/templates/entrypoints/services/main.handlebars:6-40`). `run()` hands control
to the Rust runtime and blocks on `runtime.RT.runForever()`; extra JS worker threads are started
when the runtime asks for them (`runtimes/js/encore.dev/internal/appinit/mod.ts:33-92`).
`encore build docker` packs either one process or several under a small supervisor binary
(`pkg/dockerbuild/spec.go:273`, `:334-335`).

**How the pieces talk.**
- Client → **gateway** (pingora inside the runtime): healthz, CORS preflight, routing, the auth
  handler, signed internal headers (`core:api/gateway/mod.rs:191-230`, `:470-531`).
- Gateway → **service** over HTTP with `x-encore-meta-*` headers signed per call
  (`core:api/reqauth/svcauth.rs:120-142`).
- Service → service: `~encore/clients` calls go through the runtime's `apiCall`
  (`runtimes/js/encore.dev/internal/api/mod.ts:5-27`), which carries the caller's trace and auth
  data. **It is always an HTTP request**, even to a service in the same process: hosted services
  are mapped to the process's own loopback address (`core:api/call.rs:67-80`) and the call is
  `http_client.execute(req)` through reqwest (`call.rs:181-208`). No in-process shortcut.
- One process holds two servers: pingora (the gateway) on `ENCORE_LISTEN_ADDR`, then `PORT`, then
  `0.0.0.0:8080`, and axum (the API server) on a random loopback port; without a gateway, axum
  takes the public address (`core:api/manager.rs:66-85`, `:517-525`). JS handlers are napi
  thread-safe functions registered after start; until then a route answers 404 "no handler
  registered for endpoint" (`core:api/server.rs:89-187`, `:334-344`; `napi:api.rs:42-52`).
- Runtime → infrastructure: Postgres (through a pool), pub/sub provider, Redis, GCS/S3, all from a
  runtime config injected as env vars (`cli/daemon/run/runtime_config2.go:38-44`).
- Runtime → trace collector: the daemon locally (`http://localhost:<port>/trace`,
  `cli/daemon/run/manager.go:224`), Encore Cloud in production.

**Local dev** (`encore run`): the CLI talks gRPC over a Unix socket to the daemon
(`cli/cmd/encore/run.go:127-141`; socket at `cli/cmd/encore/cmdutil/daemon.go:113`), starting it
if needed (`:132`). The daemon opens the dashboard (9400), DB proxy (9500), runtime/trace ingest
(9600), pprof (9700), object storage (9800) and MCP (9900) listeners
(`cli/cmd/encore/daemon/daemon.go:129-135`), keeps state in SQLite `encore.db` (`:363-390`), and per
run: parse → start required infra → compile and fetch secrets in parallel → start the process group
(`cli/daemon/run/run.go:361-544`). The daemon itself owns `:4000` and reverse-proxies to the app
(`run.go:322`, `run/http.go:16`). File changes (`.ts`, `.sql`) rebuild and swap the process group
(`run.go:279-280`, `:524-527`; `run/watch.go:71-72`).

## 2. Programming model

### 2.1 Declaring a service and an endpoint

A **service** is a directory with an `encore.service.ts` whose default export is a `Service`:

```ts
// service1/encore.service.ts
import { Service } from "encore.dev/service";
import { middleware } from "encore.dev/api";
const dataEnricher = middleware(async (req, next) => {
  req.data.customMsg = "Hello from middleware!";
  const resp = await next(req);
  resp.status = 201;
  resp.header.add("x-test-header", "hello");
  return resp;
});
export default new Service("service1", {
  middlewares: [middleware({ target: { tags: ["mwtest"] } }, dataEnricher)]
});
```

(`enc:e2e-tests/testdata/tsapp/service1/encore.service.ts:1-19`). An **endpoint** is an exported
`api(options, handler)`:

```ts
import { api } from "encore.dev/api";
import { service2 } from "~encore/clients";
export const hello = api(
  { expose: true, method: "GET", path: "/hello/:name" },
  async ({ name }: { name: string }): Promise<{ message: string }> => {
    return { message: `Hello ${name}` };
  }
);
```

(`enc:e2e-tests/testdata/tsapp/service1/api.ts:1-11`). Another service calls it as a typed function:
`await service2.greet({ name: req.name, style: req.style || "formal" })` (`api.ts:40-43`).

**`api()` does nothing at runtime.** It returns the handler unchanged:

```ts
export function api(options: APIOptions, fn: any): typeof fn {
  return fn;
}
```

(`runtimes/js/encore.dev/api/mod.ts:172-174`). So do `api.raw` (`:178-180`), `api.streamIn`,
`streamOut`, `streamInOut` (`:216-261`), `authHandler` (`auth/mod.ts:8-15`) and `CronJob` (a class
that only stores its arguments, `cron/mod.ts:5-12`). Everything they mean (route, method,
exposure, auth, body limit, request schema, validation, which service owns them) comes from the
**static analyser**, not from executing the call.

`APIOptions` (`api/mod.ts:59-111`): `method` (one, a list or `"*"`), `path` (`:id`, `*rest`;
default `/<service>.<endpoint>`), `expose` (default false), `auth` (default false), `bodyLimit`
(default 2 MiB, `null` = unlimited), `tags`, `sensitive` (redact payloads and headers from traces).

**Request and response types** are plain TS interfaces on the handler. Fields become path
params, `Header<"X-Name">`, `Query<…>`, `Cookie<…>`, or body (POST/PUT/PATCH) / query string (GET)
(`enc:tsparser/src/parser/resources/apis/encoding.rs:382-530`). Validation is written in the type:
`number & Min<3>`, `string & MaxLen<64> & IsEmail` (`runtimes/js/encore.dev/validate/mod.ts:3-51`,
types with a phantom symbol key). The parser turns them into a schema with validation rules
(`enc:tsparser/src/parser/types/type_resolve.rs:2563-2663`; `legacymeta/schema.rs:187-193`) and the
Rust runtime enforces them before your code runs (`core:api/jsonschema/validation.rs:73-80`). Raw
endpoints get Node `IncomingMessage`/`ServerResponse` (`api/mod.ts:176-180`).

### 2.2 Infrastructure from code: how it actually works

This is Encore's core idea, and it's the closest thing in any backend to syncmesh's planned
`@syncmesh/vite` plugin (EC §9.6). The pipeline:

| Step | What happens | Code |
|---|---|---|
| 1. prepare | the Go CLI spawns `tsparser-encore`, a stdin/stdout state machine with commands `prepare \| parse \| gen-user-facing \| compile \| test`; order is enforced (`parse` once, `compile` only after `parse`) | `enc:tsparser/src/bin/tsparser-encore.rs:42-132`, `:240-280`; Go side `v2/tsbuilder/tsbuilder.go:99-209` |
| 2. walk | every `.ts` file except `node_modules`, `encore.gen`, `__tests__`, `*.test.ts`, `*.spec.ts`; `encore.service.ts` sorted first in each directory | `parser/parser.rs:36-43`, `:159-244` |
| 3. pick parsers by import | for each module, only resource parsers whose package (`encore.dev/pubsub`, `encore.dev/storage/sqldb` …) the module imports are run | `parser/resourceparser/resource_parser.rs:63-85`; registry `parser/resources/mod.rs:82-99` |
| 4. find declarations | a resource is a **named import** of a tracked `(module, export)` pair, e.g. `("encore.dev/pubsub", "Topic")`, used as `new Topic<Msg>("name", {…})`. Aliased imports work; default and namespace imports don't (`// TODO check for module_ids`) | `parser/resources/parseutil.rs:392-497`; topic example `infra/pubsub_topic.rs:61-97` |
| 5. read literals | the name must be a string literal (`"expected string literal"`) and the config an object literal parsed by a derive macro: no spread, no shorthand, no unknown keys, required keys enforced; integer config may use constant arithmetic (`10 * 1024 * 1024`) | `parseutil.rs:280-294`; `tsparser/litparser/src/lib.rs:92-325`; `tsparser/litparser-derive/src/lib.rs:106-231` |
| 6. bind | each declaration is bound to the variable it's assigned to (destructuring rejected); `X.named("n")` makes a reference bind resolved by name later | `parseutil.rs:297-320`, `:218-277`; `parser/parser.rs:427-482` |
| 7. find services | `new Service("n")` in `encore.service.ts` (must be `export default`, one per module, unbound) is a strong root; directories holding endpoints, subscriptions, gateways or auth handlers are weak roots merged into the enclosing service; nested services are an error | `parser/resources/apis/service.rs:35-125`; `parser/service_discovery.rs:43-153` |
| 8. inject `~encore/clients` | one virtual `ServiceClient` resource per service in module `encore.gen/clients` | `parser/module_loader.rs:142-146`, `:270-280`; `parser/parser.rs:392-424` |
| 9. **usage analysis** | every reference to a bound resource, across imports, is classified as method call, tagged template, field access, call, argument or constructor argument, then interpreted per resource kind | `parser/usageparser/mod.rs:141-311`, `:361-504` |
| 10. attribute to services | each usage's file path is matched to a service root; the result is per-service lists of databases, buckets (with an operation set), topic publishers, RPC calls, secrets, metrics, cache clusters | `legacymeta/mod.rs:607-790`, `service_for_range` `:927-936` |
| 11. validate | duplicate endpoint names, conflicting paths (a `matchit` router per method), duplicate topics, subscriptions, cron ids, buckets, caches, databases, metrics, more than one auth handler | `enc:tsparser/src/app/mod.rs:94-435` |
| 12. emit metadata | protobuf `meta.v1.Data`: services, endpoints with schemas, auth handler, cron jobs, topics with publishers and subscriptions, databases with migrations, buckets, caches, metrics, gateways | `proto/encore/parser/meta/v1/meta.proto:10-27`; `legacymeta/mod.rs:1083-1103` |
| 13. generate | `encore.gen/`: per-service and combined entrypoints that import every endpoint and subscription module and register handlers with their middleware; `~encore/clients`; `~encore/auth` | `builder/codegen.rs:60-637` |
| 14. bundle | esbuild via `tsbundler-encore` on the combined entrypoint; run with `node --enable-source-maps` or `bun run` | `builder/compile.rs:55-125`; `builder/transpiler.rs:67-143` |

**What usage analysis decides, per resource:**

| Resource | Usage it recognises | Becomes | Code |
|---|---|---|---|
| `Topic` | `.publish(…)`; `.ref<Publisher<T>>()` | the service is a **publisher** of the topic. Subscriptions are not usages; they belong to the service whose directory holds them | `infra/pubsub_topic.rs:142-269`; `legacymeta/mod.rs:614-637`, `:846-858` |
| `Bucket` | `list`, `exists`/`attrs`, `upload`, `signedUploadUrl`, `signedDownloadUrl`, `download`, `remove`, `publicUrl` (error on a non-public bucket); `.ref<Uploader & Lister …>()` | a per-service **operation set** | `infra/objects.rs:109-252`; `legacymeta/mod.rs:650-684` |
| `SQLDatabase` | tagged templates `` query`…` `` etc. are rebuilt with `$1…` and **parsed with `pg_query`** (`"invalid database query: …"`); `raw*` string forms too | the service **accesses** the database | `infra/sqldb.rs:465-546` |
| `~encore/clients` | `svc.endpoint(…)`, `svc.ref()` | an **RPC call edge** from service to service | `apis/service_client.rs:11-42`; `legacymeta/mod.rs:720-752` |
| `secret("N")` | the declaration itself | the secret is loaded only into the services whose files declare it | `legacymeta/mod.rs:288-305` |

**Errors it produces** (all compile-time): `"cannot determine which service is accessing this
topic"`, `"… this bucket"`, `"unsupported bucket operation"`, `"invalid use of database
resource"`, `"invalid service client usage"`, `"secrets must be loaded from within services"`,
`"secrets must be defined globally"` (`infra/secret.rs:87-94`), `"service declarations are only
allowed in encore.service.ts"` (`apis/service.rs:55-62`), `"API endpoint must be bound to an
exported variable"` (`apis/api.rs:574-578`; it checks for a variable, not for `export`).

**Where it is weaker than it looks** (read from code):
- **No top-level rule** except for secrets. A `new Topic()` inside a function is still registered;
  its bind just doesn't resolve, so dependents fail later with indirect errors
  (`parseutil.rs:449-451`; `parser/types/object.rs:814-839`).
- **No ownership rule.** Any service may use any database or bucket
  (`legacymeta/mod.rs:638-648`).
- **A silent drop:** a database used outside a service builds a `ParseError` and never reports it
  (`legacymeta/mod.rs:638-644`; `parse_err` only constructs, `litparser/src/lib.rs:60-74`).
- **Middleware is not analysed.** `new Service(…, { middlewares })` is parsed as an opaque
  expression; metadata always has `middleware: vec![]` (`legacymeta/mod.rs:1094`). The generated
  entrypoint reads `…_service.default.cfg.middlewares || []` at runtime
  (`builder/templates/entrypoints/services/main.handlebars:33`).
- **Namespace imports** (`import * as ps from "encore.dev/pubsub"`) are not tracked
  (`parseutil.rs:447`, `:480`).

**The generated client type is the handler's type.** `endpoints.d.ts` declares
`type X_Type = WithCallOpts<typeof X_handler>`, and `endpoints.js` calls
`apiCall("<svc>", "<name>", params, opts)` (`builder/templates/catalog/clients/endpoints_d_ts.handlebars:36-100`;
`endpoints_js.handlebars:1-48`). In tests (`NODE_ENV === "test"`), the client imports
`endpoints_testing.js`, which loads the real handler and its service's middleware in-process
(`endpoints_testing_js.handlebars:10-32`).

### 2.3 Context

No dependency injection. Context is ambient, held in `AsyncLocalStorage`:
`setCurrentRequest` / `getCurrentRequest` (`runtimes/js/encore.dev/internal/reqtrack/mod.ts:4-12`).
Every SDK call (`query`, `publish`, `upload`, `apiCall`) passes `getCurrentRequest()` to the runtime
as the trace `source` (e.g. `storage/sqldb/database.ts:75-76`, `pubsub/topic.ts:25-28`).
User-facing accessors:
- `currentRequest()`: an `APICallMeta` (service, endpoint, method, path, path params, headers,
  parsed payload, `middlewareData`) or a `PubSubMessageMeta` (topic, subscription, message id,
  `deliveryAttempt`), plus trace ids (`req_meta.ts:33-204`).
- `appMeta()`: app id, API base URL, environment name/type/cloud, build revision, deploy id and
  hosted services (`app_meta.ts:4-124`).
- `getAuthData()` from `~encore/auth` (§4).

### 2.4 Middleware, and the exact order of a request

`middleware(fn)` or `middleware({ target }, fn)`; `target` filters by `expose`, `auth`, `isRaw`,
`isStream` and `tags` (OR over tags) (`api/mod.ts:336-370`, `:522-545`). Middleware is attached
**per service** in `new Service(name, { middlewares })` (`service/mod.ts:12-24`). There is no
global middleware and no per-endpoint middleware other than via tags. A middleware gets a
`MiddlewareRequest` (`requestMeta`, `stream`, `rawRequest`, `rawResponse`, `data`) and `next`, and
returns a `HandlerResponse` whose `header.set/add` and `status` it may change
(`api/mod.ts:372-516`). `req.data` reaches the handler as `currentRequest().middlewareData`
(`internal/appinit/mod.ts:123-127`).

Order for one exposed, typed request:

| # | Step | Where | Code |
|---|---|---|---|
| 1 | `/__encore/healthz` answered | gateway | `core:api/gateway/mod.rs:199-216` |
| 2 | CORS preflight (`OPTIONS`) answered | gateway | `gateway/mod.rs:218-227` |
| 3 | route to the upstream service (pub/sub push routing included) | gateway | `gateway/mod.rs:232-…` |
| 4 | **auth handler** runs if auth params are present; result written to signed meta headers; `auth: true` routes fail here | gateway | `gateway/mod.rs:504-531`; `core:api/auth/mod.rs:109-117` |
| 5 | body limit wraps the body | service | `core:api/endpoint.rs:643-650` |
| 6 | platform seal and signed caller meta verified (`CallMeta::parse_with_caller`) | service | `endpoint.rs:652-662` |
| 7 | **request decoded and validated** against the schema (path, query, headers, cookies, body) | service | `endpoint.rs:664-673` |
| 8 | trace sampling decided (cron-triggered calls are always traced) | service | `endpoint.rs:686-698` |
| 9 | not exposed and not an internal caller → `404`; `auth: true` without a user → `401` | service | `endpoint.rs:770-787` |
| 10 | "starting request" log, trace span start | service | `endpoint.rs:790-793` |
| 11 | JS: `setCurrentRequest`, then the **middleware chain** in declaration order, filtered by target | Node | `runtimes/js/encore.dev/internal/appinit/mod.ts:108-159`, `:240-262` |
| 12 | handler | Node | `appinit/mod.ts:252-257` |
| 13 | response encoded with the status from `HttpStatus` field or middleware, extra headers applied; thrown errors coerced to `APIError` (§14) | service | `endpoint.rs:813-838`; `runtimes/js/src/error.rs:5-92` |
| 14 | "request failed" / "request completed" logs, span end, `requests_total` metric | service | `endpoint.rs:841-…` |

So validation runs **before** middleware, and the auth handler runs **before** both, at the
gateway. A client disconnect doesn't cancel the handler; a guard keeps it running to record the
span (`endpoint.rs:795-810`).

There are no guards, interceptors or pipes beyond this. Service-level lifecycle hooks
(init/shutdown) don't exist in TS (the runtime notes that the proto's `shutdown_hooks` are
ignored, `core:shutdown.rs:40-44`).

## 3. Data

**Declaring a database** provisions it (locally: a database in a Docker Postgres cluster; in
cloud: per Encore Cloud, **UNVERIFIED**):

```ts
import { SQLDatabase } from "encore.dev/storage/sqldb";
const db = new SQLDatabase("todo", { migrations: "./migrations" });
const row = await db.queryRow`SELECT id FROM users WHERE email = ${email}`;
```

**Access.** Tagged-template queries become `$1, $2 …` parameters (`storage/sqldb/database.ts:399-416`).
`query` streams rows as an async generator; `queryAll`, `queryRow`, `exec` and the `raw*`
variants take a string plus parameters (`database.ts:69-263`). The parser checks every literal
query with `pg_query` at build time (`enc:tsparser/src/parser/resources/infra/sqldb.rs:486-546`).
`db.connectionString` gives a URL for an ORM (`database.ts:291-293`): it points at an
**in-process Postgres proxy** on `127.0.0.1:0` that trusts any client and forwards with the real
credentials and TLS (`core:sqldb/manager.rs:31-35`, `:230-330`). The native pool is bb8 +
tokio-postgres, max 30 connections by default (`core:sqldb/client.rs:128-150`).
`SQLDatabase.named("x")` references a database another service declared
(`database.ts:284-286`).

**Transactions.**

```ts
await using tx = await db.begin();
await tx.exec`INSERT INTO ...`;
await tx.commit();
```

`Transaction` implements `AsyncDisposable` and rolls back if neither `commit` nor `rollback` ran
(`database.ts:348-379`). The runtime sends plain `BEGIN`/`COMMIT`/`ROLLBACK`; no isolation level
option, no savepoints (`core:sqldb/transaction.rs:22-76`). `acquire()` pins one connection
(`database.ts:301-304`). **A `Topic.publish` inside a transaction is not part of it**: publish has
no transaction parameter (`pubsub/topic.ts:25-28`).

**Migrations.**

| Aspect | Behaviour | Code |
|---|---|---|
| Written as | `migrations/<N>_<name>.up.sql`, regex `^(\d+)_([^.]+)\.(up\|down).sql$`; only `up` files are kept | `enc:tsparser/src/parser/resources/infra/sqldb.rs:235-259` |
| Other tools | `migrations: { path, source: "prisma" \| "drizzle" \| "drizzle/v1" }` reads those tools' layouts; Prisma and drizzle/v1 switch to non-sequential mode | `sqldb.rs:55-93`, `:151-154`, `:279-431`; SDK `storage/sqldb/database.ts:8-17` |
| Read when | at parse time; files are validated and listed in metadata | `sqldb.rs:432-453` |
| Ordered by | the number prefix, duplicates rejected (sequential mode); a set of applied versions (non-sequential) | `sqldb.rs:451`; `enc:cli/daemon/sqldb/migrate.go:205-347` |
| Run by | golang-migrate over a metadata-backed source, as the `encore-migrator` role (falling back to admin, then superuser), during `encore run` startup | `migrate.go:105-111`; `cli/daemon/sqldb/db.go:29-34`; `cli/daemon/run/infra/infra.go:248-249` |
| Marked done | the `schema_migrations` upsert is appended **to the migration's own SQL**, so success and the mark commit together | `migrate.go:123-131` |
| Rollback | **none**: `ReadDown` returns `os.ErrNotExist`; no down command | `migrate.go:165-166` |
| Dirty state | forced back to the previous version and retried ("safe since all migrations run inside transactions") | `cli/daemon/sqldb/db.go:366-411` |
| In production | on Encore Cloud: **UNVERIFIED** (not in the repo). Self-hosted: nothing runs them; a grep for `migrat` in `runtimes/core/src`, `supervisor/` and `pkg/dockerbuild/` finds no runner, so you apply them yourself | — |
| Live reload | the cluster is set up once per `encore run`; I found no second caller of `SetupAndMigrate`, so a new migration may need a restart (inferred from `infra.go:98`) |

**Seeds.** None (no seed, dump or import code under `cli/`).

**Branching and preview databases.**
- **Namespaces** (`encore namespace create|switch|delete`, `encore run -n`) give each namespace its
  own Postgres container and volume, keyed `<nsID>-<type>`
  (`cli/daemon/namespace/namespace.go:58-286`; `cli/daemon/sqldb/manager.go:60-61`;
  `cli/daemon/sqldb/docker/docker.go:336-403`). Creating one copies **no data**; it's an empty
  database migrated from scratch.
- **Shadow cluster** for drift detection: migrations are deliberately not applied
  (`cli/cmd/encore/db.go:93`; `cli/daemon/sqldb/db.go:264-266`).
- `encore db reset <db|--all> [--test|--shadow]` drops, recreates and migrates
  (`cli/daemon/db.go:368`; `cluster.go:327-361`).
- Preview databases per pull request are an Encore Cloud feature; only the environment type
  `ephemeral` and `PreviewEnv(pr)` in generated clients are visible here
  (`runtimes/js/encore.dev/app_meta.ts:53-61`; `pkg/clientgen/typescript.go:1113-1114`).

**Database functions and triggers.** Nothing specific: write them in migration SQL.

## 4. Identity

**Encore has no identity product.** No sign-in methods, no password, OAuth, magic link, OTP,
passkeys, anonymous users, SSO, MFA, sessions, refresh, revocation, API keys, impersonation or
user admin API exist in `enc:` (grep of `runtimes/`, `tsparser/` for any of these finds only the
auth-handler plumbing below). You bring your own provider (Clerk, Auth0, Better Auth, JWT
verification) and call it from one **auth handler**.

**The auth handler** turns request parameters into auth data:

```ts
import { Header, Gateway, APIError } from "encore.dev/api";
import { authHandler } from "encore.dev/auth";

interface AuthParams { authorization: Header<"Authorization"> }
interface AuthData { userID: string; role: string }

export const auth = authHandler<AuthParams, AuthData>(async (params) => {
  const user = await verify(params.authorization);           // your provider
  if (!user) throw APIError.unauthenticated("bad token");
  return { userID: user.id, role: user.role };
});
export const gateway = new Gateway({ authHandler: auth });
```

- `authHandler` is the identity function with a brand: `return fn as any`
  (`enc:runtimes/js/encore.dev/auth/mod.ts:8-15`). `AuthData` must extend `{ userID: string }`
  (`auth/mod.ts:3`).
- `new Gateway({ authHandler })` registers it with the runtime (`api/gateway.ts:10-26`).
- `Params` may only contain `Header<…>`, `Query<…>` and `Cookie<…>` fields (the param types are in
  `api/mod.ts:22-57`). The runtime checks whether any of those params is present first; if none is,
  the request is unauthenticated without calling the handler (`core:api/auth/mod.rs:114-117`,
  `contains_auth_params` at `:217`).
- The **gateway calls the handler on every request** that carries auth params
  (`core:api/gateway/mod.rs:504-531`). No caching of the result was found.
- A result without `userID` is `Unauthenticated` with internal message "auth handler did not return
  a userID field" (`core:api/auth/local.rs:128-147`). `null` is also `Unauthenticated`
  (`local.rs:148-154`).
- If the handler fails and the route has `auth: true`, the gateway returns the error; otherwise the
  request continues anonymous (`gateway/mod.rs:525-529`).
- Inside a handler, `getAuthData()` from the generated `~encore/auth` module returns the typed
  `AuthData | null` (template `enc:tsparser/src/builder/templates/catalog/auth/auth_ts.handlebars:3-11`;
  runtime `enc:runtimes/js/encore.dev/internal/auth/mod.ts:3-10`, read from the request in
  `AsyncLocalStorage`).

**Propagation to other services.** The gateway writes the user id and auth data into internal
headers `x-encore-meta-userid` and `x-encore-meta-authdata` (`core:api/reqauth/meta.rs:40-41`) and
signs the set of meta headers with an HMAC-style "encore-auth" signature over a SHA3 hash of the
sorted meta values, the app slug, the environment name and a date
(`core:api/reqauth/svcauth.rs:120-142`, `build_op_hash` at `:195-238`). Receivers reject a date
more than 120 s off (`svcauth.rs:155-160`). The **request body is not part of the signed hash**
(only meta keys are hashed, `svcauth.rs:198-226`). A service-to-service call made from inside a
handler carries the caller's auth data forward the same way, unless `CallOpts.authData` overrides
it (`core:api/call.rs:456-477`, `:573-580`).

**Auth hooks.** None beyond the handler itself and middleware (§2).

## 5. Authorization and tenancy

**Encore's permission model is three booleans and a service boundary.** There are no roles,
organizations, teams, invitations, policies or row-level rules.

| Check | Where | Code |
|---|---|---|
| `expose: false` (the default): the endpoint is reachable only from other services | service side: a non-exposed endpoint answers `404 not_found` "endpoint not found" unless the call came from another service (`allows_private_endpoint_call`) | `core:api/endpoint.rs:765-775` |
| `auth: true`: needs auth data | service side: `401 unauthenticated` "endpoint requires auth but none provided" | `core:api/endpoint.rs:776-787` |
| `auth: true` at the gateway | the gateway returns the auth handler's error instead of forwarding anonymously | `core:api/gateway/mod.rs:525-529` |
| Resource access per service | static: the parser records which service uses which database, bucket (with an operation list), topic (publisher) and secret; that drives IAM on Encore Cloud (**UNVERIFIED** — cloud provisioning isn't in the repo). Locally there is no enforcement | `enc:tsparser/src/legacymeta/mod.rs:607-790` |

Anything finer (owner checks, tenant ids, roles) is code in the handler or in a `middleware()`
that reads `getAuthData()` and `currentRequest()` (§2). The parser has **no ownership rule**: any
service can use any database; only "used from inside some service" is checked, and for databases
even that error is built but never reported (`legacymeta/mod.rs:638-644`: `parse_err(...)`
constructs a `ParseError` and drops it, see `enc:tsparser/litparser/src/lib.rs:60-74`).

**Typed permissions on resource references.** A service can take a narrowed handle:

```ts
import { Publisher } from "encore.dev/pubsub";
import type { Uploader, SignedDownloader } from "encore.dev/storage/objects";
const pub = signups.ref<Publisher<Signup>>();
const files = avatars.ref<Uploader & SignedDownloader>();
```

`ref()` is a cast at runtime (`pubsub/topic.ts:30-32`, `storage/objects/bucket.ts:150-152`). The
parser reads the type argument and records only those operations as the service's permissions
(`enc:tsparser/src/parser/resources/infra/pubsub_topic.rs:142-269`;
`infra/objects.rs:109-252`). It's least-privilege IAM derived from types, not a user permission
model.

## 6. Background work

Encore's background primitives are **pub/sub subscriptions** and **cron jobs**. There are no job
queues, durable workflows or steps, delayed jobs, concurrency or rate keys, idempotency keys, or
an outbox in Encore.ts.

### 6.1 Subscriptions as workers

```ts
import { Topic, Subscription } from "encore.dev/pubsub";
export const signups = new Topic<SignupEvent>("signups", { deliveryGuarantee: "at-least-once" });
const _ = new Subscription(signups, "send-welcome-email", {
  handler: async (event) => { await sendWelcome(event.userID); },
  maxConcurrency: 20,
  retryPolicy: { minBackoff: "10s", maxBackoff: "10m", maxRetries: 50 },
});
```

| Knob | Declared | Enforced in code |
|---|---|---|
| retry on throw | handler error = nack → redelivery (`pubsub/subscription.ts:56-65`) | GCP nack (`core:pubsub/gcp/sub.rs:156-168`); SQS change-visibility with exponential backoff from `minBackoff`, ×2, capped at `maxBackoff`, indexed by attempt (`core:pubsub/sqs_sns/sub.rs:38-49`, `:161-200`); NSQ requeue with base/max interval clamped to 0–1 h (`core:pubsub/nsq/sub.rs:57-72`) |
| `maxRetries` → dead letter | default 100; after n retries "forward to a dead letter queue" (`subscription.ts:123-141`) | **only NSQ (local) counts retries, and it drops** the message (`msg.finish()`) past the limit; default 2 locally, no DLQ (`nsq/sub.rs:52-55`, `:106-113`). On GCP/AWS the DLQ must be provisioned by the platform: **UNVERIFIED** |
| `maxConcurrency` | per instance; default 100 (`subscription.ts:67-86`) | GCP `max_outstanding_messages`; SQS semaphore, batch 10 (`sqs_sns/fetcher.rs:29-111`); NSQ `max_in_flight` (`nsq/sub.rs:50`) |
| `ackDeadline` | default 30 s (`subscription.ts:88-95`) | SQS visibility clamped 1 s–12 h (`sqs_sns/sub.rs:56-60`); NSQ `touch()` every 30 s while running (`nsq/sub.rs:133-149`) |
| subscription loop | restarted 1 s after any failure (`subscription.ts:30-46`) | — |

Parser defaults when unset: ack 30 s, retention 7 d, backoff 10 s–10 m, 100 retries
(`enc:tsparser/src/parser/resources/infra/pubsub_subscription.rs:93-119`). Inside the handler,
`currentRequest()` reports `deliveryAttempt` and `messageId` (`req_meta.ts:86-117`), which is the
only idempotency aid.

### 6.2 Delivery guarantee

`deliveryGuarantee: "at-least-once" | "exactly-once"` (`pubsub/topic.ts:38-84`). The SDK's own
comment says exactly-once is about delivery to the consumer "to the best of the system's ability"
and "does not imply message deduplication on publish", so handlers must be idempotent
(`topic.ts:48-75`). In code: on SQS FIFO, exactly-once uses a `message_group_id` and a random
deduplication id (`core:pubsub/sqs_sns/topic.rs:67-73`); a random id gives no dedup across a
retried publish. **Self-hosting maps every topic to at-least-once with no ordering attribute**
(`core:infracfg.rs:806-814`, `:883-885`, `:921-923`). `orderingAttribute` uses the GCP ordering key
or the SQS group id; NSQ ignores it (`core:pubsub/manager.rs:92-101`; `gcp/topic.rs:73`;
`nsq/topic.rs:73`).

### 6.3 Cron

```ts
import { CronJob } from "encore.dev/cron";
const _ = new CronJob("cleanup", { title: "Delete stale drafts", every: "1h", endpoint: cleanup });
// or { schedule: "0 4 * * *" }
```

- `CronJob` stores its arguments and nothing else (`runtimes/js/encore.dev/cron/mod.ts:5-17`).
- The parser checks: `endpoint` resolves to an `api()`; a 5-field cron expression; `every` a
  multiple of 60 s and at most 24 h; exactly one of `every`/`schedule`
  (`enc:tsparser/src/parser/resources/infra/cron.rs:69-140`).
- **Nothing in the repo schedules it.** The platform calls the endpoint over HTTP, signed with the
  platform key and marked `x-encore-cron-trigger: scheduled`; a platform-signed call may reach a
  private endpoint and is always traced (`core:api/endpoint.rs:654-698`;
  `core:model/mod.rs:163-171`). Locally, cron jobs **do not run** (Go SDK doc says so,
  `runtimes/go/cron/cron.go:6-10`; no scheduler in `cli/daemon`). Self-hosting prints a table of
  jobs "you may need to configure" (`cli/daemon/export/infra_config.go:319-366`).
- No overlap protection, no missed-run catch-up, no single-runner lease in this code.

### 6.4 Outbox (Go only)

The transactional outbox exists only for Go, in a separate module (`x.encore.dev/infra`):

```go
ref = outbox.Bind(ref, outbox.TxPersister(tx))   // Publish now INSERTs into the outbox in tx
relay := outbox.NewRelay(outbox.SQLDBStore(db))
outbox.RegisterTopic(relay, ref)
go relay.PollForMessages(ctx, -1)
```

- `Bind` replaces `Publish` with a persist function (`infra:pubsub/outbox/outbox.go:17-38`);
  `TxPersister` inserts `(topic, data, inserted_at)` in the caller's transaction
  (`infra:pubsub/outbox/sqldb_store.go:109-150`).
- The relay checks out a batch with `FOR UPDATE` (`sqldb_store.go:33-60`), publishes in insert
  order per topic, stops a topic at its first error, deletes each published row, and polls
  adaptively: 0 s with a backlog, 1 s, 3 s after errors, 5 s when empty, 10 s on store errors
  (`infra:pubsub/outbox/relay.go:74-189`, `sqldb_store.go:87-97`). The checkout is `FOR UPDATE`
  without `SKIP LOCKED`, so two relays on one table queue behind each other rather than share
  work (`sqldb_store.go:47-56`).
- Delivery is at-least-once: a crash after publish and before the delete republishes.
- **Encore.ts has no equivalent.** A grep for `outbox` over `enc:` finds only the Go prose in
  `go_llm_instructions.txt:718-747`.

## 7. Events and integrations

**Pub/sub** is the only event system (§6). Topics are typed by their message (`new Topic<Msg>`;
the parser requires the type argument, `infra/pubsub_topic.rs:120-122`). Fields typed
`Attribute<T>` travel as message attributes for ordering and filtering (`pubsub/mod.ts`,
`Attribute` and `AttributesOf`). Publishing is `await topic.publish(msg)`, returning the message
id (`pubsub/topic.ts:25-28`). The runtime JSON-encodes the body, copies attributes, and fails the
publish if the ordering attribute is missing (`core:pubsub/manager.rs:79-101`). Each delivery
starts a new trace span linked to the publisher's trace through message attributes
(`manager.rs:327-438`).

| Provider | Status in code |
|---|---|
| GCP Pub/Sub (pull and push) | implemented (`core:pubsub/gcp/`); push validates Google's JWT, 10 MiB body limit (`gcp/push_sub.rs:136-193`) |
| AWS SNS + SQS | implemented (`core:pubsub/sqs_sns/`) |
| NSQ | implemented; local dev runs an embedded `nsqd` on `127.0.0.1:0` (`enc:cli/daemon/pubsub/nsq.go:9`, `:50-63`) |
| Encore Cloud, Azure | log "not yet supported" and fall back to a no-op cluster (`core:pubsub/manager.rs:689-710`) |

**Database change events:** none (no `LISTEN`, logical replication or CDC code in `runtimes/`).
**Outgoing webhooks:** none (no signing, retries or delivery log). **Incoming webhooks:** write an
`api.raw` endpoint and verify the signature yourself; `api.raw` gives the unparsed Node request so
the body bytes are available (`api/mod.ts:176-180`; `api/node_http.ts:10`, `:115`). Nothing
verifies webhooks for you.

## 8. Messaging

n/a — Encore has no email, SMS, push or in-app notification feature. You call a provider SDK from
a handler or a subscription, with the API key in a `secret()` (§12).

## 9. Files

`Bucket` is object storage, provisioned from code:

```ts
import { Bucket } from "encore.dev/storage/objects";
export const avatars = new Bucket("avatars", { public: true, versioned: false });
const { url } = await avatars.signedUploadUrl(`u/${userID}.png`, { ttl: 3600 });
await avatars.upload("a.txt", Buffer.from("hi"), { contentType: "text/plain", preconditions: { notExists: true } });
const publicUrl = avatars.publicUrl("u/1.png");
```

| Feature | Behaviour | Code |
|---|---|---|
| verbs | `list` (async generator, `prefix`, `limit`), `exists`, `attrs`, `upload` (a whole `Buffer`), `download` (a whole `Buffer`), `remove`, `signedUploadUrl`, `signedDownloadUrl`, `publicUrl` | `storage/objects/bucket.ts:47-152` |
| signed URLs | "anyone with possession of the URL can write/download"; `ttl` in seconds, default 1 h, max 7 days (else `InvalidArgument`) | `bucket.ts:93-115`, `:255-280`; `core:objects/mod.rs:232-254` |
| public buckets | served via CDN; `publicUrl` needs a configured `public_base_url`, else "bucket is not public"; the parser rejects `publicUrl` on a non-public bucket | `bucket.ts:15`; `core:objects/mod.rs:147`, `:383-386`; `enc:tsparser/src/parser/resources/infra/objects.rs:109-174` |
| versioning | `versioned: true`; `version` option on attrs, exists, download, remove | `bucket.ts:21`, `:172-222`; `core:objects/s3/bucket.rs:166`, `:245` |
| preconditions | `notExists` → S3 `If-None-Match: *` / GCS precondition; 412 → `PreconditionFailed` | `bucket.ts:245-250`; `core:objects/s3/bucket.rs:285-287`; `core:objects/mod.rs:395-396` |
| access rules | per-service operation sets from `ref<Uploader & Downloader …>()` (§5) — IAM, not per-user | `storage/objects/refs.ts:4-48` |
| providers | S3 (custom endpoint allowed) and GCS; local dev uses a GCS emulator, on-disk per namespace, in-memory for tests | `core:objects/manager.rs:89-102`; `enc:cli/daemon/objects/objects.go:11`; `cli/daemon/run/infra/infra.go:170-181` |

Missing: resumable or multipart upload (only signed URLs, which the client then uses directly
with the provider), image transforms, scanning, quotas, streaming upload/download in the SDK (both
take or return a full `Buffer`), lifecycle rules. The dev dashboard has a bucket browser
(`cli/daemon/dash/dash.go:116-170`).

## 10. Realtime

No broadcast, presence or database-to-client feed. What exists is **streaming endpoints** over
WebSocket:

```ts
export const chat = api.streamInOut<Handshake, InMsg, OutMsg>(
  { expose: true, auth: true, path: "/chat" },
  async (handshake, stream) => {
    for await (const msg of stream) await stream.send({ echo: msg.text });
  },
);
```

- `streamIn`, `streamOut`, `streamInOut`, each with an optional typed handshake (path, query,
  headers) (`api/mod.ts:182-261`; parser forces `GET`, `apis/api.rs:292-293`).
- The runtime negotiates subprotocol `encore-ws`, splits the socket by direction, uses unbounded
  queues, sends JSON as text frames, and logs and drops unparseable incoming frames
  (`core:api/websocket.rs:21-241`). No ping/keepalive or max message size was found.
- Browsers can't set headers on a WebSocket, so the generated client smuggles them in
  `Sec-WebSocket-Protocol: encore.dev.headers.<base64url JSON>` and the gateway unpacks them
  (`core:api/gateway/websocket.rs:12-58`).
- Service-to-service streams use the same signed meta (`core:api/call.rs:321-411`).
- Fan-out across instances (a room, a channel) is yours to build: pub/sub plus per-instance
  socket sets.

## 11. Functions and compute

Long-running Node processes, not functions. One process runs a tokio runtime (Rust) plus the
Node event loop, and optionally extra Node worker threads sharing a metrics buffer
(`runtimes/js/encore.dev/internal/appinit/mod.ts:33-92`; `napi:runtime.rs:387-399`;
`encore.app` `build.worker_pooling`, `pkg/appfile/appfile.go:83-84`). Bun is a supported runner
(`tsparser/src/builder/transpiler.rs:67-143`). Isolation is per process: services in one process
share memory; `encore build docker --services` splits them (`cli/cmd/encore/build.go:43-71`). No
cold-start or per-invocation limits exist in the code; the platform hosts containers (Encore Cloud,
or GCP Cloud Run per the pub/sub push comments, `subscription.ts:78-83`).

## 12. Configuration, secrets and environments

**Secrets** are declared by name and typed by name:

```ts
import { secret } from "encore.dev/config";
const stripeKey = secret("StripeSecretKey");
const key = stripeKey();            // string; refreshed by the runtime, may lag a few minutes
```

- `secret(name)` takes a `StringLiteral` (`config/secrets.ts:50-52`); the parser requires a
  global, variable-bound declaration inside a service (`infra/secret.rs:64-107`;
  `legacymeta/mod.rs:288-305`). Each service receives only the secrets its files declare.
- Missing at call time: `""` in local dev, a thrown `secret … is not set` elsewhere
  (`config/secrets.ts:56-67`). `toString()` prints `Secret<name>(*********)` (`:69-74`).
- Runtime sources: embedded in the runtime config, an env var (with `envref:` chunking), or GCP
  Secret Manager, fetched eagerly; a provider failure aborts startup (`core:secrets/mod.rs:30-71`,
  `:193-263`).
- **Values live in Encore Cloud.** `encore secret set --type dev|prod|preview|local <name>` writes
  through the platform API (`cli/cmd/encore/secrets/set.go:27-197`). Locally the daemon fetches
  them, caches them at `<cache>/encore/secrets/<slug>.json` (mode 0600), re-polls every 5 min, and
  lets `.secrets.local.cue` override any key (`cli/daemon/secret/secret.go:163-341`). An app not
  linked to Encore Cloud gets no secrets except the CUE file (`secret.go:69-94`). Rotation is
  "set a new value"; the runtime refresh is the only rotation mechanism.

**Config.** Encore.ts has no typed config loader (Go has `config.Load[T]`; the TS `encore.dev/config`
module exports only `secret`, `config/mod.ts:1-2`). App-level settings live in `encore.app`
(JSON with comments): `id`, `lang`, `global_cors`, `build` (docker base image, worker pooling,
pre/post-build hooks), `log_level` (`pkg/appfile/appfile.go:35-110`).

**Environments.** `appMeta().environment.type` is `production | development | ephemeral | test`;
`cloud` is `aws | gcp | azure | encore | local` (`app_meta.ts:53-69`). `ephemeral` is the
per-pull-request preview environment (`runtimes/go/meta.go:121-122`); its creation is Encore Cloud,
not in the repo. Runtime config reaches the process as env vars: `ENCORE_RUNTIME_CONFIG[_PATH]`,
`ENCORE_APP_SECRETS`, `ENCORE_CFG_<SVC>`, `ENCORE_APP_META[_PATH]`, or for self-hosting
`ENCORE_INFRA_CONFIG_PATH` → a JSON file (`cli/daemon/run/runtime_config2.go:38-44`;
`core:lib.rs:113-168`, `:677-843`). The self-host JSON lists SQL servers, Redis, pub/sub, buckets,
secrets (literal, `{"$env": NAME}`, or one env var holding a JSON map), service discovery, service
auth keys, metrics and CORS (`core:infracfg.rs:13-31`, `:160-208`, `:383-410`, `:965-1000`).

## 13. Reliability

| Concern | Encore.ts | Code |
|---|---|---|
| rate limiting | **none** | no match for `rate.limit\|ratelimit\|governor\|token.bucket` in `runtimes/core/src`, `runtimes/js` |
| request timeouts | **none**; the shared HTTP client has no timeout; JS handlers get no cancellation signal | `core:lib.rs:265-267`; `core:shutdown.rs:40-44` |
| retries on calls | **none** on service-to-service calls; retries exist only in pub/sub | `core:api/call.rs:191-207` |
| circuit breakers | none | — |
| body limits | per endpoint, default 2 MiB, `bodyLimit: null` for unlimited; the gateway adds none | `core:api/endpoint.rs:643-650`; `enc:tsparser/src/parser/resources/apis/api.rs:375-380` |
| caching | `CacheCluster` + typed keyspaces on Redis (below) | `storage/cache/*.ts` |
| health | `/__encore/healthz`: 200 `ok`, 503 `shutting_down` after SIGTERM; answered by the gateway before routing | `core:api/encore_routes/healthz.rs:18-50`; `core:api/gateway/mod.rs:199-216` |
| readiness | the same endpoint; no separate readiness probe | — |
| graceful shutdown | signal → healthz 503 → keep accepting for `ENCORE_K8S_GRACE_TERMINATION_SECONDS` → stop pub/sub fetching and drain in-flight handlers → drain gateway, then API server → flush traces and metrics; total default 5 s; force exit 3 s after an exit request | `core:shutdown.rs:9-14`, `:67-136`, `:213-285`; `core:api/manager.rs:400-407`, `:502-510`; JS side `internal/appinit/mod.ts:35-82` |
| backpressure | subscription concurrency limits only; WebSocket queues are unbounded | §6.1; `core:api/websocket.rs:115-174` |

**Cache.**

```ts
import { CacheCluster, StructKeyspace, expireInHours } from "encore.dev/storage/cache";
const cluster = new CacheCluster("main", { evictionPolicy: "allkeys-lru" });
const sessions = new StructKeyspace<{ userID: string }, Session>(cluster, {
  keyPattern: "session/:userID", defaultExpiry: expireInHours(1),
});
await sessions.set({ userID }, session);
```

Keyspaces are typed (`StringKeyspace`, `IntKeyspace`, `FloatKeyspace`, `StructKeyspace`, list and
set variants; `storage/cache/mod.ts:2-36`); `keyPattern` fields must match the key type, checked by
the parser (`enc:tsparser/src/parser/resources/infra/cache.rs:328-476`). Operations: get, set,
setIfNotExists, replace, getAndSet, getAndDelete, ranges, increment, list and set operations
(`storage/cache/basic.ts:33-455`; `core:cache/client.rs:528-1263`), each traced. Runtime: one
single-node Redis per cluster through a bb8 pool (no Redis Cluster client), key prefix per
cluster; local dev and tests use in-process miniredis (`core:cache/client.rs:103-129`;
`core:cache/manager.rs:36-95`; `enc:cli/daemon/redis/redis.go:7`, `:60-99`). The eviction policy
is never applied by the runtime; only provisioning could use it (`storage/cache/cluster.ts:7-25`).

## 14. Errors

**One error class with a gRPC-style code.**

```ts
import { APIError, ErrCode } from "encore.dev/api";
throw APIError.notFound("no such invoice").withDetails({ invoiceId });
throw new APIError(ErrCode.FailedPrecondition, "over the credit limit");
```

`APIError(code, msg, cause?, details?)` with a static constructor per code and `withDetails`
(`api/error.ts:1-112`); `ErrCode` has 17 string values, `ok` plus the 16 gRPC codes
(`api/error.ts:119-…`). Mapping to HTTP (`core:api/error.rs:424-443`):

| Code | HTTP | Code | HTTP |
|---|---|---|---|
| `canceled` | 499 | `failed_precondition` | 400 |
| `unknown` | 500 | `aborted` | 409 |
| `invalid_argument` | 400 | `out_of_range` | 400 |
| `deadline_exceeded` | 504 | `unimplemented` | 501 |
| `not_found` | 404 | `internal` | 500 |
| `already_exists` | 409 | `unavailable` | 503 |
| `permission_denied` | 403 | `data_loss` | 500 |
| `resource_exhausted` | 429 | `unauthenticated` | 401 |

**What the client receives:** `{ code, message, details }`. `internal_message` and `stack` are
added only when `ENCORE_API_INCLUDE_INTERNAL_MESSAGE` / `ENCORE_API_INCLUDE_ERROR_STACK` are set
(`core:api/error.rs:44-83`); `encore run` sets the first one for local dev
(`cli/daemon/run/run.go:565-569`). Internal, non-gateway callers get the full error
(`core:api/endpoint.rs:94-102`); gateway error bodies add `Cache-Control: private, no-store`
(`core:api/gateway/mod.rs:654-671`).

**Coercing a thrown value** (`napi:error.rs:5-92`): any thrown object's `code` property is parsed
as an `ErrCode`, defaulting to `internal`; `details` and `cause.message` are kept; for `internal`
the message moves to `internal_message` and the public message becomes "an internal error
occurred". A non-object throw is `internal` "an unknown exception was thrown". Request decoding
failures are `invalid_argument` with the parse detail in the public message
(`core:api/schema/body.rs:21-43`). Errors from a `~encore/clients` call are rethrown as `APIError`
with the remote code and details (`internal/api/mod.ts:14-24`).

**Not there:** per-endpoint declared error types (the error type isn't part of the endpoint's
schema or the generated client's types; the client has one `APIError` with `ErrCode`,
`pkg/clientgen/typescript.go:2134-2198`), exception filters, error-to-status customisation.

## 15. Observability

**Tracing is automatic.** Because every SDK call passes the ambient request to the runtime (§2.3),
the runtime records spans and events without any user code:

| Event | Emitted at |
|---|---|
| request and auth-handler spans | `core:api/endpoint.rs:790-793`; `core:api/auth/local.rs:97-99` |
| service-to-service call start/end | `core:api/call.rs:131-147` |
| pub/sub publish, and a new span per delivery linked by attributes | `core:pubsub/manager.rs:122-132`, `:327-438` |
| DB query start/end (BEGIN/COMMIT are traced as ordinary queries; the protocol's transaction events are not emitted) | `core:sqldb/client.rs:338`, `:367-380`; `core:sqldb/transaction.rs:54`, `:85` |
| cache call start/end | `core:cache/tracer.rs:32`, `:62` |
| bucket operations | `core:trace/protocol.rs:637-1001` |
| every log line | `core:log/logger.rs:112` |

Not traced: outbound `fetch` (the `HTTPCallStart` event appears only in a test,
`core:trace/log.rs:450`, `:547`). The protocol is versioned (17) and binary
(`core:trace/protocol.rs:16-62`). Events go into an unbounded channel; a reporter streams a POST,
closed after 1 s idle or at shutdown, with headers naming app, env, deploy, commit, trace
version and a time anchor, signed by the platform key (`core:trace/log.rs:208-368`). Sampling:
endpoint, then service, then default; everything is sampled with no config (`trace/log.rs:112-145`).
`sensitive: true` on an endpoint redacts payloads and headers from its spans
(`api/mod.ts:107-110`; `core:api/endpoint.rs:245`, `:303`). **Self-hosting has no tracing**
(`tracing: Vec::new()`, `core:infracfg.rs:553-556`).

**Ids.** Trace id 16 random bytes, span id 8 (`core:model/mod.rs:18-60`). W3C `traceparent` is
honoured only on authenticated internal calls (`core:api/reqauth/mod.rs:194-245`).
`x-correlation-id` is carried (truncated to 64 chars, `reqauth/mod.rs:247-252`) and exposed as
`currentRequest().trace.extCorrelationId` (`req_meta.ts:120-142`). Responses carry
`x-encore-trace-id` (`core:api/endpoint.rs:905-911`). No `x-request-id` is generated.

**Logging.** `import log from "encore.dev/log"`; `log.info(msg, fields)`, `log.error(err, msg,
fields)`, `log.with(fields)`, `log.withLevel(l)` (`log/mod.ts:36-215`). JSON lines on stderr, or
pretty with `ENCORE_LOG_FORMAT=console`; fields `time`, `level`, `message`, `error`, `caller`,
`stack` (renamed for GCP); request-scoped fields `service`, `endpoint`, `uid`, `topic`,
`subscription`, `trace_id`, `span_id`, `x_correlation_id` added automatically
(`core:log/writers.rs:27-40`; `core:log/fields.rs:23-72`; `core:log/logger.rs:163-236`).

**Metrics.** Built in: `e_requests_total{service,endpoint,code}` and memory
(`core:metrics/mod.rs:22-39`). Custom: `new Counter("orders_processed")`,
`new CounterGroup<Labels>(…)`, `Gauge`, `GaugeGroup`, typed labels, names validated snake_case by
the parser with `e_` reserved (`metrics/mod.ts:71-222`; `enc:tsparser/src/parser/resources/infra/metrics.rs:49-64`).
Exporters: Prometheus remote-write, Datadog, GCP, CloudWatch; first configured wins; 60 s
interval (`core:metrics/manager.rs:18-40`, `:143-180`).

**Audit logs:** none.

**Dashboards.** The local dev dashboard UI is **not in the repo**: the daemon proxies
`https://devdash.encore.dev` (`internal/conf/conf.go:30`, `:48-53`; `cli/daemon/dash/server.go:32`,
`:85-86`). Its data API is JSON-RPC over a WebSocket at `/__encore`: traces list/get/clear and
span events, a DB explorer (`db/query`, `db/transaction`, **as the superuser**), a bucket browser,
migration status, an API explorer (`api-call`), app metadata for the service catalog
(`cli/daemon/dash/dash.go:102-464`; `dbbrowser.go:131`). The daemon ingests traces at `/trace`
and stores them in SQLite (`trace_event`, `trace_span_index`), capped at 50 MiB per app and 250 MiB
total, at least 100 traces kept (`cli/daemon/engine/runtime.go:29-87`;
`cli/daemon/engine/trace2/recorder.go:37`; `cli/cmd/encore/daemon/daemon.go:160-177`). An MCP server
on port 9900 exposes the same to agents: services, middleware, auth handlers, `call_endpoint`,
`query_database` (read-only role), traces, pub/sub, caches, buckets, cron jobs, secrets, metrics,
docs (`cli/daemon/mcp/mcp.go:75-85`; `api_tools.go:27-63`; `db_tools.go:19-30`, `:212`).

## 16. API surface

**REST/JSON over HTTP plus WebSocket streams.** No GraphQL, no gRPC for users.

**Client generation.** `encore gen client [--lang typescript|javascript|go|openapi] [--env local|<cloud env>] [--services …] [--tags …] [--excluded-tags …] [--target leap]`
(`cli/cmd/encore/gen.go:42`, `:187-213`; `pkg/clientgen/client.go:21-131`). For a cloud env the
daemon fetches that environment's metadata from the platform (`cli/daemon/daemon.go:89-150`).
The TypeScript client:
- `export namespace <svc> { export class ServiceClient { public async <endpoint>(…) } }` and a
  top-level `Client` with one property per service (`pkg/clientgen/typescript.go:257-331`,
  `:1122-1136`);
- base-URL helpers `Local` (`http://localhost:4000`), `Environment(name)` →
  `https://<name>-<slug>.encr.app`, `PreviewEnv(pr)` (`typescript.go:1101-1115`);
- `ClientOptions { fetcher, requestInit, auth?: AuthParams | AuthDataGenerator }`
  (`typescript.go:1233-1268`);
- streaming endpoints return `StreamInOut` / `StreamIn` / `StreamOut` over WebSocket
  (`typescript.go:1031-1076`, `:1453-1495`);
- one `APIError extends Error { status; code: ErrCode; details }` plus `isAPIError`
  (`typescript.go:2134-2198`).

Private (`expose: false`) endpoints are left out (`typescript.go:295`). Inside the app,
`~encore/clients` is a different, generated module whose types are the handlers' own types (§2.2).

**OpenAPI.** `--lang openapi` emits OpenAPI 3.0.0 with a shared `APIError` response, via
`kin-openapi` (`pkg/clientgen/openapi/openapi.go:11`, `:51`, `:344-380`), with flags to exclude
private endpoints and emit tags (`cli/cmd/encore/gen.go:187-213`).

**Versioning.** None built in: version in the path yourself. **CORS** is applied only at the
gateway, from `encore.app` `global_cors`: `allow_headers`, `expose_headers`,
`allow_origins_without_credentials` (default all), `allow_origins_with_credentials` (default none,
wildcards like `https://*.example.com` allowed) (`pkg/appfile/appfile.go:54`, `:190-212`;
`core:api/cors/mod.rs:37-135`). A request "has credentials" if it carries `Authorization` or
`Cookie`, and then only the credentialed list applies; that list is Encore's **CSRF** defence. No
CSRF token feature exists.

## 17. Operations

| Need | Encore | Code |
|---|---|---|
| local dev | `encore run`: daemon, local Postgres (Docker image `encoredotdev/postgres:18`, named volume), embedded NSQ, miniredis, GCS emulator, live reload, secrets fetch | `cli/daemon/run/run.go:361-544`; `cli/daemon/run/infra/infra.go:97-113`; `cli/daemon/sqldb/docker/docker.go:132-157`, `:386` |
| admin studio | the dev dashboard (§15): API explorer, traces, DB explorer, bucket browser, service catalog. Cloud dashboard: **UNVERIFIED** | `cli/daemon/dash/dash.go:102-464` |
| DB access | `encore db shell [--write\|--admin\|--superuser]`, `db proxy`, `db conn-uri`, `db reset`; `--env=<cloud env>` tunnels through the platform | `cli/cmd/encore/db.go:52-309`; `cli/daemon/sqldb/remote.go:49` |
| deploy | `encore deploy` → `platform.Deploy` (Encore Cloud); or `encore build docker IMAGE [--push] [--base] [--config infra.json] [--services] [--gateways]` | `cli/cmd/encore/deploy.go:53`; `cli/cmd/encore/build.go:43-71` |
| self-host image | built in Go (no Docker daemon needed for the build) with `/encore/infra.config.json`, metadata, runtimes, a supervisor for several processes; validation lists missing service discovery, secrets, databases, Redis, topics, subscriptions, buckets; cron must be scheduled by you | `cli/daemon/export/export.go:37-293`; `export/infra_config.go:27`, `:46-366`; `pkg/dockerbuild/spec.go:250-335` |
| backups, PITR | not in the repo (cloud provider features) | — |
| import/export | none | grep under `cli/` for `pg_dump`, `seed`, `dump`, `import` finds nothing |

## 18. Testing

```ts
import { describe, expect, it } from "vitest";
import { hello } from "./api";
it("should combine string with parameter value", async () => {
  const resp = await hello({ name: "world" });
  expect(resp.message).toBe("Hello world");
});
```

(`enc:e2e-tests/testdata/tsapp/service1/api.test.ts:1-9`). Because `api()` returns the handler
(§2.1), calling an endpoint in a test is a plain function call. Calls through `~encore/clients`
under `NODE_ENV === "test"` load the target handler and its service middleware in-process instead
of making an HTTP call (`builder/templates/catalog/clients/endpoints_js.handlebars:10`;
`endpoints_testing_js.handlebars:10-32`). The app's vitest config only adds an alias for `~encore`
(`enc:e2e-tests/testdata/tsapp/vite.config.ts:5-11`).

**`encore test`** (`cli/cmd/encore/test.go:116-151`; `cli/daemon/run/tests.go:152-256`):
1. prepare and parse the app; generate `encore.gen/` (no bundle) (`tsparser/src/builder/test.rs:29-63`);
2. start the infra the metadata needs, in **test mode**: the Postgres cluster on tmpfs with
   `fsync=off`, databases dropped, recreated and migrated on every run, the migrated database kept
   as `<name>_template`; in-memory object storage; miniredis
   (`cli/daemon/run/infra/infra.go:170`, `:215-246`; `cli/daemon/sqldb/docker/docker.go:144-149`;
   `cli/daemon/sqldb/db.go:129-151`);
3. build a test runtime config (env type `test`, traces to the daemon) and run the
   `package.json` `test` script (`npm run test --` or the yarn/pnpm form) with
   `ENCORE_LOG_LEVEL=error` (`tests.go:222-240`; `tsparser/src/builder/package_mgmt.rs:208-220`;
   `v2/tsbuilder/tsbuilder.go:331-338`). External-database secrets are stripped
   (`tests.go:127-132`).

**Real infrastructure, not fakes.** Tests hit a real Postgres, real NSQ and a real (emulated)
bucket. Gaps for TS: all tests in one run share one database (Go has `et.NewTestDatabase`, which
clones the template per test, `runtimes/go/et/pkgfn.go:68`,
`runtimes/go/storage/sqldb/test_db.go:33-61`; nothing similar in `runtimes/js`); Go topics switch to
an in-memory test topic you can inspect, TS has none (`runtimes/go/pubsub/topic.go:35-43`); no time
control; no cron trigger (test the endpoint directly, per `runtimes/go/cron/cron.go:9`); no
mocking or auth-override helpers in TS. Go's `et` package has `MockEndpoint`, `MockService`,
`OverrideAuthInfo`, `Topic(t).PublishedMessages()`-style helpers and `EnableServiceInstanceIsolation`
(`runtimes/go/et/mocking.go:20-101`; `pkgfn.go:30-80`; `pubsub.go:10`); a grep for `mock` in
`runtimes/js/encore.dev` finds nothing, so TS tests use vitest's own mocks.

## 19. Everything else

| Topic | Encore | Code |
|---|---|---|
| search, vectors, AI | none in the SDK or runtime | — |
| i18n, feature flags, payments, analytics | none | — |
| data erasure (GDPR) | none | — |
| static files | `api.static({ dir, notFound, notFoundStatus, headers, path, expose, auth })` serves a directory; the parser checks it exists | `api/mod.ts:263-334`; `enc:tsparser/src/parser/resources/apis/api.rs:348-362`, `:794-817` |
| exact decimals | `Decimal` from `encore.dev/types`, recognised by the parser as a wire type | `runtimes/js/encore.dev/types/mod.ts:21-30`; `type_resolve.rs:1070-1075` |
| durations | `DurationString` template literal type (`"10s"`, `"1h30m"`) for every duration in config | `types/mod.ts:3-14` |
| HTTP status from a typed endpoint | a response field of type `HttpStatus` sets the status | `api/mod.ts:557-563`; e2e `service1/api.ts:58-69` |
| agent support | MCP server in the daemon (§15); `ts_llm_instructions.txt` / `go_llm_instructions.txt` in the repo root | `cli/daemon/mcp/` |
| build hooks | `encore.app` `build.hooks.prebuild/postbuild` | `pkg/appfile/appfile.go:86-110`; `cli/daemon/export/export.go:81-122` |

## 20. Public API catalog

Signatures as declared in `enc:runtimes/js/encore.dev/`.

| Package | Export | Signature | Purpose |
|---|---|---|---|
| `encore.dev/api` | `api` | `api<Params, Response>(options: APIOptions, fn: (params: Params) => Promise<Response>): HandlerFn<Params, Response>` (`api/mod.ts:157-174`) | typed endpoint; identity at runtime |
| | `api.raw` | `(options: APIOptions, fn: RawHandler) => RawHandler` (`:178-180`) | Node req/res endpoint |
| | `api.streamIn` / `streamOut` / `streamInOut` | e.g. `streamInOut<HandshakeData, Request, Response>(options: StreamOptions, fn: (data, stream: StreamInOut<Request, Response>) => Promise<void>)` (`:216-261`) | WebSocket streams |
| | `api.static` | `(options: StaticOptions) => StaticAssets` (`:332-334`) | static directory |
| | `middleware` | `middleware(m: MiddlewareFn): Middleware; middleware(options: MiddlewareOptions, fn: MiddlewareFn): Middleware` (`:522-545`) | service middleware |
| | `MiddlewareFn` | `(req: MiddlewareRequest, next: Next) => Promise<HandlerResponse>` (`:513-516`) | — |
| | `Header`, `Query`, `Cookie` | `Header<TypeOrName = string, Name extends string = "">` etc. (`:22-57`) | wire location of a field |
| | `APIError`, `ErrCode`, `ErrDetails` | `new APIError(code: ErrCode, msg: string, cause?: Error, details?: ErrDetails)` (`api/error.ts:94`) | errors |
| | `Gateway` | `new Gateway(cfg: { authHandler?: AuthHandlerBrand })` (`api/gateway.ts:10-31`) | registers the auth handler |
| | `HttpStatus`, `CallOpts` | (`api/mod.ts:553-563`) | — |
| `encore.dev/auth` | `authHandler` | `authHandler<Params extends object, AuthData extends { userID: string }>(fn: (params: Params) => Promise<AuthData \| null>): AuthHandler<Params, AuthData>` (`auth/mod.ts:8-15`) | request → auth data |
| `encore.dev/service` | `Service` | `new Service(name: string, cfg?: { middlewares?: Middleware[] })` (`service/mod.ts:12-24`) | service root, in `encore.service.ts` |
| `encore.dev` | `currentRequest`, `appMeta` | `currentRequest(): RequestMeta \| undefined` (`req_meta.ts:160`); `appMeta(): AppMeta` (`app_meta.ts:100`) | ambient context |
| `encore.dev/pubsub` | `Topic` | `new Topic<Msg extends object>(name: string, cfg: TopicConfig<Msg>)`; `publish(msg: Msg): Promise<string>`; `ref<P extends TopicPerms>(): P` (`pubsub/topic.ts:10-33`) | topic |
| | `Subscription` | `new Subscription<Msg>(topic: Topic<Msg>, name: string, cfg: SubscriptionConfig<Msg>)` (`pubsub/subscription.ts:7-28`) | consumer |
| | `Attribute`, `AttributesOf`, `Publisher`, `DeliveryGuarantee`, `RetryPolicy` | (`pubsub/mod.ts`, `topic.ts:38`, `subscription.ts:123`) | — |
| `encore.dev/cron` | `CronJob` | `new CronJob(name: string, cfg: { endpoint: () => Promise<unknown>; title?: string } & ({ every: DurationString } \| { schedule: string }))` (`cron/mod.ts:5-17`) | scheduled endpoint |
| `encore.dev/storage/sqldb` | `SQLDatabase` | `new SQLDatabase(name: string, cfg?: { migrations?: string \| { path: string; source?: "prisma" \| "drizzle" \| "drizzle/v1" } })`; `static named(name)`; `query`, `queryAll`, `queryRow`, `exec`, `raw*`, `begin(): Promise<Transaction>`, `acquire()`, `connectionString` (`storage/sqldb/database.ts:8-329`) | Postgres |
| | `Transaction`, `Connection` | `commit()`, `rollback()`, `[Symbol.asyncDispose]` (`database.ts:348-397`) | — |
| `encore.dev/storage/objects` | `Bucket` | `new Bucket(name: string, cfg?: { public?: boolean; versioned?: boolean })`; `list`, `exists`, `attrs`, `upload`, `download`, `remove`, `signedUploadUrl`, `signedDownloadUrl`, `publicUrl`, `ref<P extends BucketPerms>()` (`storage/objects/bucket.ts:10-152`) | object storage |
| | `Uploader`, `Downloader`, `SignedUploader`, `SignedDownloader`, `Lister`, `Attrser`, `Remover`, `PublicUrler`, `ReadWriter` | permission types (`refs.ts:4-48`) | narrowed refs |
| `encore.dev/storage/cache` | `CacheCluster`, `StringKeyspace`, `IntKeyspace`, `FloatKeyspace`, `StructKeyspace`, list and set keyspaces, `expireIn*`, `CacheMiss` | `new CacheCluster(name, cfg?: { evictionPolicy? })`; `new StructKeyspace<K, V>(cluster, { keyPattern, defaultExpiry? })` (`storage/cache/mod.ts:2-36`) | Redis |
| `encore.dev/config` | `secret` | `secret<Name extends string>(name: StringLiteral<Name>): Secret<Name>` (`config/secrets.ts:50-78`) | secret |
| `encore.dev/log` | default `log`, `trace/debug/info/warn/error` | `info(msg: string, fields?: FieldsObject)`; `error(err \| msg, …)`; `log.with(fields)` (`log/mod.ts:36-215`) | structured logs |
| `encore.dev/metrics` | `Counter`, `CounterGroup`, `Gauge`, `GaugeGroup` | `new Counter(name)`; `increment(value = 1)`; `new CounterGroup<Labels>(name).with(labels)` (`metrics/mod.ts:71-222`) | metrics |
| `encore.dev/validate` | `Min`, `Max`, `MinLen`, `MaxLen`, `MatchesRegexp`, `StartsWith`, `EndsWith`, `IsEmail`, `IsURL` | phantom types intersected with a field type (`validate/mod.ts:3-51`) | validation in types |
| generated `~encore/clients` | `<service>.<endpoint>` | `(params, opts?: CallOpts) => Promise<Response>` (`tsparser/src/builder/templates/catalog/clients/endpoints_d_ts.handlebars:36-100`) | typed service-to-service call |
| generated `~encore/auth` | `getAuthData`, `AuthData` | `getAuthData(): AuthData \| null` (`templates/catalog/auth/auth_ts.handlebars:1-26`) | typed auth data |

## 21. Gaps for syncmesh

Read against EC §1–5, §9, §17–22, §28–31, plus §6 (evolution), §12 (ladder), §13.7–13.9
(fleets, queue, other doors) and §19 (blobs).

**The one difference that changes every pattern below.** In Encore the request *is* the write:
the handler runs once, online, and whatever it does (a query, a publish, a bucket upload) has
happened when it returns. In syncmesh a write lands on the device first, as a signed event, and
the authority judges it later, sometimes weeks later: `accepted`, `corrected` (the authority's
replay wins) or `refused` (EC §4, §9.5). So:
- **Nothing with an outside effect may run in a device step** (`.client`, the device run of
  `.handler`). It would fire for writes that are later refused.
- **Effects belong to the authority's judgement**, and must commit in the same transaction that
  records the verdict, so a refusal or a crash can't leave an email sent for a write that doesn't
  exist (EC §28 #8 already names this).
- **A `corrected` write fires the authority's effects, not the device's.**
- **Every effect needs a key derived from the event**, because the authority sees resends and
  replays (EC invariant 2). Encore has no such key; its SQS "exactly-once" uses a random
  deduplication id (§6.2).

### 21.1 Summary

| # | Capability | Encore (section) | Nearest EC | Verdict |
|---|---|---|---|---|
| 1 | Static analysis of resources and their users (infra from code) | §2.2 | §9.6 `@syncmesh/vite` | **steal**, extend to chain steps |
| 2 | Side effects: publish, email, charge | §6.4 (Go outbox), §7 | §28 #8 | **adapt for the mesh**: effects from the verdict |
| 3 | Subscriptions as workers: retry, backoff, concurrency, dead letter | §6.1 | none (§20 `setInterval`) | **adapt** |
| 4 | Cron | §6.3 | §20, §30.3 #10 | **steal**, run in-process with the lease |
| 5 | Internal-only endpoints (`expose: false`) | §5 | none | **steal** |
| 6 | Middleware with targets | §2.4 | §28 #11 | **adapt**: split halves, replay-safe |
| 7 | Ambient request context, module-level resources | §2.3 | §28 #11 (`context`) | **adapt** |
| 8 | Secrets declared in code | §12 | §4, §8.3 ("secrets go in `.server`") | **steal** |
| 9 | Migrations | §3 | §6 "Evolution", §28 #12 | **adapt for the mesh** |
| 10 | Object storage with signed URLs | §9 | §19 blobs | **adapt for the mesh** |
| 11 | Streaming endpoints | §10 | §28 #11 (live server-only queries) | **steal** |
| 12 | Automatic tracing and logs, trace UI | §15 | §22, §30.3 #10 | **adapt**: a trace per event, across days |
| 13 | Local dev infra, dev dashboard, MCP | §1, §15, §17 | §22 devtools | **adapt** (server panel), skip the infra manager |
| 14 | Tests on real infra, template DB, captured publishes | §18 | §22 `@syncmesh/testing` | **steal** |
| 15 | Error codes and the HTTP mapping | §14 | §21 | **steal** the HTTP-door table only |
| 16 | Health and graceful shutdown | §13 | §20 (`stop()`) | **steal**, with a final checkpoint |
| 17 | Per-endpoint body limit, `sensitive` | §2.1, §15 | §12 rung 0, §28 #7 | **steal** |
| 18 | Typed cache | §13 | none | **skip** |
| 19 | Environments and preview environments | §12 | none | **adapt**: one trust root per environment |
| 20 | Rate limiting, timeouts, retries | §13 (none) | §12 rung 0, §28 #11 | nothing to take |
| 21 | Client generation, OpenAPI | §16 | §9.4 | **EC better** |
| 22 | Auth handler, service-to-service auth | §4 | §7, §9.7, §20 `caller` | **EC better** |

### 21.2 Each gap

**1. Static analysis of resources and who uses them** — steal, extend.
- *Encore* (§2.2): a resource is a named import of `(encore.dev/<pkg>, <Export>)` constructed with
  a literal name and a literal config; usage analysis follows every reference across modules and
  attributes it to the service whose directory holds the file; the result is metadata that drives
  provisioning, per-service IAM (publish, bucket operations) and generated clients; violations
  fail the build. `api()` itself is the identity function: meaning comes from the analyser.
- *EC* (§9.6): the plugin only strips `.server` from device bundles and `.client` from the
  server, plus import protection. It doesn't say what it *knows*.
- *Shape:* the plugin's attribution unit is the **chain step**, not a directory, which is finer
  than Encore's. It should emit a manifest and enforce rules on it:

  | Manifest entry | Used for |
  |---|---|
  | every procedure: route, method, kind, which terminals exist, `auth`/`internal` flags, a build hash | OpenAPI, the server's route table, EC §30.3 #9 (procedure version in the event core) |
  | per step: tables read and written, `secret()`s, topics published, buckets touched | build errors (below), devtools, least-privilege Postgres roles for `.server` code |
  | per `.handler`: calls to non-deterministic sources (`Date.now`, `Math.random`, `crypto.randomUUID`, `Temporal.Now`, `fetch`) | the determinism lint EC §9.5 and §28 #3 ask for, done by the same pass |

  Build errors: a `secret()`, topic publish, bucket write or server-only module reachable from
  `.client` or the device run of `.handler`; a resource declared anywhere but module scope
  (Encore enforces this only for secrets, §2.2); a non-literal name. Learn from Encore's misses:
  report **every** error (its database-outside-a-service error is built and dropped,
  `enc:tsparser/src/legacymeta/mod.rs:638-644`), handle namespace imports, and analyse middleware
  (Encore treats it as an opaque expression).
- *Mesh change:* the manifest's build hash is what lets the authority pick the right handler
  version when it replays a week-old event (EC §30.3 #9).

**2. Side effects only after the authority accepts** — adapt for the mesh.
- *Encore:* `topic.publish()` fires at call time and isn't part of the SQL transaction
  (`pubsub/topic.ts:25-28`; §3). Go has an outbox that inserts the message in the caller's
  transaction and a relay that publishes and deletes (§6.4); TS has none. Exactly-once doesn't
  deduplicate publishes (`pubsub/topic.ts:56-63`).
- *EC:* §28 #8 names `after(() => …)` through a transactional outbox, keyed for idempotency. Not
  designed.
- *Shape:* `after` in the context of both `.server` and `.handler`, recording intent, never
  running it:

  ```ts
  export const create = createInvoice
    .server(async ({ input, db, errors }) => { /* guard */ })
    .handler(async ({ input, db, id, now, principal, after }) => {
      const invoiceId = id();
      await db.insert(invoice).values({ id: invoiceId, /* … */ });
      after(invoiceCreated, { invoiceId, customerId: input.customerId });   // a topic(), §21.2 #3
    });
  ```

  | Where `after` runs | What it does |
  |---|---|
  | device run of `.handler` | nothing leaves the device. At most it records a local "will notify" note for the UI, dropped on refusal |
  | authority replay, verdict `accepted` | inserts outbox rows **in the transaction that writes the verdict** (EC §11.5 step 6, §13.9) |
  | verdict `corrected` | the rows come from the authority's replay; the device's version never existed outside the device |
  | verdict `refused` | the transaction rolls back; no rows |
  | `.server` as the last step (online RPC) | rows commit with the procedure's transaction; a retry with the same idempotency key (EC §9.7) finds the stored answer and adds none |

  Release rows **after the checkpoint carrying the verdict is fsynced** (EC §13.7 "durability"),
  so an authority restored from backup never has sent an email for a verdict it lost. The key is
  `(author, partition, seq, n)`, the same inputs as `id()`; consumers deduplicate on it. Delivery
  stays at-least-once.
- *Mesh change versus Encore:* Encore's effect boundary is the request; syncmesh's is the
  verdict. That is why `after` must exist on `.handler` too: the handler is what the authority
  replays.

**3. Subscriptions as background workers** — adapt.
- *Encore* (§6.1): `new Subscription(topic, name, { handler, maxConcurrency, ackDeadline,
  retryPolicy: { minBackoff, maxBackoff, maxRetries } })`, with `deliveryAttempt` in the context;
  dead letters are promised but only enforced by the cloud (locally the message is dropped after
  the limit).
- *EC:* nothing; scheduled work is `setInterval` (§20).
- *Shape:* `topic<Msg>(name)` and `subscription(topic, name, { handler, retry, concurrency })`
  registered with `createServer({ subscriptions })`. Back them with the outbox table itself (the
  authority already has Postgres): claim with `FOR UPDATE SKIP LOCKED` (Encore's Go relay uses
  plain `FOR UPDATE`, so relays block each other, §6.4), exponential backoff with
  `Temporal.Duration`s, a dead-letter table shown in devtools and through `$recovery`.
- *Mesh change:* a subscriber that writes synced data must write **authority events** (EC §13.9
  "CDC: the authority's own events"), with a `because` (EC §9.9), so devices see them and the
  checkpoint certifies them. A subscriber never writes app tables directly; direct SQL is refused
  by the Postgres roles anyway (EC §13.9).

**4. Cron** — steal, in-process.
- *Encore* (§6.3): `new CronJob(id, { every | schedule, endpoint })`, validated at build time;
  executed by the platform calling the endpoint; **not run locally or when self-hosting**.
- *EC:* `setInterval(() => server.api.issues.sweepStale(…))` (§20); §30.3 #10 says one instance
  runs each job, through the advisory-lock lease.
- *Shape:* `createServer({ cron: [cron("sweep-stale", { every: Temporal.Duration.from({ hours: 1 }), procedure: sweepStale })] })`.
  The target is an internal `.server`-only procedure (#5), run as a system principal. The lease
  from EC §13.7 picks the runner; the last run time is stored so a restarted authority runs a
  missed job once, not N times. It runs in `dev` too.

**5. Internal-only procedures** — steal.
- *Encore* (§5): `expose: false` is the default; such endpoints answer `404` to anything but
  another service or the platform (`core:api/endpoint.rs:770-775`); generated clients omit them.
- *EC:* every route in the router is callable; nothing marks "server code only" (cron targets,
  subscriber targets, admin corrections).
- *Shape:* a contract-level flag, e.g. `procedure().route({ method: "POST", path: "/internal/sweep", internal: true })`.
  The device bundle gets no stub, `contractJson`/OpenAPI omit it, the HTTP door refuses it from
  any caller but the server itself.

**6. Middleware** — adapt.
- *Encore* (§2.4): per-service list, filtered by `target` (tags, auth, expose, raw, stream);
  runs after the gateway's auth and after validation; may change status and headers; passes
  `req.data` to the handler.
- *EC:* §28 #11 "`.use(mw)` with client and server halves, like TanStack's `createMiddleware`".
- *Shape:* `procedure().use(mw)` and `createServer({ middleware: [mw] })`, where `mw` has
  `.client` and `.server` halves and an optional `target: { tags }` read from route tags in the
  prefix. Order: ladder → validation → server middleware → `.server` → replay of `.handler`.
- *Mesh change:* the server half also wraps the **replay**, so it must not write, or replay
  equality breaks and every write is `corrected`; it may refuse (throw a declared error) or add
  context. The device half wraps the device run and can't see secrets. Neither may read a clock
  except through `now`.

**7. Context and dependencies** — adapt.
- *Encore* (§2.3): no DI; resources are module constants; request context is ambient through
  `AsyncLocalStorage` (`currentRequest()`, `getAuthData()`).
- *EC:* explicit context objects per step (§9.5); `createServer({ context })` is open (§28 #11).
- *Shape:* module-level resources (`topic`, `secret`, a Stripe client) are fine **inside `.server`
  code**, because the plugin strips them from devices (#1). `.handler` context stays explicit
  (`db`, `id`, `now`, `principal`, `after`): ambient state there would break determinism. Use
  ambient context only for observability (trace ids, #12).

**8. Secrets** — steal.
- *Encore* (§12): `secret("Name")` at module scope, typed by name, loaded only into services that
  declare it, values per environment type in a provider, refreshed at runtime.
- *EC:* "secrets go in `.server`" (§4, §8.3) and env vars (`process.env.ISSUER_SEED!`, §20).
- *Shape:* `secret("STRIPE_KEY")` from a server entry point; the plugin fails the build when one
  is reachable from device code (#1); missing in production is a boot failure (Encore returns
  `""` locally, `config/secrets.ts:56-63`). The issuer and authority seeds become secrets too.

**9. Migrations** — adapt for the mesh.
- *Encore* (§3): numbered `N_name.up.sql` files (or Drizzle/Prisma output), checked at build
  time, run at startup as a migrator role; the done-marker is appended to the migration's own
  statement; no down migrations; dirty state retried; a template database for tests.
- *EC* (§6 "Evolution"): `schemaVersion` in every event, additive-only within a major, manifest
  hash checked at boot, `ALTER` at boot, a breaking change is a new partition kind plus a `.server`
  migration procedure. §28 #12: a rename or split is not written end to end.
- *Shape:* the authority keeps Encore's model for its own Postgres (Drizzle migrations, the marker
  in the same statement, a lock so one fleet instance migrates, EC §13.7). Devices can't run SQL
  migrations against data they share: their SQLite schema is derived from the synced schema and
  rebuilt at boot (as EC says), and **data** changes are authority writes (a `.server` migration
  procedure emitting authority events), so they reach offline devices as events and are certified
  by a checkpoint.
- *Mesh change:* the authority must still replay week-old events written against the old
  `schemaVersion`; the handler version (#1) and the version window (EC §30.3 #9) decide how.

**10. Files and signed URLs** — adapt for the mesh.
- *Encore* (§9): `Bucket` with `upload`, `signedUploadUrl` / `signedDownloadUrl` (TTL ≤ 7 days),
  `public` buckets behind a CDN, versioning, `notExists` precondition; per-service operation sets.
- *EC* (§19): mesh blobs keyed `(partition, hash)`, chunked, resumable, served only to covered
  peers.
- *Shape:* for the client-to-server profile (EC §30.4), add a storage adapter (S3/GCS) behind the
  same verbs, and a `.server`-only `blobs.uploadUrl(instance, hash)` that checks the grant for the
  partition and signs a URL for the key `partition/hash`.
- *Mesh change:* the blob is stored on the device first and uploaded when a route exists. The
  event that references it carries the hash; the authority **parks** it, like a missing row at
  EC §12 rung 13 ("dependency"), until the object exists and its hash matches, then judges it. Download URLs are
  signed per partition grant, short-lived; a public CDN bucket is only for partitions declared
  public.

**11. Streaming endpoints** — steal.
- *Encore* (§10): `api.streamOut/In/InOut` over WebSocket with a typed handshake.
- *EC:* §28 #11 "live updates for server-only queries: streaming or invalidation".
- *Shape:* a `.server` query whose function returns an `AsyncIterable<Output>`, carried on the
  socket `createServer` already serves (`websocket`, §20); the procedure input is the handshake.
  Bound the queues (Encore's are unbounded, `core:api/websocket.rs:115-174`).

**12. Tracing** — adapt for the mesh.
- *Encore* (§15): every DB query, publish, cache call, bucket call and service call is a span of
  the current request, with no user code, because the context is ambient; a local UI; `sensitive`
  redaction.
- *EC:* `onTelemetry`, devtools panels (§22), OpenTelemetry metrics (§30.3 #10).
- *Shape:* the trace key is the **event id**, not a request. Spans: device commit (local, in
  devtools), each relay hop, each ladder rung at the authority, the `.server` guard, the replay,
  the verdict, the checkpoint, each `after` effect and its subscriber. Emit OpenTelemetry from the
  server; correlation ids chosen by the device are advisory only (EC invariant 8).
- *Mesh change:* one write's trace can span days and devices that never talk to the server
  directly; the timeline view is per operation, not per HTTP request.

**13. Local dev and dashboard** — adapt.
- *Encore:* `encore run` starts Postgres in Docker, NSQ, Redis, a GCS emulator; a dashboard with
  API explorer, traces, DB explorer and bucket browser; an MCP server for agents (§15, §17).
- *EC:* device-side devtools panels (§22).
- *Shape:* a server panel in `@syncmesh/devtools` (ingest, parked, verdicts, checkpoint chain,
  outbox, dead letters, cron runs, traces) and an MCP endpoint over the same data. Don't build an
  infra manager: Vite+ and a compose file cover it.

**14. Tests on real infrastructure** — steal.
- *Encore* (§18): `encore test` runs the project's test script against real Postgres (tmpfs,
  remigrated each run, kept as a template), in-memory buckets; endpoints are callable as plain
  functions. Go adds a cloned database per test and captured publishes; TS doesn't have either.
- *EC* (§22): `@syncmesh/testing` with a mock authority.
- *Shape:* `testMesh({ authority: postgresAuthority() })` cloning a migrated template database per
  test; `published(topic)` returning what `after` released, so a test can assert "refused ⇒
  nothing sent" and "accepted ⇒ sent once"; that pair belongs in the rejection suite.

**15. Errors over HTTP** — steal the mapping.
- *Encore* (§14): 16 codes with a fixed status table; an undeclared throw becomes `internal`, its
  message is hidden and logged.
- *EC* (§21): typed, declared errors and `RefusalReason`s, which is stronger. Missing: which
  HTTP status each `RefusalReason` and declared error gets at the HTTP door and for `.server`-only
  calls, and the rule for undeclared throws.
- *Shape:* a fixed table (`PolicyDenied` → 403, `SchemaViolation` → 400, `Stale`/`Conflict` →
  409, `RateLimited` → 429, `AuthorityUnreachable` → 503 …) and Encore's internal-message rule.
  A refusal that arrives in a checkpoint has no status; it stays a value on the operation.

**16. Health and shutdown** — steal.
- *Encore* (§13): `/__encore/healthz` turns 503 at SIGTERM; keep accepting for the load
  balancer's grace period; drain pub/sub, then gateway, then server; flush traces.
- *EC:* `stop()` only.
- *Shape:* `server.fetch` answers `/syncmesh/healthz`; on stop: 503, stop ingest, finish
  in-flight judgements, **emit and fsync a final checkpoint**, release the checkpoint lease (EC
  §13.7), drain the outbox, exit.

**17. Body limits and sensitive inputs** — steal.
- *Encore:* `bodyLimit` per endpoint (default 2 MiB); `sensitive: true` keeps payloads out of
  traces.
- *EC:* frame limits on links (§12 rung 0) but not per procedure; §28 #7, the procedure input
  replicates to every peer.
- *Shape:* `route({ …, bodyLimit, sensitive: true })` as prefix data. `sensitive` keeps the input
  out of telemetry and, once commitments land (EC §30.3 #7), sends the input body only toward the
  authority.

**18. Typed cache** — skip. The authority's state is certified by checkpoints; a second cache of
it adds a staleness source. A `.server` step may use any Redis client for outside lookups.

**19. Environments** — adapt.
- *Encore:* environment types `production | development | ephemeral | test`, per-type secrets,
  preview environments per PR (cloud only).
- *Mesh change:* a device holds grants and checkpoints signed by one authority key. Each
  environment, including each preview, needs its own issuer and authority keys, and devices must
  refuse a chain from another environment's key (EC §13.7 already refuses an older chain). State
  this in `trust`, and have the plugin bake the environment's public keys into the device build.

**20. Rate limits, timeouts, retries** — nothing to take; Encore has none (§13). EC's per-peer
and per-IP budgets (§12 rung 0) and per-user limits (§28 #11) stay open.

### 21.3 What EC already does better

| EC | Encore |
|---|---|
| Identity checkable offline: signed grants per partition, delegation (§7.3–7.4) | an auth handler called at the gateway on every request; nothing works offline (§4) |
| A call through peers is signed by the device key and the response by the authority; idempotency key `(principal, x-request-id, hash(input))` (§9.7) | service calls sign only meta headers, not the body (`core:api/reqauth/svcauth.rs:195-238`). The gateway strips unverified inbound `x-encore-meta-*` headers (`core:api/gateway/mod.rs:424-464`), but the self-host default service auth is `Noop`, whose `verify` always passes, so an API server reachable without the gateway trusts any `x-encore-meta-userid` (`core:infracfg.rs:404-411`; `svcauth.rs:22-36`). No idempotency keys |
| Declared, typed errors per procedure (`.errors`) and a closed set of `RefusalReason`s (§21) | one `APIError` with a code; the generated client has no per-endpoint error types (§14) |
| The contract is the prefix; any caller imports it; no generation step (§9.1, §9.4) | a code generator per language, run against a parsed app or a cloud environment (§16) |
| Default deny, rules over `old`/`next` rows, read policy (§8) | `expose`/`auth` booleans; authorization is handler code (§5) |
| Every verdict in a signed, hash-chained checkpoint: an audit log by construction (§13.1) | no audit log (§15) |
| Determinism and replay make the authority's outcome reproducible (§4, §9.5) | a handler's effects are whatever happened during the request |
