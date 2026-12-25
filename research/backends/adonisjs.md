# AdonisJS (v7) — backend dossier

**Platform:** AdonisJS 7, a TypeScript MVC framework for Node.js with first-party packages for most
backend concerns. Read from source on 2026-10-06. `@adonisjs/core` 7.6.0 is current; v7 is the
current major (`core:package.json`, dependency list pins `@adonisjs/http-server ^9.3.1`,
`@adonisjs/application ^9.1.0`, `@adonisjs/fold ^11.1.0`).

Each clone is `git clone --depth 1` under `/tmp/<tag-dir>-20261006`.

| Tag | Repo | Package @ version | Commit |
|---|---|---|---|
| `core:` | github.com/adonisjs/core | @adonisjs/core 7.6.0 | `e3534b9d1b8a10cd7dea1b9847d781bf952143b8` |
| `app:` | github.com/adonisjs/application | @adonisjs/application 9.1.0 | `19ea1364f68039d51075ad7c3c42b33adfc634c6` |
| `http:` | github.com/adonisjs/http-server | @adonisjs/http-server 9.3.1 | `3bf3cde3200da459ec8977365cd3435924a258e3` |
| `fold:` | github.com/adonisjs/fold | @adonisjs/fold 11.1.0 | `aef53efbca8eac3a32cf5f3c890eb25caaa97508` |
| `lucid:` | github.com/adonisjs/lucid | @adonisjs/lucid 22.4.2 | `f715bb4ecc8851deba0f6b9aca9b502e65121913` |
| `auth:` | github.com/adonisjs/auth | @adonisjs/auth 10.1.0 | `017ec31da137f71fe64199c933a03d166ff128d2` |
| `bouncer:` | github.com/adonisjs/bouncer | @adonisjs/bouncer 4.0.1 | `20185bebd46cc174413303037d79b6e7e191f055` |
| `limiter:` | github.com/adonisjs/limiter | @adonisjs/limiter 3.0.1 | `d319b537f7dba107b4fabc8e6097a9fe128ec30f` |
| `mail:` | github.com/adonisjs/mail | @adonisjs/mail 10.4.0 | `15136128b97d3ccb9e6aec6abaa00f5681917ec9` |
| `drive:` | github.com/adonisjs/drive | @adonisjs/drive 4.0.0 | `7e59095cfea98f358f8cd84c258f54fc7154ab1e` |
| `fly:` | github.com/flydrive-js/core | flydrive 2.1.0 | `c1bda83dbfb6c5beaa87e1a73cfa66ec68f80ea0` |
| `ally:` | github.com/adonisjs/ally | @adonisjs/ally 6.3.1 | `6ceed3494b1aa88d7a0a22bd9f7bd361fe64b378` |
| `transmit:` | github.com/adonisjs/transmit | @adonisjs/transmit 3.0.2 | `abec99d64083a1af9667a0bb2ddcb950de2177d3` |
| `bn-transmit:` | github.com/boringnode/transmit | @boringnode/transmit 0.4.0 | `baf8a21d5ca3ba450328ff3eeec933c11d9b1e08` |
| `i18n:` | github.com/adonisjs/i18n | @adonisjs/i18n 3.0.1 | `79c22bd2b472bfece976f855d6991607ad32678f` |
| `lock:` | github.com/adonisjs/lock | @adonisjs/lock 2.1.0 | `f1735d9e553130b6ece89ae2c7e34e2f62a6cb52` |
| `verrou:` | github.com/Julien-R44/verrou | @verrou/core 0.5.2 (`packages/verrou`) | `d9d7fa16435f8fdf12dc385d5a78ddcd6ba1ccc8` |
| `cache:` | github.com/adonisjs/cache | @adonisjs/cache 2.1.0 | `a0cd055d8d6698f21291bbf2fd492dfec67b7c95` |
| `bento:` | github.com/Julien-R44/bentocache | bentocache 1.6.1 (`packages/bentocache`) | `6db58835863b22a5490bd3aad1ebfa116c665d2b` |
| `session:` | github.com/adonisjs/session | @adonisjs/session 8.1.0 | `7c2d88917c3ed678b982def80b9701d11fb0f866` |
| `shield:` | github.com/adonisjs/shield | @adonisjs/shield 9.0.0 | `0ae6352f96c1005ceec006953689b44c1997e3a9` |
| `cors:` | github.com/adonisjs/cors | @adonisjs/cors 3.0.0 | `2824389fcdb7f619cd9aeda35b12c34f4adc2027` |
| `vine:` | github.com/vinejs/vine | @vinejs/vine 4.4.0 | `9b920f984cfd7ab548f178ee8c25488ab005e0aa` |
| `health:` | github.com/adonisjs/health | @adonisjs/health 3.1.0 | `67d1f633948b0553dd8bb7dee26b469f774c0805` |
| `env:` | github.com/adonisjs/env | @adonisjs/env 7.1.0 | `cdf15b53c8a922be7846878fc31ca83ae1c1e5a5` |
| `bn-enc:` | github.com/boringnode/encryption | @boringnode/encryption 1.0.1 | `497d2b1d0c134e47a6519371832dc4cadd2016a6` |
| `hash:` | github.com/adonisjs/hash | @adonisjs/hash 10.1.1 | `ed7806239fafce42c748ba3870081670113a594e` |
| `events:` | github.com/adonisjs/events | @adonisjs/events 10.2.0 | `031dd0632eed6dc2076cfabb00cd746c3458b091` |
| `logger:` | github.com/adonisjs/logger | @adonisjs/logger 7.1.1 | `0585667de4a6ea214e6c16df0089f61b72f07b62` |
| `otel:` | github.com/adonisjs/otel | @adonisjs/otel 1.2.3 | `5e60477442da7bb011a5dda4984f616cb5325000` |
| `queue:` | github.com/adonisjs/queue | @adonisjs/queue 0.6.2 | `8204845e694eaee5f8ffb3f1f3d8316ba9c0d0d1` |
| `bq:` | github.com/boringnode/queue | @boringnode/queue 0.8.0 | `bb88316f2e113ad75f92f549c0c6e65065d7639f` |
| `redis:` | github.com/adonisjs/redis | @adonisjs/redis 11.0.0 | `326b9d9ab0eca3714635ca202fd855f1187bea67` |
| `kit:` | github.com/adonisjs/starter-kits (`api/`) | app on @adonisjs/core ^7.5.2 | `8fdf4c08bd172f9958a88a16a7139c391eb99fd8` |
| `japa:` | github.com/japa/runner | @japa/runner 5.3.0 | `fe1e17edfad5141cca4f67ba48f607e2f6e7a37f` |
| `japa-adonis:` | github.com/japa/plugin-adonisjs | @japa/plugin-adonisjs 5.2.0 | `a4273e2d59679852dc7561d7d98f16d97ae80ad5` |

Notes on scope:
- `github.com/adonisjs/encryption` is stale (7.0.0-next.1). Core 7.6.0 re-exports
  `@boringnode/encryption` instead (`core:modules/encryption/main.ts:23`), so `bn-enc:` is the source.
- **Queue and scheduler (October 2026):** there is an official `@adonisjs/queue` 0.6.2 (pre-1.0),
  a thin provider over `@boringnode/queue` (`queue:package.json` "Queue system for AdonisJS powered
  by @boringnode/queue"). Scheduling (cron and intervals) lives inside it (`bq:src/schedule_builder.ts`).
  There is no separate scheduler package.
- `kit:` (the official API starter kit) is used for the shape of user code: it is what `npm init
  adonisjs` produces, so it is the fairest evidence of "how a user writes it".

---

## 1. What it is and its processes

A **framework**, not a platform. You run your own Node.js process; Adonis ships no hosted
services. One codebase starts in one of four environments: `'web' | 'console' | 'test' | 'repl'`
(`app:src/types.ts:33`).

| Process | Entry | What it runs |
|---|---|---|
| HTTP server | `bin/server.ts` → `Ignitor(...).httpServer().start()` (`kit:bin/server.ts:32-41`) | `node:http` server whose handler is `server.handle` (`core:src/ignitor/http.ts:162-179`) |
| Ace CLI | `bin/console.ts` → `ignitor.ace()` (`core:src/ignitor/main.ts:123`) | commands; app created in `'console'` env (`core:src/ignitor/ace.ts:67`) and started only when a command sets `startApp` (`core:src/ignitor/ace.ts:85`) |
| Queue worker | `node ace queue:work` (`queue:commands/queue_work.ts:16-28`) | a long-lived Ace command (`startApp: true, staysAlive: true`, `queue:commands/queue_work.ts:19-21`) that polls an adapter |
| Test runner | `bin/test.ts` → `ignitor.testRunner()` (`core:src/ignitor/main.ts:130`, `core:src/ignitor/test.ts:68`) | Japa |
| Dev server | `node ace serve --hmr` (`core:commands/serve.ts:76-77`) | `@adonisjs/assembler` watches and restarts |

The processes talk only through shared infrastructure: the SQL database (Lucid), Redis (`redis:`),
and buses. Multi-instance fan-out uses `@boringnode/bus` for Transmit
(`bn-transmit:src/transmit.ts:10`, `:167-180`) and a bentocache bus for cache invalidation
(`cache:src/store.ts:60`). The queue worker and the web process share the jobs table or Redis
(`queue:src/drivers.ts:31-54`).

**Application lifecycle** (`app:src/application.ts`), one state machine for all four environments:

| Step | Method | Does |
|---|---|---|
| created → initiated | `init()` (`:733-762`) | instantiate container, run `initiating` hooks, read `adonisrc.ts` |
| initiated → booted | `boot()` (`:788-821`) | `booting` hooks, load `.env` and `config/*`, then every provider's `register()` then `boot()` |
| booted → warmed | `warmUp()` (`:881-897`) | providers' `start()`, `starting` hooks, then import **preloads** (`:894`) |
| → ready | `start(cb)` (`:916-951`) | run `cb` (the HTTP server listens here), providers' `ready()`, `ready` hooks |
| → terminated | `terminate()` (`:1004-1028`) | `terminating` hooks **in reverse** (`:1018`), then providers' `shutdown()` in reverse (`:1021`) |

Providers are classes listed in `adonisrc.ts` with an optional environment filter
(`kit:adonisrc.ts:42-56`, filtered at `app:src/managers/providers.ts:111-117`), with five optional
hooks `register / boot / start / ready / shutdown` (`app:src/types.ts:402-430`,
`app:src/managers/providers.ts:226-335`). Preloads are files imported once the app is booted
(`kit:adonisrc.ts:66-70`): routes, the middleware kernel, validators.

---

## 2. Programming model

**Endpoints** are routes in `start/routes.ts` that point at a closure or a `[Controller, 'method']`
pair (`kit:start/routes.ts:14-37`):

```ts
router.group(() => {
  router.get('profile', [controllers.Profile, 'show'])
  router.post('logout', [controllers.AccessTokens, 'destroy'])
}).prefix('account').as('profile').use(middleware.auth())
```

Controllers are plain classes; methods take the `HttpContext` (`kit:app/controllers/access_tokens_controller.ts:6-17`):

```ts
async store({ request, serialize }: HttpContext) {
  const { email, password } = await request.validateUsing(loginValidator)
  const user = await User.verifyCredentials(email, password)
  const token = await User.accessTokens.create(user)
  return serialize({ user: UserTransformer.transform(user), token: token.value!.release() })
}
```

Router verbs: `get/post/put/patch/delete/any/route`, `group`, `resource`, `on(...).redirect`
(`http:src/router/main.ts:264-417`). Routes are committed once at boot (`http:src/router/main.ts:450`).
The return value of a handler becomes the response body (`http:src/router/executor.ts:44`).

**Context and DI.** `HttpContext` carries `request`, `response`, `logger`, `params`, `route`, and
whatever providers attach (`auth`, `session`, `bouncer`, `i18n`). Packages add fields with
`HttpContext.instanceProperty`/`getter` plus a `declare module` augmentation
(`kit:providers/api_provider.ts:59-68`). `HttpContext.get()` returns the current context through
`AsyncLocalStorage` when `useAsyncLocalStorage` is on (`http:src/http_context/main.ts:64`,
`http:src/define_config.ts:57`, `http:src/server/main.ts:474`).

Dependency injection is the `fold` IoC container: `bind`, `singleton`, `bindValue`, `alias`,
contextual `when(Parent).asksFor(X).provide(...)`, conditional `if(...)`, and `swap/restore` for
tests (`fold:src/container.ts:356, 406, 462, 508, 532, 552, 633, 660`). Classes decorated with
`@inject()` get constructor and method injection (`fold:src/decorators/inject.ts:127`). Each request
gets its own resolver (`http:src/server/main.ts:455`), and the kit binds `HttpContext` and `Logger`
into it (`kit:app/middleware/container_bindings_middleware.ts:12-18`).

**Middleware: three stacks and their exact order.**

```ts
// kit:start/kernel.ts:18-49
server.errorHandler(() => import('#exceptions/handler'))
server.use([ /* runs on every request, even 404s */
  () => import('#middleware/force_json_response_middleware'),
  () => import('#middleware/container_bindings_middleware'),
  () => import('@adonisjs/cors/cors_middleware'),
])
router.use([ /* runs only when a route matched */
  () => import('@adonisjs/core/bodyparser_middleware'),
  () => import('@adonisjs/session/session_middleware'),
  () => import('@adonisjs/shield/shield_middleware'),
  () => import('@adonisjs/auth/initialize_auth_middleware'),
  () => import('#middleware/silent_auth_middleware'),
])
export const middleware = router.named({ auth: () => import('#middleware/auth_middleware') })
```

| # | Stage | Code |
|---|---|---|
| 0 | `Server.handle(req, res)`: reject malformed URIs, make a container resolver and `HttpContext`, wrap in ALS and a `diagnostics_channel` trace | `http:src/server/main.ts:429-492` |
| 1 | **server middleware**, in `server.use` order (frozen at boot) | `http:src/server/main.ts:208-212, 222-226` |
| 2 | route lookup; 404 → `E_ROUTE_NOT_FOUND` | `http:src/server/factories/route_finder.ts:43-58` |
| 3 | **router middleware** (`router.use`), then **group middleware** outermost group first, then **route middleware** (`.use(...)` / named) in declaration order | `http:src/router/route.ts:499-513`; groups `unshift` their middleware onto each route `http:src/router/group.ts:49-58` |
| 4 | the handler, traced; its return value is written | `http:src/router/executor.ts:35-56` |
| 5 | any throw in 1–4 → the app's `ExceptionHandler.handle` (and `report`) | `http:src/server/main.ts:224`, `http:src/router/executor.ts:34` |
| 6 | `finally(writeResponse(ctx))` | `http:src/server/main.ts:231` |

A middleware is a class with `handle(ctx, next, options)`; named middleware take typed options
from the route (`kit:app/middleware/auth_middleware.ts:9-19`, `http:src/define_middleware.ts:31-36`).
There are no separate guards, interceptors or pipes: auth is a middleware, validation is a call
(`request.validateUsing`, `core:providers/vinejs_provider.ts:80-85`), serialization is a
transformer (`kit:app/transformers/user_transformer.ts:4-15`). The middleware stack can be
exercised alone in tests with `server.pipeline([...])` (`http:src/server/main.ts:240`).

---

## 3. Data

**Lucid** is a Knex-based query builder and Active Record ORM (`lucid:src/database/main.ts:43`).
Dialects: PostgreSQL, MySQL, MSSQL, SQLite (better-sqlite3, libsql), Redshift
(`kit:config/database.ts`). Read/write splitting with `replicas.read` / `replicas.write`
(`lucid:src/connection/index.ts:37-83`). Every query can emit `db:query` to the emitter
(`lucid:src/query_reporter/index.ts:17`).

**Models and schema generation.** New in v22: models extend a class **generated from the
migrated database** (`kit:database/schema.ts:1-5` "automatically generated … Run node ace
migration:run to re-generate"), so the model only adds behavior
(`kit:app/models/user.ts:7-9`):

```ts
export default class User extends compose(UserSchema, withAuthFinder(hash)) {
  static accessTokens = DbAccessTokensProvider.forModel(User)
}
```

`migration:run` regenerates it except in production (`lucid:commands/migration/run.ts:109`);
`schema:generate` does it on demand (`lucid:commands/schema_generate.ts`). Hooks are decorators
(`@beforeSave`, `@afterSave`, `@afterCreate` … `lucid:src/orm/decorators/index.ts:134-156`) and run
inside `save()` on the model's `$trx` if it has one (`lucid:src/orm/base_model/index.ts:2066-2109`,
`:1558`).

**Migrations** are classes with `up()` and `down()` (`lucid:src/schema/main.ts:22, 187-188`;
`kit:database/migrations/1768620764696_create_access_tokens_table.ts:3-30`):

```ts
export default class extends BaseSchema {
  protected tableName = 'auth_access_tokens'
  async up() { this.schema.createTable(this.tableName, (table) => { table.increments('id') /* … */ }) }
  async down() { this.schema.dropTable(this.tableName) }
}
```

| Concern | Behavior | Code |
|---|---|---|
| Order | files from `migrations.paths`, sorted by name (natural sort optional) | `lucid:src/migration/source.ts:25-60` |
| Tracking | `adonis_schema` table with `name`, `batch`, `migration_time` | `lucid:src/migration/runner.ts:321` |
| Batches | each `migration:run` is batch `max+1`; `migration:rollback` undoes the last batch, or `--batch` / `--step` | `lucid:src/migration/runner.ts:588-601, 615-672` |
| Concurrency | advisory lock `1` held for the whole run on dialects that support it; `--disable-locks` turns it off | `lucid:src/migration/runner.ts:89-91, 278-303` |
| Transactions | each file in its own transaction unless `static disableTransactions = true` | `lucid:src/schema/main.ts:37`, `lucid:src/migration/runner.ts:160` |
| Raw steps | `this.defer(async (db) => …)` for data changes inside a migration | `lucid:src/schema/main.ts:143` |
| Dry run | `--dry-run` prints SQL, still takes the lock | `lucid:src/migration/runner.ts:86, 275` |
| Production guard | refuses in production without `--force` | `lucid:commands/migration/run.ts:37-38, 130` |
| Commands | `migration:run`, `:rollback`, `:reset`, `:refresh`, `:fresh`, `:status`, `make:migration`, `db:wipe`, `db:truncate`, `schema:dump` | `lucid:commands/migration/*.ts`, `lucid:commands/*.ts` |

**Seeds**: `class extends BaseSeeder` with `static environment = ['development']` filtering
(`lucid:src/seeders/base_seeder.ts:12-13`, `lucid:src/seeders/runner.ts:72-74`). **Factories**:
`factory.define(Model, ({ faker }) => ({…})).state(...).relation(...).build()` then
`.merge()/.create()/.createMany(n)/.makeStubbed()`, with `before/after` hooks
(`lucid:src/factories/main.ts:35`, `lucid:src/factories/factory_model.ts:95-216`,
`lucid:src/factories/factory_builder.ts:428`).

**Transactions.** Managed (`db.transaction(async (trx) => …)` commits or rolls back for you) or
unmanaged (`const trx = await db.transaction()`), with isolation levels up to `serializable`
(`lucid:src/query_client/index.ts:236-266`, `lucid:src/types/database.ts:31-32`). A transaction
opened from a transaction is a savepoint (`lucid:src/transaction_client/index.ts:259-288`).
Commit hooks exist (`lucid:src/transaction_client/index.ts:307-329`):

```ts
after(event: 'rollback' | 'commit', handler: () => void | Promise<void>) {
  this.hooks.add(`after:${event}`, handler)
  return this
}
async commit() {
  try { await this.knexClient.commit(); this.emit('commit', this); this.removeAllListeners() }
  catch (error) { this.removeAllListeners(); throw error }
  try { await this.hooks.runner('after:commit').run(); this.hooks.clear('after:commit') } catch {}
}
```

Three properties follow from that code: the hook is **in memory** (lost if the process dies after
COMMIT), its **errors are swallowed** (`catch {}`, `:328`), and on a **nested** transaction it fires
when the savepoint is released, before the outer transaction has committed (the nested
`TransactionClient` runs the same `commit()`; read from code, not run).

**Branching / preview databases:** n/a — Lucid has none. **Database functions and triggers:** only
through raw SQL in a migration (`this.schema.raw`, `defer`). **Soft deletes:** none in Lucid
(no match for `softDelete` in `lucid:src`).

---

## 4. Identity

`@adonisjs/auth` has three guards, one directory each (`auth:modules/`):

| Guard | Config | What it stores | Code |
|---|---|---|---|
| `session` | `sessionGuard({ useRememberMeTokens, provider: sessionUserProvider({ model }) })` | user id in the session; optional remember-me token in an encrypted cookie | `auth:modules/session_guard/guard.ts:391` login (regenerates the session id `:271`, cookie `:278-279`), `:454` logout, `:519` authenticate |
| `access_tokens` | `tokensGuard({ provider: tokensUserProvider({ tokens: 'accessTokens', model }) })` | opaque bearer token; DB stores only a hash | `auth:modules/access_tokens_guard/guard.ts:203` authenticate, `:281` createToken, `:299` invalidateToken |
| `basic_auth` | `basicAuthGuard(...)` | nothing | `auth:modules/basic_auth_guard/guard.ts` |

(`kit:config/auth.ts:6-37` shows the first two.)

**Access tokens.** `DbAccessTokensProvider.forModel(User, { prefix, type, expiresIn })`
(`auth:modules/access_tokens_guard/token_providers/db.ts:53`). The value is
`<prefix><id>.<secret><crc32>`: the prefix and a CRC32 suffix let secret scanners find leaked
tokens (`auth:modules/access_tokens_guard/access_token.ts:57-71, 125`); the DB keeps only
`sha256(secret)` (`:138`). Tokens carry `abilities: string[]` and `expiresAt`
(`:196-202`). Provider verbs: `create`, `find`, `delete`, `deleteAll`, `all`, `verify` (updates
`last_used_at`), `invalidate` (`db.ts:192-458`). The table is in `kit:database/migrations/1768620764696_create_access_tokens_table.ts:7-25`.

**Passwords.** The `withAuthFinder(hash)` mixin adds `findForAuth(uids, value)` and
`verifyCredentials(uid, password)`, which hashes a dummy password when the user doesn't exist so
timing doesn't reveal it (`auth:src/mixins/lucid.ts:108-150`). Hash drivers: scrypt, argon2,
bcrypt, PHC strings, `needsReHash` (`hash:src/drivers/`, `hash:src/hash.ts:77`).

**Social login (Ally):** OAuth2/OAuth1 drivers for GitHub, Google, Discord, Facebook, LinkedIn
(+OIDC), Spotify, Twitter/X (`ally:src/drivers/`). `ally.use('github').redirect()`, then
`.user()`; state is checked by cookie (`stateMisMatch()` `ally:src/abstract_drivers/oauth2.ts:343`,
thrown as `E_OAUTH_STATE_MISMATCH` at `:436`); PKCE for drivers that declare a verifier cookie
(`:68`); `stateless()` for APIs (`:272`).

**Events.** Guards emit `session_auth:login_succeeded`, `:authentication_failed`,
`:logged_out`, `access_tokens_auth:authentication_succeeded` … (`auth:modules/session_guard/guard.ts:211-256, 395, 489`; `auth:modules/access_tokens_guard/guard.ts:145, 218, 257`), typed through `InferAuthEvents` (`kit:config/auth.ts:48-50`).

**Not present** (no match in `auth:src` or `auth:modules` for mfa, totp, otp, passkey, webauthn,
magic, impersonate): MFA, OTP, passkeys, magic links, anonymous users, SSO/SAML, impersonation, an
admin user API, organizations. Service accounts are just access tokens on some model.

---

## 5. Authorization and tenancy

**Bouncer** (`bouncer:src/bouncer.ts:53`). Two forms:

```ts
export const editPost = Bouncer.ability((user: User, post: Post) => user.id === post.userId)   // bouncer:src/bouncer.ts:95, src/ability.ts:42-55
await bouncer.authorize(editPost, post)                         // throws E_AUTHORIZATION_FAILURE (403)
await bouncer.with(PostPolicy).allows('edit', post)             // class policies
```

- `allows / denies / authorize / execute` (`bouncer:src/bouncer.ts:295-498`), `with(Policy)` (`:214-219`).
- A policy extends `BasePolicy` (`bouncer:src/base_policy.ts:30`) and may define `before(user,
  action, ...args)` that short-circuits and `after(user, action, result, ...args)` that rewrites
  the result (`bouncer:src/policy_authorizer.ts:194-198, 283-284`).
- `AuthorizationResponse.deny(message, status)` lets a rule pick the message and status (e.g. 404
  to hide existence); `.t(key)` translates it (`bouncer:src/response.ts:32, 47, 86`). The
  exception defaults to 403 / `E_AUTHORIZATION_FAILURE` (`bouncer:src/errors.ts:38-43`).
- `{ allowGuest: true }` on an ability or `@allowGuest()` on a policy method (`bouncer:src/ability.ts:37-55`, `bouncer:src/base_policy.ts:60`).
- Abilities are arbitrary async functions over a model instance; nothing restricts their inputs.

Access tokens have `abilities` (`auth:…/access_token.ts:202`), checked by app code.

**Tenancy:** n/a — no organizations, teams, invitations or roles in any first-party package.

---

## 6. Background work

**`@adonisjs/queue` over `@boringnode/queue`.** A job is a class; the constructor is for DI and the
payload is hydrated by the worker (`bq:src/job.ts:12-48, 144`):

```ts
export default class SendEmailJob extends Job<SendEmailPayload> {
  static options = { queue: 'emails', maxRetries: 3 }
  constructor(private mailer: MailerService) { super() }
  async execute() { await this.mailer.send(this.payload.to, this.payload.subject, this.payload.body) }
  async failed(error: Error) { /* after the last attempt */ }
}
await SendEmailJob.dispatch({ to, subject, body }).toQueue('emails').in('5m').priority(1).dedup({ id: `welcome-${userId}` })
```

| Concern | Behavior | Code |
|---|---|---|
| Adapters | `redis`, `database` (Knex via Lucid, or Kysely), `sync`, `fake` | `queue:src/drivers.ts:31-54`, `bq:src/drivers/` |
| Dispatch | `Job.dispatch(payload)` → builder `.toQueue .in .priority .group .dedup .with(adapter) .run()` (awaitable); `dispatchMany` | `bq:src/job.ts:173-226`, `bq:src/job_dispatcher.ts:77-270` |
| Options | `queue, adapter, maxRetries, priority, retry: { maxRetries, backoff }, timeout, failOnTimeout, removeOnComplete, removeOnFail` | `bq:src/types/main.ts:234-310, 395-430` |
| Backoff | `exponential | linear | fixed`, `baseDelay`, `maxDelay` | `bq:src/types/main.ts:417-430`, `bq:src/strategies/backoff_strategy.ts` |
| Context | `this.context.{ jobId, name, attempt, queue … }`, `this.signal` (AbortSignal for timeouts and shutdown) | `bq:src/job.ts:107-130` |
| Idempotency | `dedup({ id, ttl?, extend?, replace? })`: skip, throttle, debounce, replace payload; id prefixed by job name; ≤ 400 chars | `bq:src/job_dispatcher.ts:155-200` |
| Claiming | `SELECT … FOR UPDATE SKIP LOCKED` (SQLite: guarded update) | `bq:src/drivers/knex_adapter.ts:155-190` |
| Stalled jobs | heartbeat; jobs `active` past `stalledThreshold` are recovered or failed | `bq:src/worker.ts:83-84`, `bq:src/drivers/knex_adapter.ts:668-690` |
| Concurrency | `worker.concurrency` (default 1); `queue:work -c` | `bq:src/worker.ts:86`, `queue:commands/queue_work.ts:27-28` |
| Graceful stop | worker listens for SIGINT/SIGTERM and drains (`gracefulShutdown` default true) | `bq:src/worker.ts:30-31, 98, 207-235, 312-332` |
| Dead letters | no separate DLQ: a job ends `failed`, kept per `removeOnFail` | `bq:src/types/main.ts:33-50` |
| DI | jobs are built through the container | `queue:src/utils.ts:39-40` |
| Fakes | `QueueManager.fake()` → `assertPushed / assertNotPushed / assertPushedCount / assertNothingPushed`, disposable | `bq:src/queue_manager.ts:275`, `bq:src/drivers/fake_adapter.ts:102, 142-161` |

**Cron.** `Job.schedule(payload).id('nightly').cron('0 3 * * *').timezone('Europe/Paris').limit(n).run()`
or `.every('1h')`, `.between(from, to)` (`bq:src/job.ts:253-266`, `bq:src/schedule_builder.ts:56-133`).
Schedules are rows in the adapter, upserted by id (`bq:src/drivers/knex_adapter.ts:763-790`), and
each due schedule is claimed by one worker with `FOR UPDATE SKIP LOCKED`
(`bq:src/drivers/knex_adapter.ts:868-889`, `bq:src/worker_session.ts:661`), so N workers run it
once. Commands: `queue:scheduler:list | remove | clear`.

**Delivery semantics:** at-least-once (stalled recovery re-runs a job). **No transactional
outbox:** `JobDispatcher` has no transaction parameter (`bq:src/job_dispatcher.ts:77-270`), and the
database adapter opens its own transactions on the Lucid connection (`bq:src/drivers/knex_adapter.ts:156, 226, 512`),
so a dispatch can't commit atomically with the business write. The only bridge is
`trx.after('commit', () => Job.dispatch(...))`, which is in memory (§3).

**Durable workflows / steps:** n/a — none.

---

## 7. Events and integrations

**Emitter** (`events:src/emitter.ts:31`), built on emittery, in-process only:

```ts
emitter.on('user:registered', [SendWelcomeEmail, 'handle'])   // events:src/emitter.ts:259-267
await emitter.emit('user:registered', user)                    // :376-403, all listeners in parallel
await UserRegistered.dispatch(user)                            // class events, events:src/base_event.ts:46
```

`emitSerial` runs listeners in order (`:405`). An `onError` handler catches listener errors,
otherwise `emit` rethrows (`events:src/emitter.ts:227, 397-402`). `emitter.fake(['user:registered'])`
buffers instead of dispatching and returns an `EventsBuffer` with `assertEmitted`,
`assertEmittedCount`, `assertNotEmitted`, `assertNoneEmitted`, disposable
(`events:src/emitter.ts:580-598`, `events:src/events_buffer.ts:129-240`).

Built-in events: `http:request_completed` (`http:src/server/main.ts:449-467`),
`http:server_ready` (`core:src/ignitor/http.ts:144`), `db:query`, auth events (§4), `mail:sending`
/ `mail:sent` / `queued:mail:error` (`mail:src/mailer.ts:86, 107`,
`mail:src/messengers/memory_queue.ts:52`).

**Pub/sub across processes:** Redis `subscribe / psubscribe / publish` (`redis:src/redis_manager.ts:248-321`).
**Database change events:** none. **Outgoing webhooks / incoming webhook verification:** none (no
match for `webhook` in any `adonis-*/src`). Signed URLs (`request.hasValidSignature(purpose)`,
`http:src/request.ts:1094-1111`) are the nearest primitive for verifying a callback.

---

## 8. Messaging

**Mail** (`mail:src/mail_manager.ts:30`). Transports: SMTP, SES, Mailgun, SparkPost, Resend,
Brevo, Postmark, Cloudflare, JSON (`mail:src/transports/`). Messages are built with a callback or a
class:

```ts
await mail.send((message) => { message.to(user.email).subject('Verify').htmlView('emails/verify', { user }) })
await mail.sendLater(new VerifyEmail(user))    // BaseMail with abstract prepare(): mail:src/base_mail.ts:17, 79
```

`htmlView / textView` render Edge templates; `attach`, `embed`, `icalEvent`
(`mail:src/message.ts:473-899`). **`sendLater` uses an in-memory `fastq` queue, concurrency 10, by
default** (`mail:src/messengers/memory_queue.ts:47`); failures only emit `queued:mail:error`
(`:51-56`). It survives nothing; `mail.setMessenger(...)` plugs in a real queue
(`mail:src/mail_manager.ts:64`).

**`mail.fake()`** swaps every mailer for a `FakeMailer` on a JSON transport and returns it
(`mail:src/mail_manager.ts:147-158`, `mail:src/fake_mailer.ts:527-529`); assertions by mail class
or by message: `assertSent`, `assertNotSent`, `assertSentCount`, `assertQueued`, `assertNotQueued`,
`assertNoneSent`, `assertNoneQueued` (`mail:src/fake_mailer.ts:67-263, 335-511`). It implements
`Symbol.dispose` (`:595`), so `using fake = mail.fake()` restores at scope end.

**SMS, push, in-app notifications:** n/a — none first-party.

---

## 9. Files

**Drive = FlyDrive.** One `Disk` API over `fs`, `s3` (and S3-compatible: R2, Spaces), `gcs`
(`fly:src/disk.ts:32`, `fly:drivers/`):

`put, putStream, get, getStream, getBytes, getArrayBuffer, exists, delete, deleteAll, copy, move,
copyFromFs, moveFromFs, listAll, getMetaData, getVisibility, setVisibility, getUrl, getSignedUrl,
getSignedUploadUrl` (`fly:src/disk.ts:45-252`).

- **Signed downloads:** `getSignedUrl(key, { expiresIn })`. For `fs` disks, `@adonisjs/drive`
  registers a route (`serveFiles: true, routeBasePath`) and serves private files only with a valid
  signature (`drive:src/define_config.ts:199-220`, `drive:src/file_server.ts:65-76`).
- **Signed uploads:** `getSignedUploadUrl(key, { contentType, expiresIn })` (default 30 min) for
  direct-to-bucket PUTs (`fly:drivers/s3/driver.ts:493-499`, `fly:drivers/fs/driver.ts:257-263`).
- **Uploads through the app:** the bodyparser parses multipart with size limits
  (`kit:config/bodyparser.ts`), and `file.moveToDisk(key, disk?)` stores it
  (`drive:providers/drive_provider.ts:50-65`).
- **`drive.fake(disk)`** swaps the disk for a `FakeDisk` writing to a temp dir, with
  `assertExists / assertMissing`, disposable (`fly:src/drive_manager.ts:83-102`, `fly:src/fake_disk.ts:49-72`).

**Not present:** resumable/tus uploads, server-orchestrated multipart, image transforms, virus
scanning, quotas, CDN integration.

---

## 10. Realtime

**Transmit** is Server-Sent Events. `@adonisjs/transmit` adds three routes
(`transmit:src/transmit.ts:29-32`): `GET __transmit/events` (the stream), `POST __transmit/subscribe`,
`POST __transmit/unsubscribe`. The engine is `@boringnode/transmit`:

```ts
transmit.authorize<{ id: string }>('users/:id', (ctx, { id }) => ctx.auth.user?.id === Number(id))  // bn-transmit:src/transmit.ts:114-118
transmit.broadcast('users/1', { type: 'notification' })                                          // :167-180
transmit.broadcastExcept('chats/1', payload, senderUid)                                          // :163
```

- Subscriptions to an authorized channel run the callback on subscribe (`bn-transmit:src/stream_manager.ts:122-124, 147`).
- `broadcast` publishes on a bus (Redis/MQTT via `@boringnode/bus`) and writes to local streams
  (`bn-transmit:src/transmit.ts:167-180`); `broadcastExcept` is **local only** (`:163-165`).
- Keep-alive by `pingInterval` (`:78-82`).
- **No replay.** Frames carry only `data:` (`bn-transmit:src/stream.ts:68-80`); there is no `id:`
  line and no `Last-Event-ID` handling, so a reconnecting client misses what was sent while it was
  away.
- **Presence and database changes to clients:** none.

---

## 11. Functions and compute

n/a — Adonis is a long-running Node.js server (Node ≥ 24 per `queue:package.json` engines). No
serverless or edge runtime, no isolation beyond the process. The request timeout is Node's
`server.timeout` (`http:src/server/main.ts:343`, `http:src/types/server.ts:138-149`).

---

## 12. Configuration, secrets and environments

**Env validation** runs at boot from a preload (`kit:bin/server.ts:34-36`):

```ts
// kit:start/env.ts:14-27
export default await Env.create(new URL('../', import.meta.url), {
  NODE_ENV: Env.schema.enum(['development', 'production', 'test'] as const),
  PORT: Env.schema.number(),
  APP_KEY: Env.schema.secret(),
  APP_URL: Env.schema.string({ format: 'url', tld: false }),
})
```

- `Env.create` loads and validates, typed from the schema (`env:src/env.ts:55-66`); failure throws
  `E_INVALID_ENV_VARIABLES` (`env:src/errors.ts:15-17`).
- `Env.schema.secret()` wraps the value in a `Secret` whose `toString` / JSON hide it until
  `.release()` (`env:src/schema.ts:15-22`; used as `token.value!.release()` in
  `kit:app/controllers/access_tokens_controller.ts:15`).
- File precedence: `.env.<NODE_ENV>.local`, `.env.local` (not in test), `.env.<NODE_ENV>`, `.env`;
  `ENV_PATH` moves the directory (`env:src/loader.ts:64, 91-107`).
- **Identifiers** rewrite values at load: built-in `file:` reads a file (Docker/K8s secrets)
  (`env:src/parser.ts:76-90`); `Env.defineIdentifier(name, fn)` adds others, e.g. a secrets manager
  (`env:src/env.ts:76-116`).
- Config files are `config/*.ts` modules, often `defineConfig(...)` returning lazy
  `ConfigProvider`s resolved against the app (`core:modules/encryption/define_config.ts:86-127`).

**Encryption and key rotation** (`bn-enc:src/encryption.ts:21`). Drivers `aes256gcm`,
`aes256cbc`, `chacha20poly1305`, `aesSiv` (`core:modules/encryption/drivers/`). `keys` is an array:
**the first key encrypts, every key is tried to decrypt** (`bn-enc:src/encryption.ts:30, 55, 62`),
which is rotation without re-encryption. `encrypt(value, { expiresIn, purpose })`, blind indexes
for searchable encrypted columns (`:72-80`), and a `MessageVerifier` for signed values
(`:90`) that backs signed URLs (`http:src/request.ts:1103`). Config: `kit:config/encryption.ts`.

**Environments / preview environments:** n/a beyond `NODE_ENV`.

---

## 13. Reliability

| Concern | Adonis | Code |
|---|---|---|
| **Rate limiting** | `@adonisjs/limiter` on rate-limiter-flexible; stores `redis`, `database`, `memory` | `limiter:src/stores/` |
| — HTTP | `limiter.define('api', (ctx) => limiter.allowRequests(10).every('1 minute').usingKey(ctx.auth.user.id).blockFor('30 mins'))` returns a middleware; `null` = no limit | `limiter:src/limiter_manager.ts:258-315`, `limiter:src/http_limiter.ts:85-189` |
| — code | `limiter.use({ requests, duration })` → `consume`, `attempt(key, fn)`, `penalize(key, fn)` (counts only failures, for login), `block`, `remaining`, `availableIn`; `multi([...])` | `limiter:src/limiter.ts:56-309`, `:100, :151`, `limiter:src/limiter_manager.ts:77-134` |
| — response | 429 with `X-RateLimit-Limit/Remaining/Reset`, `Retry-After` | `limiter:src/errors.ts:25, 64-67` |
| **Caching** | bentocache: `cache.getOrSet({ key, factory, ttl, grace })`, `deleteByTag`, namespaces, L1 memory + L2 (redis, database, file, dynamodb) + bus for L1 invalidation across instances; stampede lock (`lockTimeout`), `softTimeout/hardTimeout`, grace periods with backoff, an L2 circuit breaker | `bento:src/cache/cache.ts:51-329`, `bento:src/types/options/options.ts:35-59`, `bento:src/bento_store.ts:30-48`, `bento:src/circuit_breaker/index.ts`; Adonis wrapper `cache:src/store.ts:24-60` |
| **Locks** | verrou: `locks.createLock(key, ttl)`, `acquire({ retry })`, `acquireImmediately`, `run(fn)`, `extend`, `release`, `forceRelease`, `restoreLock(serialized)` to hand a lock to another process; stores redis, database (knex/kysely), dynamodb, memory | `verrou:src/lock.ts:66-201`, `verrou:src/lock_factory.ts:51-60`, `verrou:src/drivers/` |
| **Timeouts** | Node `server.timeout` only; per-job `timeout` + `AbortSignal` in the queue | `http:src/server/main.ts:343`, `bq:src/job.ts:128` |
| **Retries / circuit breakers** | queue retries (§6); bentocache L2 breaker. No HTTP-client retry helper | — |
| **Graceful shutdown** | `bin/server.ts` maps SIGTERM (and SIGINT under PM2) to `app.terminate()` (`kit:bin/server.ts:37-38`); `terminating` hooks run in reverse, then providers' `shutdown()` in reverse (`app:src/application.ts:1004-1028`); the HTTP process closes its server in a `terminating` hook (`core:src/ignitor/http.ts:76-79`); the queue provider destroys the manager (`queue:providers/queue_provider.ts:58-61`) | — |
| **Health** | `healthChecks.register([new DiskSpaceCheck(), new MemoryHeapCheck(), new DbCheck(), new RedisCheck()])` then `await healthChecks.run()` → `{ isHealthy, status, checks }`; `check.cacheFor('30s')`; `Result.ok / warning / failed` | `health:src/health_checks.ts:136-192`, `health:src/base_check.ts:70`, `health:src/result.ts:42-89`, `lucid:src/database/checks/db_check.ts:18, 59`, `lucid:src/database/checks/db_connection_count_check.ts:19`, `redis:src/checks/redis_check.ts:29` |
| **Readiness vs liveness** | not distinguished; the app exposes whatever route it wants | — |
| **Backpressure** | none at the framework level | — |

---

## 14. Errors

**Model.** Errors are `Exception` subclasses (from `@poppinss/utils`, re-exported by
`core:src/exceptions.ts`) with `static status`, `static code`, and optional `handle(error, ctx)` and
`report(error, ctx)` methods. `createError(message, code, status)` makes one in a line
(`http:src/errors.ts:24-28`):

```ts
export const E_ROUTE_NOT_FOUND = createError<[method: string, url: string]>('Cannot %s:%s', 'E_ROUTE_NOT_FOUND', 404)
```

`response.abort(body, status)` throws `E_HTTP_REQUEST_ABORTED` (`http:src/response.ts:1076-1077`).

**The global `ExceptionHandler`** (`http:src/exception_handler.ts:57`; app subclass
`kit:app/exceptions/handler.ts:4-28`) splits two jobs:

| Job | Behavior | Code |
|---|---|---|
| `report(error, ctx)` | skip `ignoreStatuses = [400, 422, 401]`, `ignoreCodes`, `ignoreExceptions`; call the error's own `report` if any; else log at a level from the status (5xx error, 4xx warn) with `x-request-id` in context | `:94-111, 156-163, 171, 199-212, 392-418` |
| `handle(error, ctx)` | non-objects become 500 (`:139-148`); the error's own `handle` wins (`:429-431`); `E_VALIDATION_ERROR` goes to validation renderers (`:437`); else content negotiation picks HTML, JSON:API or JSON (`:357-364`) | `:423-449` |

What the client receives (JSON, production): `{ message }` with the error's status
(`:225-235`); JSON:API: `{ errors: [{ title, code, status }] }` (`:242-259`); in debug, Youch's
full JSON. Validation errors are 422 with field messages (`vine:src/errors/validation_error.ts:29`).
Status pages render per status range in production (`:76-82, 267-275`). Package errors define their
own `handle`, e.g. auth's 401 `E_UNAUTHORIZED_ACCESS` negotiates JSON or redirect
(`auth:src/errors.ts:21-30, 197`).

---

## 15. Observability

- **Logging:** pino through `@adonisjs/logger`, multiple targets (`logger:src/define_config.ts:40-41`).
  Each request gets `logger.child({ request_id })` (`http:src/server/main.ts:406`) as `ctx.logger`.
- **Request ids:** `request.id()` reads `x-request-id` or generates one when `createRequestId` is
  configured (`http:src/request.ts:183-191`, `http:src/define_config.ts:52-56`).
- **Tracing hooks:** Node `diagnostics_channel.tracingChannel` for request, middleware, route
  handler and exception handler (`http:src/tracing_channels.ts:20-44`), the emitter, the container,
  health checks, Redis, queue and cache (`*/src/tracing_channels.ts` in each package). Zero cost
  without subscribers (`hasSubscribers` checks at `http:src/router/executor.ts:40`).
- **OpenTelemetry:** `@adonisjs/otel` builds a `NodeSDK` (`otel:src/otel.ts:53-55`), OTLP
  destinations for traces, **metrics** and logs (`otel:src/destination_manager.ts:43, 124-125`),
  `@span()` / `@spanAll()` decorators (`otel:src/decorators.ts:56, 100`), helpers `record`,
  `setAttributes`, `setUser`, `injectTraceContext`/`extractTraceContext`
  (`otel:src/helpers.ts:47-214`), a pino preset that stamps trace ids (`:260`), and instrumentation of
  the container and emitter (`otel:src/instrumentations/`). The queue ships `./otel` too
  (`queue:src/otel.ts`).
- **Audit logs, dashboards:** n/a — none.

---

## 16. API surface

- **REST** only, via the router (§2). Named routes and a typed URL builder
  (`http:src/client/url_builder.ts`); `node ace codegen` writes route types without starting the
  server (`core:commands/codegen.ts:7-22`); the kit wires a typed client registry through
  `@tuyau/core` (`kit:adonisrc.ts:3, 113`) — **UNVERIFIED** beyond that import (`@tuyau/core` not cloned).
- **Validation:** VineJS. `vine.create({...})` returns a validator
  (`vine:src/vine/main.ts:115-155`; `kit:app/validators/user.ts:12-26`) that implements **Standard
  Schema** (`vine:src/vine/validator.ts:56, 301`) and exports JSON Schema (`:286`). Lucid adds
  `unique` / `exists` DB rules (`lucid:src/bindings/vinejs.ts:19-28`).
- **Serialization:** transformers (`kit:app/transformers/user_transformer.ts`) and a pluggable
  serializer with pagination metadata (`kit:providers/api_provider.ts:10-59`).
- **OpenAPI:** none (no match for `openapi` in core, http-server, http-transformers, assembler).
- **GraphQL / RPC:** n/a. **Versioning:** route prefixes only (`kit:start/routes.ts:37`).
- **CORS:** `origin` as boolean, list or `(origin, ctx) => …`, `credentials`, `exposeHeaders`,
  `maxAge` (`cors:src/types.ts:28-51`), registered as server middleware (`kit:start/kernel.ts:28`).
- **CSRF (Shield):** token from `_csrf` field or `x-csrf-token` / `x-xsrf-token` header, optional
  `XSRF-TOKEN` cookie, `methods`, `exceptRoutes`, `E_BAD_CSRF_TOKEN` (`shield:src/guards/csrf.ts:21,
  76-150`). Also CSP with nonces, HSTS, X-Frame-Options, nosniff (`shield:src/guards/`). The API kit
  ships CSRF **off** (`kit:config/shield.ts` `csrf.enabled: false`) because it uses bearer tokens.

---

## 17. Operations

- **CLI (Ace):** `serve`, `build`, `test`, `repl`, `add`/`configure` (install and wire a package),
  `generate:key`, `env:add`, `list`, `codegen`, `make:{controller, middleware, provider, preload,
  event, listener, exception, validator, transformer, service, command, test, view}`
  (`core:commands/`, `core:commands/make/`), plus each package's commands (Lucid, queue, session).
  Commands are `BaseCommand` classes with decorated flags (`queue:commands/queue_work.ts:16-28`).
- **Local development:** `serve --hmr` / `--watch` (`core:commands/serve.ts:71-91`).
- **Deployment:** `node ace build` compiles to `build/` (`core:commands/build.ts`); you run
  `node bin/server.js` anywhere Node runs. No platform.
- **Admin dashboard / studio, backups, PITR, import/export:** n/a — none.
- **Self-hosting:** it is the only mode.

---

## 18. Testing

The **fake pattern** is consistent across packages: a manager method `fake()` swaps the
implementation inside the manager, returns an object with assertions, and `restore()` (or
`Symbol.dispose`) puts the real one back.

| Fake | Assertions | Disposable | Code |
|---|---|---|---|
| `mail.fake()` | `mails.assertSent(VerifyEmail, (m) => …)`, `assertQueued`, counts, `messages.*` | yes | `mail:src/mail_manager.ts:147-158`, `mail:src/fake_mailer.ts:67-595` |
| `emitter.fake([events])` | `assertEmitted`, `assertEmittedCount`, `assertNotEmitted`, `assertNoneEmitted` | yes | `events:src/emitter.ts:580-598`, `events:src/events_buffer.ts:129-240` |
| `drive.fake('s3')` | `assertExists`, `assertMissing` | yes | `fly:src/drive_manager.ts:83-102`, `fly:src/fake_disk.ts:49-72` |
| `hash.fake()` | (no assertions; skips the KDF for speed) | yes | `hash:src/hash_manager.ts:107-120` |
| `QueueManager.fake()` | `assertPushed`, `assertNotPushed`, `assertPushedCount`, `assertNothingPushed` | yes | `bq:src/queue_manager.ts:275`, `bq:src/drivers/fake_adapter.ts:102-161` |
| any class | `container.swap(Class, () => fake)` / `restore`; in a Japa test `swap(...)` or `useFake(...)` auto-restores on cleanup | — | `fold:src/container.ts:508-560`, `japa-adonis:src/swap.ts:28-37, 57-65` |

No fakes for limiter, cache, lock or transmit (no `fake(` in those packages); tests use the
`memory` stores instead.

**Time control:** `timeTravel('1 day')` and `freezeTime(date)` test macros, reset on cleanup
(`japa:index.ts:357-370`), implemented with `timekeeper` (`japa:src/helpers.ts:10, 116-133`), which
patches `Date` only.

**Real infrastructure:** `testUtils.db().migrate()`, `.truncate()`, `.seed()`,
`.withGlobalTransaction()` (wraps the test in a transaction that rolls back,
`lucid:src/test_utils/database.ts:47-92`, `lucid:src/database/main.ts:243`);
`testUtils.httpServer().start()` (`core:src/test_utils/main.ts:73`). The API client gets
`loginAs(user)` / `withGuard('api').loginAs(user)` (`auth:src/plugins/japa/api_client.ts:80-91`),
`withSession`, `withFlashMessages` (`session:src/plugins/japa/api_client.ts:153-169`) and
`withCookie` / `withEncryptedCookie` (`japa-adonis:src/extend_api_client.ts:121-191`).

---

## 19. Everything else

- **i18n:** `i18n.locale('fr').t('messages.greeting', data)` with ICU MessageFormat
  (`i18n:src/i18n.ts:188-279`, `i18n:src/messages_formatters/icu.ts:11, 118`), fs loader, number /
  date / relative-time formatters (`i18n:src/formatters/`), a VineJS messages provider
  (`i18n:src/vine_i18n_messages_provider.ts`), and Bouncer `deny().t(key)` (`bouncer:src/response.ts:86`).
- **Search, vectors, AI, feature flags, payments, analytics:** none first-party. The application
  package has an internal `feature_flags.ts` for framework experiments (`app:src/feature_flags.ts`,
  `kit:adonisrc.ts:16`), not product flags.
- **Data erasure (GDPR):** none. Blind indexes (§12) help search encrypted PII.
- **Sessions:** stores cookie, file, redis, memory, database, dynamodb (`session:src/stores/`);
  flash messages (`session:src/session.ts:408-557`).

---

## 20. Public API catalog

| Package | Export | Signature (as declared) | Purpose |
|---|---|---|---|
| `@adonisjs/core/ignitor` | `Ignitor` | `new Ignitor(appRoot, { importer }).tap(fn).httpServer().start()` (`core:src/ignitor/main.ts:36-130`) | boot a process |
| `@adonisjs/application` | `Application` | `init(): Promise<void>; boot(); start(cb); terminate(); terminating(handler): this; listen(signal, cb): this` (`app:src/application.ts:653-1028`) | lifecycle |
| `@adonisjs/fold` | `Container` | `bind / singleton / bindValue / make / call / swap(binding, resolver): void / restore / when` (`fold:src/container.ts:54-739`) | IoC |
| `@adonisjs/fold` | `inject` | `inject(): decorator` (`fold:src/decorators/inject.ts:127`) | constructor/method DI |
| `@adonisjs/http-server` | `Router` | `get/post/…(pattern, handler)`, `group(cb)`, `use(mw[])`, `named(record)` (`http:src/router/main.ts:65-450`) | routes |
| `@adonisjs/http-server` | `Server` | `use(mw[]): this; errorHandler(lazy): this; handle(req, res)` (`http:src/server/main.ts:275-429`) | server stack |
| `@adonisjs/http-server` | `ExceptionHandler` | `handle(error, ctx); report(error, ctx)`; protected `ignoreStatuses`, `statusPages`, `context(ctx)` (`http:src/exception_handler.ts:57-449`) | error → response |
| `@adonisjs/core/env` | `Env.create` | `static async create<Schema>(appRoot: URL, schema: Schema): Promise<Env<…>>` (`env:src/env.ts:55`) | validated env |
| `@adonisjs/core/encryption` | `Encryption` | `encrypt(payload, options?: EncryptOptions): CypherText; decrypt(...)` (`bn-enc:src/encryption.ts:37-62`) | rotation-ready encryption |
| `@adonisjs/lucid/schema` | `BaseSchema` | `up(); down(); defer(cb); static disableTransactions` (`lucid:src/schema/main.ts:22-188`) | migrations |
| `@adonisjs/lucid/factories` | `factory.define` | `define<Model>(model, callback)` (`lucid:src/factories/main.ts:35`) | test data |
| Lucid trx | `after` | `after(event: 'rollback' \| 'commit', handler): this` (`lucid:src/transaction_client/index.ts:307`) | in-memory commit hook |
| `@adonisjs/auth/access_tokens` | `DbAccessTokensProvider.forModel` | `static forModel<TokenableModel>(model, options?)` (`auth:…/token_providers/db.ts:53`) | API tokens |
| `@adonisjs/bouncer` | `Bouncer.ability` | `static ability = createAbility` (`bouncer:src/bouncer.ts:95`) | ability rule |
| `@adonisjs/limiter` | `limiter.define` | `define(name, builder: (ctx) => HttpLimiter \| null): MiddlewareFn` (`limiter:src/limiter_manager.ts:302`) | HTTP throttle |
| `@adonisjs/limiter` | `Limiter.penalize` | `async penalize<T>(key, callback): Promise<[ThrottleException, null] \| [null, T]>` (`limiter:src/limiter.ts:151`) | failure-only limiter |
| `@adonisjs/mail` | `mail.sendLater` / `mail.fake` | `sendLater(callbackOrMail, config?)`; `fake(): FakeMailer` (`mail:src/mail_manager.ts:83, 147`) | email |
| `flydrive` | `Disk` | `getSignedUploadUrl(key, options?)`, `put`, `getSignedUrl` (`fly:src/disk.ts:123-164`) | storage |
| `@adonisjs/queue` | `Job` | `static dispatch(payload): JobDispatcher; static schedule(payload): ScheduleBuilder; abstract execute(): Promise<void>` (`bq:src/job.ts:173-289`) | jobs, cron |
| `@adonisjs/transmit` | `transmit` | `authorize(channel, cb)`, `broadcast(channel, payload?)` (`bn-transmit:src/transmit.ts:114-180`) | SSE |
| `@adonisjs/core/events` | `Emitter` | `emit(event, data): Promise<void>; fake(events?): EventsBuffer` (`events:src/emitter.ts:376, 580`) | in-process events |
| `@adonisjs/cache` | `cache.getOrSet` | `getOrSet<T>(options)` (`bento:src/cache/cache.ts:148`) | cache |
| `@adonisjs/lock` | `Lock.run` | `run<T>(cb): Promise<[true, T] \| [false, null]>` (`verrou:src/lock.ts:125`) | mutex |
| `@adonisjs/core/health` | `HealthChecks` | `register(checks[]); run(): Promise<HealthCheckReport>` (`health:src/health_checks.ts:136-172`) | health |
| `@vinejs/vine` | `vine.create` | `create<Schema>(schema)` → Standard Schema validator (`vine:src/vine/main.ts:115`) | validation |
| `@japa/runner` | `timeTravel`, `freezeTime` | `test.macro(($test, durationOrTime) => …)` (`japa:index.ts:357-370`) | time doubles |

---

## 21. Gaps for syncmesh

EC was read at lines 1–160, §9 (935–1115), §12–13.9, §17–22 (1525–1645), §28–31 (2129–2260), plus
greps for outbox, rate limits, health, shutdown, env, migrations, CSRF and cron.

### 21.1 The constraint that changes every pattern below

In Adonis a side effect fires when the request's code reaches it, or at `COMMIT` (§3). In syncmesh
a `.handler` write lands on the device first and is **judged later**; the verdict
(`accepted`, `corrected`, `refused`) arrives inside a checkpoint (EC §4, §9.5, §13). A device may
run `.handler` days before the authority replays it, and the replay may run more than once (retry,
restart, failover; EC §13.7–13.8). So:

- **Nothing with an outside effect may run in `.handler`** (it runs on the device and again on the
  authority).
- **A `.server` step runs before the verdict** (it is the guard; EC §9.2), so an effect there can
  fire for a write that is then refused by a later rung, or fire twice on retry. EC already lists
  this as open (§28 #8: "It needs `after(() => …)` through a transactional outbox, keyed for
  idempotency").
- **The trigger is the verdict, not the commit.** An effect is due when the authority has decided
  `accepted` or `corrected` and written that decision durably, which is the checkpoint transaction
  (EC §13.1, §13.7 "checkpoints are fsynced before emission").

| Adonis pattern | Fires on | What it must become in syncmesh |
|---|---|---|
| `mail.send(...)` inside a controller (§8) | the call | never inside `.handler`; inside `.server` only through `after()` |
| `mail.sendLater(...)` (in-memory fastq, §8) | process memory | an outbox row written in the verdict transaction; a worker sends it; key = the event's id |
| `trx.after('commit', fn)` (§3) | `COMMIT`, in memory, errors swallowed, early on savepoints | `after(fn)` registered by `.server`/replay, persisted as an outbox row **in the same transaction that records the verdict**, run only for `accepted`/`corrected`, dropped for `refused` |
| `Job.dispatch(...)` (no trx parameter, §6) | its own insert | same outbox; the queue's `dedup({ id })` (`bq:src/job_dispatcher.ts:194`) becomes the idempotency key `(partition, author, seq, n)` |
| `emitter.emit(...)` (in-process, §7) | the call | split in two: device-local signals (`.client`, `onOverruled`, EC §11.3) and server-side "after verdict" effects through the outbox. No in-process server emitter for write events |
| `cache.deleteByTag(...)` (§13) | the call | invalidate when the **checkpoint** that covers the write is emitted, never on ingest: a write above the base isn't final (EC invariant 11) |
| `transmit.broadcast(...)` (§10) | the call | EC's checkpoint chain already is the broadcast; for `.server`-only queries (EC §28 #11), publish "query X changed" after the checkpoint, not after the call |
| `limiter.penalize(key, fn)` (§13) | a failed attempt | counts a `refused` verdict, not a failed request; see 21.2 row "Rate limits" |

### 21.2 Gaps

| # | Capability | What Adonis does (§) | Nearest EC | Verdict |
|---|---|---|---|---|
| 1 | **After-verdict side effects / outbox** | in-memory `trx.after('commit')` with swallowed errors, in-memory `sendLater`, no outbox (§3, §6, §8) | §28 #8 (open), §9.2, §13.1 | **adapt for the mesh.** Add `after` to the `.server` context (EC §9.5 contexts table lists `{ input, db, principal, request?, errors, because }`): `.server(({ input, after }) => { after(() => mail.send(...)) })`. `after` writes an outbox row in the authority's verdict transaction (EC §11.5 "one SQL transaction"); rows for refused events are deleted in the same transaction; a worker drains with `FOR UPDATE SKIP LOCKED` (`bq:src/drivers/knex_adapter.ts:155-190`) and an idempotency key from the event id. Adonis shows what not to copy: in-memory, errors swallowed, firing on a savepoint |
| 2 | **Fakes for side effects in tests** | `mail.fake()`, `emitter.fake()`, `drive.fake()`, `QueueManager.fake()`, all with assertions and `Symbol.dispose`; `container.swap` (§18) | §22 `testMesh({ devices, authority })` with `refuseNext`, `failNext`, `down()`, `advance()` | **steal.** `testMesh` gains `authority.effects` (the outbox, faked): `using effects = mesh.authority.effects.fake()` then `effects.assertNone()` after `refuseNext()`, `effects.assertQueued(key)` after acceptance, and `effects.assertOnce(key)` across a forced retry. This is the assertion EC §28 #8 needs and §22's rejection suite doesn't have. The `using`/`Symbol.dispose` restore is worth copying exactly |
| 3 | **Jobs, cron and one-runner-per-schedule** | `@adonisjs/queue`: `Job.dispatch` with retries, backoff, timeout + `AbortSignal`, dedup, stalled recovery, graceful drain; `Job.schedule().cron()` with schedules claimed by `SKIP LOCKED` so N instances run each once (§6) | §20 ("a scheduled job is plain app code": `setInterval(() => server.api.issues.sweepStale(...))`), §30.3 #10 ("Scheduled jobs reuse the advisory-lock lease"), §9.9 ("`watchdogs` → app code calling a `.server`-only procedure on a timer") | **adapt for the mesh.** EC's `setInterval` runs on every fleet instance and has no retries, no catch-up after downtime, and no shutdown drain. Keep "a schedule calls a `.server`-only procedure" (EC §9.9) but make it a `createServer({ schedules: [{ id, cron, call: () => server.api.issues.sweepStale(...) }] })` option claimed per tick by row lock (or EC's advisory lease), so a `.server` call is the job body and its own idempotency key (EC §9.7) is `(schedule id, tick)`. Don't add a general job queue to syncmesh: the outbox in #1 covers effects; apps can still use any queue from an `after()` |
| 4 | **Middleware with an exact order** | three stacks: server (every request) → router (matched) → group (outer first) → route/named with typed args; one error handler (§2) | §28 #11 ("`.use(mw)` with client and server halves") | **adapt for the mesh.** Steal the ordering rule (outer to inner, declared once, frozen at boot) and typed named-middleware options. But most syncmesh writes don't arrive as HTTP requests: they arrive as events over a mesh link or relay, and the authority replays them (EC §12–13). So a server-half middleware must take the **event's** principal and partition (from the grant), not `request.headers`; `request` is optional exactly as in the `.server` context (EC §9.5 `request?`). Middleware that needs headers can only guard `.server`-only calls |
| 5 | **Server dependencies (DI) and lifecycle hooks** | IoC container with providers `register/boot/start/ready/shutdown`, per-request resolver, `swap` for tests (§1, §2) | §28 #11 ("`createServer({ context })`, typed into `.server`"), §20 | **adapt.** Skip the container and decorators (needs `reflect-metadata`, `kit:bin/server.ts:12`). Take the two useful parts: a typed `context` factory per call (`createServer({ context: ({ principal, request }) => ({ mailer, billing }) })`) and a `swap` equivalent for tests that `testMesh` exposes. The `context` factory must run on the authority's replay path too, not only on HTTP |
| 6 | **Graceful shutdown order** | SIGTERM → `terminating` hooks in reverse → providers' `shutdown` in reverse; HTTP closes in a hook; worker drains (§13) | §20 (`stop()` on the `Server` object), §13.7 (fsynced checkpoints, advisory lease) | **steal, with a mesh order.** EC names `stop()` but not what it does. Specify: stop accepting new links and HTTP → finish judging events already in the ingest batch → emit and fsync the last checkpoint → release the checkpoint-writer lease (so another instance takes over without waiting for expiry) → drain or hand off the outbox → close transports. A `terminating`-style hook list in reverse registration order is the right shape |
| 7 | **Health and readiness** | `HealthChecks` with built-in DB, Redis, disk, heap checks, `cacheFor`, `ok/warning/failed` (§13) | §18 (`$status` is the device's view), §30.3 #10 (OTel metrics list) | **steal.** `server.health()` returning the Adonis report shape with syncmesh checks: storage reachable, checkpoint lag per partition (warning/failed thresholds), ingest backlog, outbox age, checkpoint-writer lease held or not, native signer installed (EC §30.3 #6). Add the liveness/readiness split Adonis lacks: an instance that lost the lease is live but not the writer |
| 8 | **Rate limits** | limiter with keyed buckets, stores, `penalize` for failures only, 429 + headers (§13) | §28 #11 ("Per-user rate limits"), §12 rung 0 (per-peer and per-IP budgets, drop), §21 (`RateLimited` retryable) | **adapt for the mesh.** A `.server`-only call can be throttled exactly like Adonis (`RateLimited`, retryable). An **offline write must not be refused for rate** (invariant 1 and 6: a phone back after a week sends a burst). At ingest, a per-principal limit can only **defer** (backpressure: stop reading the link, leave events above the base) or park, never refuse. `penalize` maps to counting `refused` verdicts per principal, which is a good abuse signal for grant revocation |
| 9 | **Typed env and secret config** | `Env.create(schema)` at boot, `Env.schema.secret()` → `Secret`, `.env.<env>.local` precedence, `file:` identifier for mounted secrets (§12) | §20 (`process.env.ISSUER_SEED!`, `process.env.AUTHORITY_SEED!`), §7.2 ("store the private halves in your secret manager") | **steal.** EC's own server example uses non-null assertions on raw env. A `createServer` option or helper that validates `ISSUER_SEED` / `AUTHORITY_SEED` / `DATABASE_URL` at boot and keeps seeds in a `Secret` (never logged, never serialized into `onTelemetry`) is small and closes a footgun |
| 10 | **Key rotation** | encryption `keys: [new, old]`: first encrypts, all decrypt (§12) | §28 #9 (issuer and authority key rotation, open), §17 (sealed partitions rotate content keys) | **adapt for the mesh.** The "list of keys, first is current" shape fits content keys. Signing keys differ: an offline peer must verify the handover, so it has to be a signed record in the chain, not a config list. Adonis offers nothing for that |
| 11 | **Migrations for synced tables** | Lucid migrator: batches, rollback by batch/step, advisory lock, dry run, `--force` in production, models regenerated from the DB (§3) | §6 "Evolution" (additive-only, `ALTER` at boot, breaking = new partition kind + `.server` migration procedure), §28 #12 (rename/split flow not written), §30.3 #10 | **adapt for the mesh.** Steal: the advisory lock around the run, dry run, the production guard, and a status command. Skip `down()`/rollback for synced tables: devices hold events stamped with a `schemaVersion` (EC §6), so rolling a schema back would orphan writes already in flight. Migrations of synced tables are forward-only and versioned; non-synced app tables can still use Lucid-style migrations |
| 12 | **Seeds and factories** | `factory.define(...).state().relation().createMany()` writing rows (§3) | §22 (`testMesh`), §13.9 ("Direct SQL. Refused by Postgres roles") | **adapt.** In syncmesh a factory can't insert rows (the app role has `SELECT` only, EC §13.9). A factory must produce signed events from a test device through a procedure, or seed a certified snapshot. Same builder API (`.state()`, `.createMany(n)`), different sink |
| 13 | **Errors to HTTP, and report vs respond** | `Exception` with `status`/`code`, global handler split into `report` (log with request id, ignore 4xx) and `handle` (negotiate JSON/JSON:API/HTML), self-handling errors (§14) | §21 (TaggedError, terminal vs retryable) | **steal the split.** EC types errors but doesn't say how they map to HTTP status on the HTTP door, or which ones are logged. Add a fixed table (`InputInvalid` 422, `PolicyDenied`/`Refused` 403, `AuthorityUnreachable` 503, `RateLimited` 429, `IdempotencyConflict` 409) and an `onError` that reports only server faults. Refusals are outcomes, not errors to log |
| 14 | **CSRF and CORS on the HTTP door** | Shield CSRF token/cookie, CORS `origin(origin, ctx)` with credentials (§16) | §7.2 ("A cookie opens the HTTP door and nothing else"), §20 (`caller` reads the session from `request.headers`) | **adapt.** EC authenticates `.server`-only calls over `httpLink` with a cookie, which is CSRF-able from another origin unless something stops it. The grant exchange is safe because the device signs a server nonce (EC §7.2 step 3); the rest of the HTTP door has no stated defense. Either require a non-simple header or the signed authority call (EC §9.7) on every cookie-authenticated `.server` call, and state the CORS policy `createServer` applies |
| 15 | **API tokens and service accounts** | hashed opaque tokens with prefix + CRC32 for secret scanning, abilities, expiry, `last_used_at` (§4) | §7.2 (`jwtSession`, Better Auth), §9.4 ("another service, a CLI, a partner" uses the contract over HTTP) | **adapt.** EC's CLI and partner callers need a non-browser credential that the `caller` hook resolves. That belongs in Better Auth (its API-key plugin, not read here), but the token format idea (prefix + checksum, store only a hash) is worth requiring of whatever is used. A token's abilities should map to grant claims (EC §7.3), not a parallel permission list |
| 16 | **Observability hooks** | request ids on every log line, `diagnostics_channel` tracing channels at zero cost, `@adonisjs/otel` with traces, metrics and logs (§15) | §20 (`onTelemetry`), §30.3 #10 (OTel metrics: checkpoint lag, park depth, replay latency, refusal rate) | **steal.** Publish `tracingChannel('syncmesh:ingest' / 'syncmesh:judge' / 'syncmesh:checkpoint' / 'syncmesh:server-call')` from the authority so any APM can subscribe without syncmesh depending on OTel; keep `onTelemetry` as the typed API. Carry an id through a relayed call (EC §9.7 `x-request-id` is already the idempotency key) into logs |
| 17 | **Realtime for server-only queries** | Transmit: SSE channels with `authorize(channel, cb)`, bus fan-out, no replay (§10) | §28 #11 ("Live updates for server-only queries: streaming or invalidation") | **adapt.** The channel-plus-authorize shape is a reasonable model for invalidating `.server` query results, but Transmit's lack of `id:`/replay is the failure EC avoids everywhere else. Publish invalidations as checkpoint-numbered messages so a reconnecting client asks "since checkpoint n" |
| 18 | **Signed upload URLs for blobs** | `getSignedUploadUrl` direct-to-bucket, signed downloads for private files, `drive.fake()` (§9) | §19 (blob verbs, served by partition grant) | **adapt.** A thin client (EC §3) or a phone on cellular may want to put a blob straight into object storage. Blob identity is a content hash and access is per partition, so the authority must hash-check the object after upload before it references it. Skip image transforms and CDN until asked |
| 19 | **Cache with tags and cross-instance bus** | bentocache L1/L2/bus, `getOrSet` with grace and stampede lock, `deleteByTag` (§13) | none on the server (EC §30.3 #10 mentions only incremental views) | **adapt.** Useful for `.server` reads that call out (credit limits in EC §9.3). Rule: cache keyed by checkpoint number or invalidated on checkpoint emission, never on ingest |
| 20 | **i18n of refusal reasons** | ICU messages; Bouncer `deny().t(key)` (§19) | §8 `because`, §21 `RefusalReason` | **skip** in the engine. `RefusalReason` is a closed enum and `because` is data; translation belongs in the app's `onOverruled` handler |
| 21 | **Social login, sessions, hashing, MFA** | Ally, sessions, hash drivers; no MFA/passkeys (§4) | §7.2 (Better Auth) | **skip.** Better Auth covers more of this than Adonis does |

### 21.3 What EC already does better

- **Authorization offline.** Bouncer abilities are arbitrary async functions over a loaded model
  (§5); they can't run on a phone against another phone's write. EC's `permissions` read only
  deterministic inputs (`old`, `next`, claims) so every peer agrees (EC §4, §8), with default deny.
- **Realtime that survives disconnects.** Transmit has no event ids and `broadcastExcept` is local
  only (§10). EC's checkpoint chain is numbered, signed and resumable by cursor (EC §13.1, §18).
- **Idempotency of calls.** Adonis has none for HTTP; only queue jobs have `dedup` (§6). EC keys
  every travelled server call by `(principal, x-request-id, hash(input))` and records failures
  (EC §9.7).
- **Contracts and OpenAPI.** Adonis has no OpenAPI and relies on codegen for typed routes (§16).
  EC's prefix-is-the-contract, `contractJson` and `openapi()` (EC §9.1, §9.4) are ahead.
- **Time in tests.** `timeTravel` patches `Date` through timekeeper (§18); EC's mock authority
  `advance(duration)` takes a `Temporal.Duration` and is part of the harness (EC §22).
- **Typed outcomes.** Adonis maps everything to an HTTP status; EC gives each write exactly one
  typed final outcome, persisted until claimed (EC invariant 5, §11.3 `onOverruled`).
- **One writer per partition.** Adonis has no answer to "which instance writes"; EC's
  advisory-lock lease (EC §13.7) is the same mechanism Lucid uses for migrations (§3), applied to
  the hot path.

### 21.4 Couldn't verify

- `timekeeper`, `rate-limiter-flexible`, `@poppinss/middleware` (the runner behind every stack),
  `@poppinss/utils` `Exception`, Youch and `@tuyau/core` were not cloned; behavior attributed to
  them is from the Adonis call sites only.
- The nested-transaction `after('commit')` timing (§3) is read from code, not run.
- The S3 signed-upload method shares a code comment mentioning GCS (`fly:drivers/s3/driver.ts:497`);
  which presigner it calls past line 499 was not traced.
- Whether `@adonisjs/queue` 0.6.2 is marked stable for production is **UNVERIFIED**; the version
  is pre-1.0.
