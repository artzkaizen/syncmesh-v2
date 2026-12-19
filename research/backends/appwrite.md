# Appwrite — backend dossier

**Platform:** Appwrite, a self-hosted backend-as-a-service written in PHP 8.5 on Swoole 6.

| Tag | Repo | Commit | Clone path | Version |
|---|---|---|---|---|
| `aw:` | https://github.com/appwrite/appwrite | `6075df46959c8284926e72924aade1f44f66207f` (2026-10-06) | `/tmp/appwrite-20261006` | server `2.3.0` (`APP_VERSION_STABLE`, aw:app/init/constants.php:103) |
| `udb:` | https://github.com/utopia-php/database | `1c99c2179d13f79476a51dd3b73ecc0025058d14` | `/tmp/utopia-database-20261006` | `7.4.0`, the exact version in aw:composer.lock |
| `umig:` | https://github.com/utopia-php/migration | `1cacecb310251f7a7abf15009680a2f5b8991f80` | `/tmp/utopia-migration-20261006` | `2.0.8`, the exact version in aw:composer.lock |
| `sdkgen:` | https://github.com/appwrite/sdk-generator | `f9496327d52f1d2c6192f407e513873a029d3ff3` (2026-10-06, `main`) | `/tmp/sdk-generator-20261006` | `main`; aw:composer.lock pins `5.0.1` |

Most Utopia libraries are no longer separate Composer dependencies. They live inside the Appwrite
repo under `aw:packages/<name>` and are autoloaded from there (aw:composer.json:24-71; the list of
absorbed packages is aw:AGENTS.md "Layout"). That includes `queue`, `messaging`, `abuse`, `http`,
`platform`, `di`, `storage`, `lock`, `cache`, `audit`, `span`, `telemetry`, `websocket`, `mqtt` and
`bus`, so those are cited as `aw:packages/...`. Only `utopia-php/database` and
`utopia-php/migration` are still external (aw:composer.json:150-151) and were cloned.

Other pinned components: the Open Runtimes executor image `openruntimes/executor:0.29.0`
(aw:docker-compose.yml:1749), `appwrite/php-runtimes 0.20.*` (aw:composer.json:139), Redis
`7.4.7` (aw:docker-compose.yml:1930), ClickHouse `26.4.3` (aw:docker-compose.yml:1695).

---

## 1. What it is and its processes

Appwrite is a **platform**: one Docker Compose deployment that serves auth, databases, storage,
functions, sites, messaging and realtime to apps through REST, GraphQL, WebSocket and MQTT. App
code doesn't run inside Appwrite's process. It runs in the client (SDKs) or in Functions (separate
containers).

**Processes.** One image runs in several roles, chosen by entry script:

| Process | Entry | What it does |
|---|---|---|
| HTTP API | `app/http.php` (aw:Dockerfile:123) | Swoole HTTP server; `_APP_CPU_NUM × _APP_WORKER_PER_CORE` (default 6) workers (aw:app/http.php:63-76). Every request gets a child DI container and a fresh `Http` app (aw:app/http.php:476-495) |
| Realtime | `app/realtime.php` | Swoole WebSocket server; each worker subscribes to the Redis pub/sub channel `realtime` (aw:app/realtime.php:630) |
| MQTT | `app/mqtt.php` | an MQTT broker on TCP 1883 and WebSocket 8083 (aw:app/mqtt.php:218-221). "Appwrite clients never PUBLISH; messages are produced by the Messaging worker" (aw:app/mqtt.php:235) |
| Workers | `app/worker.php` via `bin/worker` (aw:bin/worker:3) | consume Redis queues. One process runs every queue by default, or one container per queue with the `separate` profile (aw:docker-compose.yml:436, 658-1396). Queue names and coroutine counts are in aw:app/config/workers.php:13-140 |
| Tasks | `app/cli.php` via `bin/<task>` | schedulers (functions, executions, messages), maintenance, interval, migrate, specs, sdks, doctor (aw:src/Appwrite/Platform/Tasks/) |
| Executor | `openruntimes/executor:0.29.0` | starts runtime containers through the Docker socket (aw:docker-compose.yml:1749-1764) |
| Orchestrator | `open-runtimes/orchestrator:2.2.2` | runtime control plane (aw:docker-compose.yml:1795) |
| Side services | assistant, browser (screenshots), autogravity (image focal points), geo, embedding (aw:docker-compose.yml:1665-1727, 1917) |
| Stores | Postgres (default), MariaDB or MongoDB; Redis; ClickHouse for usage and execution logs (aw:docker-compose.yml:1694-1930) |

**How they talk.**
- HTTP to workers: Redis queues. `Event::trigger()` calls `$this->publisher->publish($queue, $payload)` (aw:src/Appwrite/Event/Event.php:353-367). Queue names are `v1-webhooks`, `v1-functions`, `v1-mails`, `v1-messaging`, `v1-deletes`, `v1-audits`, `v1-builds`, `v1-migrations` and others (aw:src/Appwrite/Event/Event.php:12-46).
- HTTP to realtime: Redis pub/sub, not a queue. `Realtime::send()` does `getPubSubPool()->publish('realtime', json_encode([...]))` (aw:src/Appwrite/Messaging/Adapter/Realtime.php:533-554).
- Inside one process: an event bus (`Utopia\Bus`) with four listeners (aw:app/listeners.php:8-13).
- Workers to runtimes: HTTP calls to the executor (aw:src/Executor/Executor.php:99-189).
- Every Redis use goes through named connection pools: `publisher`, `pubsub`, `cache`, `lock`, `abuse` (aw:app/init/registers.php:102-134).

## 2. Programming model

Appwrite is not a framework for your backend; this section describes how Appwrite's own endpoints
are written, which is the closest thing it has to a programming model. User code runs as Functions
(§11).

**Two endpoint styles, one router.**

Legacy controllers call `Utopia\Http\Http` statics (aw:app/controllers/api/account.php:982-1030):

```php
Http::post('/v1/account/sessions/email')
    ->alias('/v1/account/sessions')
    ->groups(['api', 'account', 'auth', 'session'])
    ->label('event', 'users.[userId].sessions.[sessionId].create')
    ->label('scope', 'sessions.write')
```

Modules declare one `Action` class per endpoint (aw:src/Appwrite/Platform/Modules/Teams/Http/Teams/Create.php:30-76):

```php
$this->setHttpMethod(Action::HTTP_REQUEST_METHOD_POST)->setHttpPath('/v1/teams')
    ->groups(['api', 'teams'])->label('event', 'teams.[teamId].create')->label('scope', 'teams.write')
```

- `Action::param(string $key, mixed $default, Validator|callable $validator, string $description = '', bool $optional = false, array $injections = [], …)` (aw:packages/platform/src/Action.php:145), plus `inject`, `label`, `callback` (aw:packages/platform/src/Action.php:127-205).
- `Platform::initHttp` turns each Action into an `Http` route or hook by type: `Init`, `Shutdown`, `Error`, `Options` or a route (aw:packages/platform/src/Platform.php:74-121; types at aw:packages/platform/src/Action.php:30-42). So a module can also add lifecycle hooks, e.g. the S3 module's shutdown hooks (aw:src/Appwrite/Platform/Modules/S3/Http/Shutdown/Events.php).
- 596 module routes and 58 legacy routes exist (counted with `grep setHttpPath` / `^Http::(get|post…)`); 26 modules (aw:src/Appwrite/Platform/Modules/).

**Behaviour is declared by labels, not code.** A route says what it is with labels; the shared hooks
read them and do the work:

| Label | Read by | Effect |
|---|---|---|
| `scope` | auth init hook | caller's scopes must intersect (aw:app/controllers/shared/api.php:531-534) |
| `abuse-limit`, `abuse-key`, `abuse-time`, `abuse-reset` | abuse init hook / shutdown | rate limit (aw:app/controllers/shared/api.php:568-640, 959-1002) |
| `event` | event init + shutdown | queues webhooks, functions, realtime (aw:app/controllers/shared/api.php:684-687, 889-957) |
| `audits.event`, `audits.resource` | audit init + shutdown | audit log (aw:app/controllers/shared/api.php:689-707, 1004-1074) |
| `usage.resource` | usage hooks | metrics |
| `cache`, `cache.resource`, `cache.params` | cache init + shutdown | file-backed response cache (aw:app/controllers/shared/api.php:711-826, 1076-1153) |
| `sdk` (`new Method(...)`) | spec generator | SDK method, auth types, responses (aw:src/Appwrite/SDK/Method.php:40-59) |
| `origin` | CORS/CSRF hook | `'*'` skips the origin check (aw:app/controllers/general.php:1089-1100) |

**Dependency injection.** `Utopia\DI\Container::set(string $id, callable $factory, array $dependencies = [])`
(aw:packages/di/src/Container.php:50). A global container holds process-wide resources
(aw:app/init/resources.php:77-477). A per-request closure registers `project`, `user`, `session`,
`apiKey`, `dbForProject`, `queueForEvents` and the rest (aw:app/init/resources/request.php:73-1160).
An action asks for them by name with `->inject('queueForEvents')`.

**Request order** (`Http::execute`, aw:packages/http/src/Http.php:570-693):

1. Global `*` init hooks, then each route group's init hooks, in registration order (aw:packages/http/src/Http.php:629-645).
2. The action, unless a hook already sent the response (e.g. a cache hit) (aw:packages/http/src/Http.php:647-650).
3. Group shutdown hooks, then global shutdown hooks (aw:packages/http/src/Http.php:652-668).
4. On any throw: group error hooks, then global error hooks, and **no shutdown hook runs** (aw:packages/http/src/Http.php:669-693).

For a route in group `api`, the init hooks run in this order:

| # | Hook | Source |
|---|---|---|
| 1 | usage context (path, SDK, geo) | aw:app/controllers/general.php:805-851 |
| 2 | admin-mode check (first resolution of `project`) | aw:app/controllers/general.php:865-873 |
| 3 | router (custom domains, function/site proxy), request filters by `x-appwrite-response-format`, locale, response filters, HTTPS redirect | aw:app/controllers/general.php:888-1060 |
| 4 | CORS headers; CSRF: an `Origin` header without `x-appwrite-key` must pass the origin validator | aw:app/controllers/general.php:1067-1101 |
| 5 | automatic TLS for main domains | aw:app/controllers/general.php:1106-1210 |
| 6 | auth: guests/users role, API key role and scopes, admin roles, impersonation guard, service toggles, scope check, blocked user, MFA | aw:app/controllers/shared/api.php:48-566 |
| 7 | rate limit | aw:app/controllers/shared/api.php:568-640 |
| 8 | event, audit and cache setup | aw:app/controllers/shared/api.php:642-827 |
| 9 | module `api` init actions, then other groups (`auth`, `session`) | aw:app/controllers/shared/api/auth.php:34-80 |

Shutdown hooks for `api`, in order: usage status, **events** (realtime, functions, webhooks),
`abuse-reset`, audits, cache write, usage publish, onboarding (aw:app/controllers/general.php:853-863;
aw:app/controllers/shared/api.php:889-1345). The response body is already sent when they run:
`Response::json()` calls `send()` (aw:src/Appwrite/Utopia/Response.php:697-707).

## 3. Data

**Access.** `Utopia\Database\Database` over adapters for MariaDB, MySQL, Postgres, SQLite, MongoDB,
Redis, an in-memory one and a connection pool (udb:src/Database/Adapter/). Documents, not SQL:
`createDocument(string $collection, Document $document): Document`,
`updateDocument(string $collection, string $id, Document $document): Document`,
`find(string $collection, array $queries = [], string $forPermission = Database::PERMISSION_READ): array`
(udb:src/Database/Database.php:5769, 6354, 8786). Queries are objects (`Query::equal`,
`Query::search` for full-text, udb:src/Database/Query.php:20). Appwrite exposes four database
types to users: legacy Databases, TablesDB, DocumentsDB and VectorsDB, with an
`/v1/embeddings/text` endpoint backed by the `appwrite/embedding` container
(aw:src/Appwrite/Platform/Modules/Databases/Http/Embeddings/Text/Create.php:44;
aw:docker-compose.yml:1917-1922).

**Tenancy in storage.** One physical database can hold many projects with `setSharedTables(true)`
and `setTenant(...)` (udb:src/Database/Database.php:1383, 1398).

**Schema changes by users are async.** Creating an attribute writes a metadata row with
`'status' => 'processing', // processing, available, failed, deleting, stuck` and enqueues
`DATABASE_TYPE_CREATE_ATTRIBUTE` (aw:src/Appwrite/Platform/Modules/Databases/Http/Databases/Collections/Attributes/Action.php:383, 481-484).
The databases worker runs the DDL and flips the status to `available` or `failed`
(aw:src/Appwrite/Platform/Modules/Databases/Workers/Databases.php:209, 221). That worker queue runs with
one coroutine: "databases must stay at 1 (ordered writes / adapter locks)" (aw:app/config/workers.php:8).

**Platform migrations** (Appwrite's own schema): one PHP class per major version,
`V15` … `V25`, mapped from release numbers in `Migration::$versions`
(aw:src/Appwrite/Migration/Migration.php:39-105). Each class implements `execute()`
(aw:src/Appwrite/Migration/Migration.php:524) with helpers such as `createAttributesFromCollection`
and `forEachDocument` (aw:src/Appwrite/Migration/Migration.php:175, 297). `bin/migrate` loops over
every project, logs a failure and continues (aw:src/Appwrite/Platform/Tasks/Migrate.php:106-126).
There is **no rollback**: no `down()` exists anywhere under `src/Appwrite/Migration` (grep).
Platform collections are declared as PHP arrays in `app/config/collections/` (aw:app/config/collections.php).

**User data migrations** are a product (`/v1/migrations/{appwrite,firebase,supabase,nhost}`,
CSV and JSON import/export; `grep setHttpPath src/Appwrite/Platform/Modules/Migrations`), run by the
migrations worker on `utopia-php/migration`: sources Appwrite, CSV, Firebase, JSON, NHost, Supabase
(umig:src/Migration/Sources/); destinations Appwrite, CSV, JSON, Local
(umig:src/Migration/Destinations/); `Transfer::run(...)` and `getStatusCounters()`
(umig:src/Migration/Transfer.php:232, 328).

**Seeds, branching, preview databases:** none. Site and function previews exist per Git branch or
PR (§17), but they share the project's database.

**Database "triggers".** No SQL triggers. The Database object has in-process listeners:
`on(string $event, string $name, ?callable $callback)` (udb:src/Database/Database.php:827), fired
synchronously, not deferred to commit (udb:src/Database/Database.php:1009-1027). Appwrite uses one
to fire `users.[userId].create` functions, webhooks and realtime at write time
(aw:app/init/resources/request.php:737-772, 847-855).

**Transactions.**
- Internal: `withTransaction(callable)` retries twice with 50 ms then 100 ms back-off, except for
  duplicate, restricted, authorization, relationship, conflict, limit and timeout errors, which
  rethrow at once (udb:src/Database/Adapter.php:447-487).
- **User-facing transactions** (`/v1/databases/transactions`, also for TablesDB, DocumentsDB,
  VectorsDB). `createTransaction` takes `ttl` seconds, default 300, range 60–3600
  (aw:src/Appwrite/Platform/Modules/Databases/Http/Databases/Transactions/Create.php:54;
  aw:app/init/constants.php:122-125), at most 100 operations. Each write endpoint takes an optional
  `transactionId` and then **stages** the operation in a `transactionLogs` collection instead of
  applying it (aw:src/Appwrite/Platform/Modules/Databases/Http/Databases/Collections/Documents/Create.php:135, 403-444).
  `updateTransaction(commit: true)` sets the status to `committing`, replays the log in order inside
  one `withTransaction`, then marks it `committed`; a duplicate or conflict marks it `failed` and
  returns `TRANSACTION_CONFLICT` (aw:src/Appwrite/Platform/Modules/Databases/Http/Databases/Transactions/Update.php:143-372).
  **Only after the commit** does it build and fire the events for every staged operation: realtime,
  functions and webhooks (aw:src/Appwrite/Platform/Modules/Databases/Http/Databases/Transactions/Update.php:393-560).
  All operations must target one physical database (aw:…/Transactions/Update.php:218-220).
- **Optimistic concurrency.** A client sends `x-appwrite-timestamp`
  (aw:app/init/resources/request.php:979-991). Under `withRequestTimestamp`, an update throws
  `ConflictException('Document was updated after the request timestamp')` when the stored
  `$updatedAt` is newer (udb:src/Database/Database.php:1037-1047, 6543-6545).
- **Atomic operators.** `increaseDocumentAttribute` (udb:src/Database/Database.php:7774) and
  staged `increment`/`decrement` in transactions (aw:…/Transactions/Update.php:287-292).

## 4. Identity

Short-path key for this section: `account.php` = aw:app/controllers/api/account.php;
`request.php` = aw:app/init/resources/request.php; `shared/api.php` = aw:app/controllers/shared/api.php;
`Users/…`, `Account/…`, `Teams/…`, `Project/…` = aw:src/Appwrite/Platform/Modules/<that>/Http/….

**Sign-in methods.** Each can be switched off per project: email-password, magic-url, email-otp,
anonymous, invites, jwt, phone (aw:app/config/auth.php:5-55). The `auth` hook enforces the switch
through the route label `auth.type` (aw:app/controllers/shared/api/auth.php:61-107).

| Method | Endpoint | Detail |
|---|---|---|
| Email + password | `POST /v1/account`, `POST /v1/account/sessions/email` (account.php:286, 982) | default hash Argon2id, memory 7168, time 5 (request.php:90-102); old hashes re-hashed to Argon2id on sign-in (account.php:1113-1126) |
| Imported hashes | `/v1/users/{argon2,bcrypt,md5,sha,scrypt,scrypt-modified,phpass}` (aw:src/Appwrite/Platform/Modules/Users/Http/Users/Argon2/Create.php:35 and siblings) | algorithms registered in aw:packages/auth/src/Proofs/Password.php:50-59 |
| Magic URL | `POST /v1/account/tokens/magic-url` (account.php:2426) | 64-char secret, stored hashed, valid 1 h (account.php:2580-2596; aw:app/init/constants.php:191) |
| Email OTP | `POST /v1/account/tokens/email` (account.php:2762) | 6-digit code, 15 min (account.php:2935-2942) |
| Phone OTP | `POST /v1/account/tokens/phone` (account.php:3221) | 6-digit code, 15 min; `auths.mockNumbers` for test numbers (account.php:3343-3358) |
| Custom token | `POST /v1/users/:userId/tokens` with a server key (Users/Users/Tokens/Create.php:36-83) | the server proves identity its own way, then the client trades the token for a session via `POST /v1/account/sessions/token` (account.php:1341) |
| OAuth2 / OIDC | `GET /v1/account/sessions/oauth2/:provider` (account.php:1386) | ~50 providers (aw:app/config/oAuthProviders.php); state nonce in a host-only cookie checked with `hash_equals` (account.php:1474-1486, 1706-1710); PKCE for some providers (aw:src/Appwrite/Auth/OAuth2/PKCE.php) |
| Native ID token | `POST /v1/account/sessions/id-token` (Account/Account/Sessions/IdToken/Create.php:62) | verifies Apple/Google ID tokens against JWKS (…/IdToken/Create.php:164-165) |
| Anonymous | `POST /v1/account/sessions/anonymous` (account.php:1176) | provider `anonymous`; 50 per IP (account.php:1199-1200, 1273) |
| JWT | `POST /v1/account/jwts` (account.php:3437) | HS256 with `_APP_OPENSSL_KEY_V1`, `{projectId, userId, sessionId}`, 0–3600 s, default 900 (account.php:3458-3490) |

Passkeys/WebAuthn and SAML: **not present** (case-insensitive grep for `webauthn|passkey|saml`
over `app`, `src`, `packages`). Enterprise SSO is OIDC providers only (`oidc`, `okta`, `keycloak`,
`auth0`, `authentik`, `fusionauth` in aw:app/config/oAuthProviders.php).

**Anonymous → real account.** An anonymous user can later attach an email/password or an OAuth
identity. The OAuth redirect route sets `session.allowActive = true` so it can run while a session
exists (account.php:1566) and replaces the current session (account.php:1806-1816).

**Sessions.**
- Stored in `sessions` with the secret hashed (SHA-256) and the attribute also encrypted
  (aw:app/config/collections/common.php:816, 899-907; request.php:104-109). Each session records
  its `factors` and `mfaUpdatedAt` (account.php:167-195).
- Cookie `a_session_<projectId>` (httpOnly, SameSite=None) holding base64 JSON `{id, secret}`
  (account.php:268-271; aw:packages/auth/src/Store.php:56-76). Server-side rendering sends the same
  value in `x-appwrite-session` (request.php:470-475).
- Lifetime `auths.duration`, default one year (aw:app/init/constants.php:181). At most
  `auths.maxSessions` per user, default 10, the oldest trimmed after each sign-in
  (shared/api.php:851-883).
- **Refresh:** `PATCH /v1/account/sessions/:sessionId` extends `expire` and refreshes the OAuth
  provider token (account.php:874-950).
- **Revocation:** delete one, delete all (`DELETE /v1/account/sessions`, account.php:633), or the
  admin routes. A password change calls `invalidateAuthentication` and deletes every session
  (aw:src/Appwrite/Utopia/Database/Documents/User.php:194-214).
- **Per-request resolution** (request.php:434-587): cookie, then `x-appwrite-session`, then
  `x-fallback-cookies`; or `x-appwrite-jwt`, which must still point at an active session
  (request.php:516-551; User.php:164-174).
- **Session alerts** (email on a new sign-in) through the `SessionCreated` bus event
  (account.php:246; aw:src/Appwrite/Bus/Listeners/Mails.php:45-61).

**MFA.**
- Factors `totp`, `email`, `phone`, `recoveryCode`, `custom` (aw:src/Appwrite/Auth/MFA/Type.php:12-16).
  Challenges are created and completed at `/v1/account/mfa/challenges`
  (aw:src/Appwrite/Platform/Modules/Account/Http/Account/MFA/Challenges/Create.php,
  …/Challenges/Update.php:150-176); completing one appends to `session.factors`.
- **Enforcement:** every `api` route outside the `mfa` group requires
  `count(session.factors) >= 2` when the user has MFA on (shared/api.php:549-564). OAuth sessions
  start with `['email','oauth2']` "to bypass MFA checks" (account.php:2240).
- **Step-up:** routes in the `mfaProtected` group require `mfaUpdatedAt` within
  `MFA_RECENT_DURATION = 1800` s (aw:app/controllers/shared/api/auth.php:15-32; aw:app/init/constants.php:243).

**Password policy** per project: length, strength, dictionary of 10k common passwords, history up
to 20, personal-data check, breached-password check (HIBP), deny corporate email
(aw:src/Appwrite/Auth/Validator/; aw:src/Appwrite/Platform/Modules/Project/Http/Project/Policies/).

**API keys** (`Key::decode`, aw:src/Appwrite/Auth/Key.php:116-298):

| Prefix | Is |
|---|---|
| `standard_` | a project key: stored (encrypted), has `scopes` and optional `expire`; `accessedAt` updated at most daily (aw:src/Appwrite/Auth/Key.php:194-222; shared/api.php:207-211) |
| `ephemeral_` (legacy `dynamic_`) | a JWT minted by the server with scopes and a `projectId`, max 24 h; used for function executions (§11) and `/v1/project/keys/ephemeral` (aw:src/Appwrite/Auth/Key.php:146-193) |
| `account_`, `organization_` | user- and team-scoped keys; no endpoint creates them in this repo (**UNVERIFIED** origin) |

A valid key **replaces** the caller's roles and scopes and turns database authorization off
(`setDefaultStatus(false)`, shared/api.php:151-160). Scope catalogues are in
aw:app/config/scopes/{project,organization,account,compute}.php; role → scope tables in
aw:app/config/roles.php:144-188. Dev keys were removed in 2.3.0 (aw:src/Appwrite/Migration/Version/V25.php:80-86).

**Admin user API.** Create (with any of the hash formats above), list, block
(`PATCH /v1/users/:userId/status`), labels, targets, sessions, MFA, tokens, JWTs
(aw:src/Appwrite/Platform/Modules/Users/Http/Users/).

**Impersonation.** `PATCH /v1/users/:userId/impersonator` marks a user as allowed to impersonate
(aw:src/Appwrite/Platform/Modules/Users/Http/Users/Impersonator/Update.php:31-67). That user sends
`x-appwrite-impersonate-user-{id,email,phone}` (request.php:147-204) and gets the target's roles,
but every route is **read-only** unless labelled `impersonation: allow`; `deny` always refuses
(shared/api.php:370-372, 478-490).

**Auth hooks.** One named hook, `passwordValidator`, is triggered (account.php:377, 1056) but
nothing registers it (aw:src/Appwrite/Hooks/Hooks.php:12-28). Auth events
(`users.[userId].sessions.[sessionId].create`, …) feed webhooks and functions after the fact
(§7); there is no synchronous pre-sign-in hook.

## 5. Authorization and tenancy

**Permission strings** (udb:src/Database/Helpers/Permission.php, Role.php):

```php
Permission::read(Role::user($userId))          // 'read("user:abc")'
Permission::update(Role::team($teamId, 'owner')) // 'update("team:t1/owner")'
Permission::write(Role::label('admin'))        // write = create + update + delete
```

- Roles: `any`, `guests`, `users[/verified|unverified]`, `user:<id>`, `team:<id>[/<role>]`,
  `member:<membershipId>`, `label:<x>` (udb:src/Database/Validator/Roles.php:11-27, 114-120;
  udb:src/Database/Helpers/Role.php:115-174). Format `role[:id][/dimension]`
  (udb:src/Database/Helpers/Role.php:19-29).
- Types: `create`, `read`, `update`, `delete`, and `write` expanding to the last three
  (udb:src/Database/Helpers/Permission.php:16-22, 151-178).

**Where the caller's roles come from.** `User::getRoles()` builds `user:<id>`, `users`, the
verified/unverified variant, `team:<t>`, `team:<t>/<role>` and `member:<m>` for each confirmed
membership, and `label:<x>` per label; `guests` when signed out
(aw:src/Appwrite/Utopia/Database/Documents/User.php:29-75). The request's `Authorization` instance
holds them (aw:app/controllers/shared/api.php:369-372).

**Two levels, chosen per collection or bucket.**
- Collection-level permissions apply to every row. With `documentSecurity` (or `fileSecurity`)
  on, a row's own permissions are **added** to the collection's.
- `getDocument`: collection read OR (documentSecurity AND row read); a failure returns an empty
  document, not an error (udb:src/Database/Database.php:4995-5101).
- `find`: if collection read passes, the query runs unfiltered; otherwise, with documentSecurity,
  the adapter adds `_uid IN (SELECT _document FROM <coll>_perms WHERE _permission IN (<roles>) AND _type='read')`
  (udb:src/Database/Database.php:8816-8923; udb:src/Database/Adapter/SQL.php:1968-1988).
- `createDocument` checks only the collection's `create` (udb:src/Database/Database.php:5789-5794).
  A collection created without permissions defaults to `create("any")`
  (udb:src/Database/Database.php:1848-1850).
- Permissions are **data on the row**, set by whoever writes it, within limits: a client may only
  grant roles it holds itself (aw:src/Appwrite/Platform/Modules/Storage/Http/Buckets/Files/Create.php:155-185 shows the check).
- `Authorization::skip(callable)` runs a block without checks; Appwrite's own code uses it
  constantly for internal reads (udb:src/Database/Validator/Authorization.php:171-181).

There are **no rule expressions**: no "owner may edit only `title`", no comparison of old and new
rows, no conditions on values. Validation beyond permissions is attribute types and sizes.

**Scopes** gate routes, permissions gate rows. A route's `scope` label must intersect the
caller's scopes (aw:app/controllers/shared/api.php:531-534); the role → scope table is
aw:app/config/roles.php.

**Teams and memberships** (aw:src/Appwrite/Platform/Modules/Teams/Http/):
- `POST /v1/teams` with `roles` defaulting to `['owner']`; the team document is readable by
  `team:<id>` and writable by `team:<id>/owner` (…/Teams/Create.php:65, 98-100).
- **Invitations:** `POST /v1/teams/:teamId/memberships` by an owner, key or admin; the secret is
  stored hashed and emailed as a link (…/Memberships/Create.php:264-350).
  `PATCH …/memberships/:id/status` with the secret accepts it, verifies the email, and creates a
  session if there is none (…/Memberships/Status/Update.php:102-158).
- Roles in a membership are free strings; `team:<id>/<role>` is the only way they reach
  permissions.
- **Membership privacy:** which member fields (name, email, phone, MFA, accessedAt) other members
  see (…/Memberships/Get.php:78-97).

**Tenancy of Appwrite itself.** An organization (console team) owns projects; a project is the
tenant. Projects share tables with a `_tenant` column when the DSN host is listed in
`_APP_DATABASE_SHARED_TABLES`, otherwise each gets its own namespace
(aw:src/Appwrite/Database/Factory.php:100-175; udb:src/Database/Adapter/SQL.php:2298-2329).

**Observation, not run:** `POST /v1/users/:userId/sessions` carries
`label('scope', ['users.write', 'sessions.write'])`
(aw:src/Appwrite/Platform/Modules/Users/Http/Users/Sessions/Create.php:44), the `guests` and `users`
roles both hold `sessions.write` (aw:app/config/roles.php:11, 152), the scope check needs only one
overlap, the action has no privilege check (…/Sessions/Create.php:73-130), and the `sessions`
collection defaults to `create("any")`. Read as written, a client without a key can mint a session
for any user id. **UNVERIFIED** by running it; there may be a guard outside these files.

## 6. Background work

**Queue library** (`aw:packages/queue`, vendored `utopia-php/queue`).
- `Publisher\Synchronous::publish(Queue $queue, array $payload): bool`, plus `publishMany`,
  `retry`, `getQueueSize`, `getFailedCount` (aw:packages/queue/src/Publisher/Synchronous.php:22-55).
- `Consumer::receive / commit / reject` (aw:packages/queue/src/Consumer.php:17-35).
- Brokers: Redis (the only one Appwrite wires, aw:app/worker.php:97-109; aw:app/init/registers.php:255-262),
  NATS JetStream (with `maxDeliver`, backoff, a dead stream and a dedupe window;
  aw:packages/queue/src/Broker/Nats.php:265-287, 955-1003), and a Pool wrapper.
- Redis layout: `LPUSH {ns}.queue.{name}` on publish (aw:packages/queue/src/Broker/Redis.php:322-328);
  receive moves the job into a per-worker reservation and a `processing` list with a 90 s claim
  renewed by a heartbeat every 30 s (aw:packages/queue/src/Broker/Redis.php:20, 98-108, 235-262).

**Delivery is at-least-once.** The handler runs, then the message is committed; a throw rejects it
(aw:packages/queue/src/Adapter.php:366-432). A failed commit is reported and not rejected,
"accepting a possible duplicate" (aw:packages/queue/src/Adapter.php:414-421).

**Retries are manual.** A rejected job goes to `{ns}.failed.{q}` and stays there
(aw:packages/queue/src/Broker/Redis/settle.lua:22-30). Nothing retries it automatically.
- `bin/queue-retry --name=<q> --limit=<n>` calls `Redis::retry`, which requeues with
  `attempts + 1` and parks to `{ns}.dead.{q}` past `maxAttempts`
  (aw:packages/queue/src/Broker/Redis.php:371-406, 510-520). The task never passes `maxAttempts`,
  and its `limit` defaults to 0, which the loop `while ($limit === null || $processed < $limit)`
  reads as "retry none" (aw:src/Appwrite/Platform/Tasks/QueueRetry.php:25, 42-44;
  aw:packages/queue/src/Broker/Redis.php:376).
- Jobs held by a crashed worker are reaped only after `reapAfter = 90_000` seconds (~25 h) from
  publish (aw:packages/queue/src/Broker/Redis.php:58-60, 473-477).
- A permanent failure is a `PermanentFailure` exception (aw:packages/queue/src/PermanentFailure.php:43),
  but the Redis broker ignores the terminal flag and still puts it on `failed`
  (aw:packages/queue/src/Broker/Redis.php:194-201).

**Idempotency** is per worker, not per queue. The message `pid` is described as "the right key for
'have I already done this work'" (aw:packages/queue/src/Message.php:105-118), but a retry
republishes with a new `pid` (aw:packages/queue/src/Broker/Redis.php:513). Workers dedupe
themselves:
- delayed executions claim their `schedules` row with `SELECT … FOR UPDATE`, set `active=false`,
  publish, and re-activate the row if publishing fails
  (aw:src/Appwrite/Platform/Workers/Functions.php:315-376);
- messaging skips a message already `sent` or `failed` (aw:src/Appwrite/Platform/Workers/Messaging.php:195-199);
- the deployment jobs worker caches the CloudEvent id before doing the work
  (aw:src/Appwrite/Platform/Modules/Functions/Workers/Jobs.php:165-170).

**Fan-out jobs retry as a unit.** The webhooks worker throws if any one webhook fails
(aw:src/Appwrite/Platform/Workers/Webhooks.php:78-89); the functions worker rethrows the first
failure after running every matching function (aw:src/Appwrite/Platform/Workers/Functions.php:228-237).
Retrying either job repeats the deliveries that already succeeded.

**Concurrency.** `Server::job(string $queue, int $coroutines = 1, ?int $prefetch = null): Job`
(aw:packages/queue/src/Server.php:142-161). Swoole forks worker processes and runs one coroutine
per message up to the limit (aw:packages/queue/src/Adapter/Swoole.php:71-313). Per queue:
8 coroutines for webhooks, deletes, builds, functions, executions, usage; 1 for databases, mails,
messaging, migrations, notifications (aw:app/config/workers.php:13-91). There are no per-tenant or
per-key concurrency limits.

**Defining a worker.** A Platform `Action` with `inject('message')`:

```php
class Webhooks extends Action {
    public static function getName(): string { return 'webhooks'; }
    public function __construct() {
        $this->inject('message')->inject('project')->inject('dbForPlatform')
            ->callback($this->action(...));
```

(aw:src/Appwrite/Platform/Workers/Webhooks.php:25-50). Throw to fail the job.

**Scheduling.**
- A vendored scheduler, `Utopia\Schedule\Scheduler(Source $source, Store $store = new MemoryStore(), …)`,
  loops elect → sync → tick → deliver → commit (aw:packages/schedule/src/Scheduler.php:175-188, 668-698).
  Cron parsing is its own (`Trigger\Cron`, aw:packages/schedule/src/Trigger/Cron.php:9-40).
- Sources read the `schedules` collection (aw:app/config/collections/platform.php:424-560):
  function crons are shifted by `crc32(resourceId) % spread` to avoid a thundering herd
  (aw:src/Appwrite/Schedule/Source/Functions.php:50-59); delayed executions and scheduled
  messages fire `At` a time (aw:src/Appwrite/Schedule/Source/Executions.php:24-27).
- **No leader election.** All four schedulers use the default `Store\Memory`
  (aw:src/Appwrite/Platform/Tasks/ScheduleFunctions.php:46), whose docblock says "use shared
  storage in production" (aw:packages/schedule/src/Store/Memory.php:10-14). A `Store\Redis` exists
  and is unused. Running two scheduler containers would fire every job twice.
- A failed function-cron enqueue is caught and the tick still commits, so that run is lost
  (aw:src/Appwrite/Platform/Tasks/ScheduleFunctions.php:121-131).

**Durable workflows:** none (grep for `workflow`).

**Transactional outbox:** none. Every publish happens after the database write and outside its
transaction: the `api` shutdown hook (§2), the transactions commit (§3), messaging creates the
message row and then enqueues (aw:src/Appwrite/Platform/Modules/Messaging/Http/Messages/Email/Create.php:179-214).
A crash between the two loses the job; a publish failure on a critical event throws after the
client already received success (§14).

## 7. Events and integrations

**Event names.** Every write route declares a pattern with a label, e.g.
`->label('event', 'databases.[databaseId].collections.[collectionId].documents.[documentId].create')`;
the action fills the brackets with `$queueForEvents->setParam('documentId', …)`
(aw:src/Appwrite/Platform/Modules/Databases/Http/Databases/Collections/Documents/Create.php:546-549).
The full tree is aw:app/config/events.php:9-695 (users, databases, tablesdb, documentsdb,
vectorsdb, buckets, teams, functions, sites, messages, topics, providers, schedules, rules).
`Event::generateEvents(string $pattern, array $params = [], ?Document $database = null): array`
expands one concrete event into every wildcard form (`databases.*.collections.*.documents.*.create`,
…) and its parents, and mirrors collections↔tables (aw:src/Appwrite/Event/Event.php:486-745).

**One write, three fan-outs**, all in the `api` shutdown hook, which runs only if the action
returned without throwing (aw:app/controllers/shared/api.php:889-957;
aw:packages/http/src/Http.php:652-693):

| Target | How | Guarantee |
|---|---|---|
| Realtime | Redis pub/sub `realtime` | at-most-once; non-critical, errors dropped (aw:src/Appwrite/Event/Realtime.php:19, 134-136) |
| Functions | one `FunctionMessage` on `v1-functions` if any function's `events` match (cached 1 h) | at-least-once after enqueue (aw:src/Appwrite/Functions/EventProcessor.php:29-84) |
| Webhooks | one job on `v1-webhooks` if any enabled webhook matches | at-least-once after enqueue; publish failure throws (`critical`) |

Exceptions to "only on success": the `users.[userId].create` event fires from a database listener
at write time (aw:app/init/resources/request.php:737-772, 847-855); a staged write inside a user
transaction resets its event (aw:…/Documents/Create.php:449) and the commit fires them all
afterwards (§3).

**Outgoing webhooks** (aw:src/Appwrite/Platform/Workers/Webhooks.php):
- **Signature:** `base64_encode(hash_hmac('sha1', $rawUrl . $payload, $signatureKey, true))` in
  `X-Appwrite-Webhook-Signature` (…/Webhooks.php:113-114, 149). HMAC-SHA1 over URL plus body; **no
  timestamp and no delivery id**, so a captured request can be replayed.
- **Headers:** `X-Appwrite-Webhook-Id` (the webhook's id, not the delivery's), `-Events`, `-Name`,
  `-User-Id`, `-Project-Id` (…/Webhooks.php:144-150).
- **Transport:** 15 s timeouts, optional basic auth, a public-internet SSRF filter
  (aw:app/init/resources.php:102-107), response capped at 5 MB. `tls` defaults to **false** on
  create, so certificate checks are off unless asked for
  (aw:src/Appwrite/Platform/Modules/Webhooks/Http/Webhooks/Create.php:70, 111).
- **Failures:** each failure increments `attempts`; at `_APP_WEBHOOK_MAX_FAILED_ATTEMPTS` (default
  10) the webhook is disabled and owners are emailed (…/Webhooks.php:170-210, 253-352). Success
  resets `attempts` to 0.
- **Delivery log:** one `logs` string per webhook holding only the **last** failure (URL, status,
  first 10 KB of the body), overwritten each time (…/Webhooks.php:173-185). No history, no
  redelivery button.
- Platform alert webhooks (a separate path) do sign properly: HMAC-SHA256 over
  `timestamp . '.' . body` with an `X-Appwrite-Webhook-Timestamp` header
  (aw:src/Appwrite/Utopia/Messaging/Adapter/Webhook.php:21-22, 63-74).

**Incoming webhooks.** Git providers only. GitHub: `x-hub-signature-256` compared with
`hash_equals('sha256=' . hash_hmac('sha256', $payload, $secret), …)`
(aw:src/Appwrite/Platform/Modules/VCS/Http/GitHub/Events/Create.php:74-83;
aw:packages/vcs/src/Adapter/Git/GitHub.php:1414-1419); GitLab compares a token; no replay check on
the delivery id. There is no general "verify an incoming webhook" helper for apps.

**Database change events** to users are exactly these events: realtime channels (§10) and
function/webhook subscriptions. There is no CDC stream or log with offsets.

**In-process bus.** `Utopia\Bus\Bus::dispatch(Event $event): void` calls listeners inline and
swallows their exceptions into span attributes (aw:packages/bus/src/Bus.php:29-55). Listeners
bridge to queues: `SessionCreated` → mails, `RequestCompleted` → usage (aw:app/listeners.php:8-13).

## 8. Messaging

Three separate systems.

**1. Transactional auth mail** (verification, magic URL, OTP, recovery, invitation, MFA, session
alert). Built inside the auth endpoints and sent by the mails worker
(aw:src/Appwrite/Platform/Workers/Mails.php:62-242).
- Templates are `.tpl` files in aw:app/config/locale/templates/ with strings from 73 locale files.
  A project can override each template per locale (`PATCH /v1/project/templates/email`), but only
  with its own SMTP enabled (aw:src/Appwrite/Platform/Modules/Project/Http/Project/Templates/Email/Update.php:36-113;
  template ids at aw:app/config/locale/templates.php:4-14).
- Custom SMTP per project opens a fresh connection per mail; its password travels inside the
  queue payload (aw:src/Appwrite/Platform/Workers/Mails.php:146-157;
  aw:src/Appwrite/Platform/Modules/Teams/Http/Memberships/Create.php:430-439).
- An invalid address or a custom-SMTP failure is dropped with no retry; a system-SMTP failure
  fails the job (aw:src/Appwrite/Platform/Workers/Mails.php:226-242).

**2. Messaging product** (aw:src/Appwrite/Platform/Modules/Messaging/Http/):
- **Providers** per project: email (Mailgun, Resend, Sendgrid, SES, SMTP), SMS (Msg91, Telesign,
  Textmagic, Twilio, Vonage), push (APNS, FCM, and "Appwrite" push over MQTT).
- **Targets** belong to users: an email address, a phone, a push token
  (`/v1/users/:userId/targets`). **Topics** have subscribers (targets).
- **Messages** (`POST /v1/messaging/messages/{email,sms,push}`) go to topics, users or targets;
  `draft: true` saves without sending; `scheduledAt` creates a `schedules` row; otherwise the
  status is `processing` and a job is enqueued (aw:…/Messaging/Http/Messages/Email/Create.php:106-214).
  Status flow: draft → scheduled/processing → sent/failed (aw:src/Appwrite/Messaging/Status.php:10-26).
- **Worker** (aw:src/Appwrite/Platform/Workers/Messaging.php): recipients paged 5,000 at a time,
  grouped by provider, chunked by `getMaxMessagesPerRequest()` (1,000 for SMTP, 5,000 for FCM, 1 for
  Twilio), sent 10 batches at a time (…/Messaging.php:238-322). Each batch retries up to 5 times
  with exponential backoff and jitter, resending only still-pending recipients; retryable errors
  are matched by substring (`429`, `rate limit`, `timeout`…) (…/Messaging.php:716-878). An
  expired push token marks the target `expired` (…/Messaging.php:777-792). Results:
  `deliveredTotal`, `deliveredAt`, up to 100 `deliveryErrors` (…/Messaging.php:311-366).
- **Adapter API** (aw:packages/messaging/src/Adapter.php:62-123):
  `send(Message $message): array{deliveredTo:int, type:string, results:array}` and
  `getMaxMessagesPerRequest(): int`. The library also has Bird, Clickatell, Infobip, Plivo,
  Sinch, Telnyx, WhatsApp, Discord and more that the product doesn't expose
  (aw:packages/messaging/src/Adapter/).

**3. In-app notifications** — for console users only (webhook paused, quota alerts): channels
email, console and webhook, deduplicated by a `deduplicationKey`
(aw:src/Appwrite/Platform/Workers/Notifications.php:69-191; `/v1/notifications`,
aw:src/Appwrite/Platform/Modules/Notifications/Http/Notifications/XList.php:34-37). Not a
feature apps can use for their own users.

## 9. Files

**Buckets** carry their own rules: `fileSecurity`, permissions, `maximumFileSize`,
`allowedFileExtensions`, `compression` (none, gzip, zstd), `encryption`, `antivirus`, `transformations`
(aw:src/Appwrite/Platform/Modules/Storage/Http/Buckets/Create.php:69-76). The upload endpoint
(aw:src/Appwrite/Platform/Modules/Storage/Http/Buckets/Files/Create.php) is the model:

- **Resumable chunked upload.** The client sends 5 MB chunks
  (`APP_LIMIT_UPLOAD_CHUNK_SIZE = 5 * 1024 * 1024`, aw:app/init/constants.php:330) with a
  `Content-Range` header and the same `x-appwrite-id` on each (aw:…/Files/Create.php:210-233). The
  chunk number is computed from the range start, so a client resumes by sending the chunks it is
  missing. The file document keeps `chunksTotal` and `chunksUploaded` (aw:…/Files/Create.php:289-290, 328-329).
- **One lock per file.** Preparation, transfer and completion run under a Redis lease
  (`LOCK_TTL = 600` seconds, refreshed before transfer; aw:…/Files/Create.php:57, 574-604). If the
  lease is lost the request fails with `Retry-After: 5` (aw:…/Files/Create.php:606-608).
- **Resume authorization.** Only a caller with bucket update permission, or file update permission
  when `fileSecurity` is on, can continue someone else's upload (aw:…/Files/Create.php:628-646).
- **Events fire only on the last chunk.** Every partial chunk calls `$queueForEvents->reset()`, so
  `buckets.[bucketId].files.[fileId].create` fires once, when the file is whole
  (aw:…/Files/Create.php:366-367, 555-561, 578).
- **On completion**, in order: antivirus scan with ClamAV, only on local storage and files up to
  20 MB (aw:…/Files/Create.php:387-415; `APP_LIMIT_ANTIVIRUS`, aw:app/init/constants.php:37); MIME
  type and hash taken **before** compression and encryption (aw:…/Files/Create.php:421-428);
  compression with zstd or gzip (aw:…/Files/Create.php:433-449); AES-128-GCM encryption with
  `_APP_OPENSSL_KEY_V1` and a random IV, only for files up to 20 MB
  (aw:…/Files/Create.php:453-459; `APP_STORAGE_READ_BUFFER`, aw:app/init/constants.php:135). Larger
  files are stored plain.
- **Storage devices:** Local, S3, AWS, DOSpaces, Backblaze, Linode, Wasabi
  (aw:packages/storage/src/Device/). The interface is `prepare`, `upload(StreamInterface $data, string $path, string $contentType, int $chunk = 1, int $chunks = 1, array &$metadata = []): int`,
  `finalize`, `abort`, `read`, `write`, `delete` (aw:packages/storage/src/Device.php:55-274).
- **Image previews.** `GET …/files/:fileId/preview` takes `width`, `height` (0–4000), `gravity`
  (including `auto`, which calls the autogravity ML service), `quality`, `borderWidth`,
  `borderColor`, `borderRadius`, `opacity`, `rotation`, `background`, `output` (jpg, png, gif,
  webp…) (aw:src/Appwrite/Platform/Modules/Storage/Http/Buckets/Files/Preview/Get.php:83-95). The
  route is cached by the `cache` label keyed on those params
  (aw:…/Preview/Get.php:61-64). It records `transformedAt` for billing
  (aw:…/Preview/Get.php:352-358).
- **Access rules.** Bucket-level `read`; with `fileSecurity`, a file's own permissions also count
  (aw:src/Appwrite/Platform/Modules/Storage/Http/Buckets/Files/View/Get.php:103-114).
- **Shareable links ("file tokens").** `POST /v1/tokens/buckets/:bucketId/files/:fileId` with an
  optional `expire` creates a `resourceTokens` row with a 128-char secret
  (aw:src/Appwrite/Platform/Modules/Tokens/Http/Tokens/Buckets/Files/Create.php:65-102). The link
  carries a JWT, signed with `_APP_OPENSSL_KEY_V1`, holding the `tokenId`; the server decodes it,
  loads the row, checks `expire`, and grants read on exactly that file
  (aw:app/init/resources/request.php:1090-1160; aw:…/View/Get.php:103, 117). Deleting the row
  revokes the link.
- **S3-compatible API** at `/v1/s3/*` with AWS Signature V4 (aw:src/Appwrite/Platform/Modules/S3/Http/S3/Base.php:38-46; aw:src/Appwrite/Platform/Modules/S3/Auth/SignatureV4.php).
- **Quotas.** `_APP_STORAGE_LIMIT`, default 30 MB per file (aw:app/config/variables.php:969-972);
  bucket `maximumFileSize` can't exceed it (aw:…/Files/Create.php:190-191).
- **CDN.** A `packages/cdn` library exists; no use of it under `src/` or `app/` was found by grep
  (**UNVERIFIED** how it is wired).

## 10. Realtime

- **Transport.** A WebSocket per client to `app/realtime.php`. On open it resolves the project,
  user, session or JWT and checks the project's `websocket` API toggle
  (aw:app/realtime.php:943-1010). Message types after open: `authentication`, `subscribe`,
  `unsubscribe`, `ping`, `presence` (aw:src/Appwrite/Realtime/Message/Handlers/).
- **Fan-out.** The HTTP process publishes `{project, roles, permissionsChanged, userId, data: {events, channels, timestamp, payload}}`
  to Redis channel `realtime` (aw:src/Appwrite/Messaging/Adapter/Realtime.php:533-554). Every
  realtime worker receives every message and matches it against its own in-memory index of
  `project → role → channel → connection` (aw:src/Appwrite/Messaging/Adapter/Realtime.php:567-610).
  Its comment measures 15 ms per event at 10,000 connections and 100,000 subscriptions
  (aw:…/Realtime.php:557-563).
- **Permissions.** The event carries the **roles that may read it**, computed when it is
  published: for a document, the collection's read roles, plus the document's own read roles if
  `documentSecurity` is on; for a file, the same with `fileSecurity`
  (aw:src/Appwrite/Messaging/Adapter/Realtime.php:1012-1028). A connection receives the event if
  one of its roles is in that list or the list has `any`
  (aw:…/Realtime.php:581-584).
- **Channels.** `account`, `account.<userId>`, `databases.<db>.collections.<c>.documents[.<id>]`
  (plus `tablesdb…rows…` variants), `files`, `buckets.<id>.files[.<id>]`, `executions`, `teams`,
  `memberships`, `console`, `projects.<id>` (aw:src/Appwrite/Messaging/Adapter/Realtime.php:916-1060).
- **Filtered subscriptions.** Each subscription can carry queries, compiled and run against the
  payload (`RuntimeQuery::filter($compiled, $payload)`, aw:…/Realtime.php:592).
- **Role changes.** Events that change a user's or team's access set `permissionsChanged`; the
  worker then re-resolves the roles of that user's open connections and resubscribes them
  (aw:…/Realtime.php:926-950, 962-971; aw:app/realtime.php:700-760).
- **Presence** is a resource, not a socket feature: `PUT /v1/presences/:presenceId` with `status`,
  `metadata`, `permissions` and `expiresAt` (default 15 minutes)
  (aw:src/Appwrite/Platform/Modules/Presences/HTTP/Upsert.php:42-105, 168), stored in
  `presenceLogs` (aw:src/Appwrite/Presences/State.php:30). Presences owned by a socket are deleted
  when it closes, and a `presences.[presenceId].delete` event is sent
  (aw:app/realtime.php:1491-1570). Expired ones are swept by the deletes worker
  (aw:src/Appwrite/Platform/Workers/Deletes.php:1964).
- **No delivery guarantee or replay.** Redis pub/sub is fire-and-forget, and the `Realtime` event
  is marked non-critical, so a failed publish is dropped silently
  (aw:src/Appwrite/Event/Realtime.php:19; aw:src/Appwrite/Event/Event.php:366-372). There is no
  cursor or resume token in the message.
- **MQTT** is a second delivery path for messaging, with QoS and sequence numbers
  (aw:app/mqtt.php:299-311).

## 11. Functions and compute

- **Runtimes.** From `appwrite/php-runtimes` at runtime-set `v5` (aw:app/config/runtimes.php:9).
  The list itself is in that vendored package, which wasn't installed (**UNVERIFIED** which
  languages).
- **Isolation.** Each deployment runs in its own Docker container started by the Open Runtimes
  executor through the host Docker socket (aw:docker-compose.yml:1749-1764). CPU and memory come
  from a "specification" (aw:src/Appwrite/Platform/Workers/Functions.php:665-666).
- **Cold start.** Idle containers are removed after `_APP_COMPUTE_INACTIVE_THRESHOLD`, default
  60 s, checked on a maintenance interval (aw:app/config/variables.php:1435-1441; aw:docker-compose.yml:1761-1762).
- **Triggers.**

  | Trigger | How |
  |---|---|
  | HTTP | `POST /v1/functions/:functionId/executions` with `body`, `async`, `path`, `method`, `headers`, `scheduledAt` (aw:src/Appwrite/Platform/Modules/Functions/Http/Executions/Create.php:65-95); also the function's domain through the proxy router |
  | delayed | `scheduledAt` with `async: true` (aw:…/Executions/Create.php:145-151, 277-349) |
  | cron | the function's `schedule` (aw:src/Appwrite/Platform/Modules/Functions/Http/Functions/Create.php:94) |
  | event | the function's `events` list, matched against the generated event names (aw:src/Appwrite/Platform/Workers/Functions.php:163-235) |

- **Limits.** `timeout` 1–`_APP_FUNCTIONS_TIMEOUT` (default 900 s), default 15
  (aw:…/Functions/Create.php:95). The executor call adds a 15 s safety margin
  (aw:src/Executor/Executor.php:149-152).
- **Who may execute.** `execute` is a list of role strings (aw:…/Functions/Create.php:92).
- **Credentials inside the function.** Every execution gets a fresh API key: a JWT signed with
  `_APP_OPENSSL_KEY_V1`, carrying the function's declared `scopes`, valid for `timeout + 60` s,
  sent as `x-appwrite-key: API_KEY_EPHEMERAL_<jwt>` (aw:src/Appwrite/Platform/Workers/Functions.php:570-578).
  Environment variables include `APPWRITE_FUNCTION_ID`, `…_TRIGGER`, `…_EVENT`, `…_EVENT_DATA`,
  `…_USER_ID`, `…_JWT`, `…_CPUS`, `…_MEMORY` (aw:…/Functions.php:634-666). Variables can be marked
  `secret`: write-only through the API, readable only by the function
  (aw:src/Appwrite/Platform/Modules/Functions/Http/Variables/Create.php:65).
- **Event-triggered retries re-run every function.** When several functions match one event and
  one fails, the worker finishes the rest and then rethrows the first failure "for retries"
  (aw:src/Appwrite/Platform/Workers/Functions.php:228-237). A retry of that job runs all the
  matching functions again, including the ones that succeeded.
- **Sites.** SSR or static hosting for analog, angular, nextjs, react, nuxt, vue, sveltekit, astro,
  tanstack-start, remix, lynx, flutter, jaspr, react-native, vite, other
  (aw:app/config/frameworks.php:12-383). Deployments come from uploads, templates or Git; the
  certificates worker issues Let's Encrypt certificates with certbot
  (aw:src/Appwrite/Platform/Workers/Certificates.php:260-266).
- **Git deployments and previews.** GitHub, GitLab, Gitea, Bitbucket apps
  (aw:src/Appwrite/Platform/Modules/VCS/Http/). A push deploys if the branch matches the resource's
  globs (aw:src/Appwrite/Platform/Modules/VCS/Http/GitHub/Deployment.php:123-126); a pull request gets
  a preview domain and a status comment (aw:…/Deployment.php:186-251). External contributors must
  be authorized first (aw:…/Deployment.php:171-182).

## 12. Configuration, secrets and environments

- **Config** is environment variables read with `System::getEnv(name, default)` everywhere (e.g.
  aw:app/http.php:63). `app/config/variables.php` documents each one with name, description,
  default and the version it appeared in (aw:app/config/variables.php:969-980, 1426-1441). It
  drives the installer; there is no typed config object validated at boot.
- **Static product config** is PHP arrays in `app/config/` (errors, events, scopes, roles, runtimes,
  frameworks, workers, cors, oAuthProviders…).
- **The master key.** `_APP_OPENSSL_KEY_V1` encrypts database attributes marked `encrypt`
  (AES-128-GCM; aw:app/init/database/filters.php:277-289), file contents (§9), file-token JWTs and
  function API keys (§11). Production refuses to start without it
  (`EncryptionKey::assertProduction`, aw:app/mqtt.php:37-44).
- **Key rotation is half-built.** Each encrypted value stores `'version' => '1'`, and decryption
  reads `_APP_OPENSSL_KEY_V{version}` (aw:app/init/database/filters.php:288, 296). Encryption always
  uses V1 (aw:app/init/database/filters.php:279). So a V2 key could be read but never written.
- **Project-level secrets.** Project and function variables with a `secret` flag
  (aw:src/Appwrite/Platform/Modules/Project/Http/Project/Variables/Create.php:60).
- **Environments.** `_APP_ENV` is `development` or `production`; development adds stack traces to
  error bodies (§14). A project is the unit of isolation; there are no per-project
  staging/production environments. Preview deployments exist for Sites and Functions (§11).

## 13. Reliability

- **Rate limiting.** `packages/abuse` has three algorithms: fixed window `TimeLimit`,
  `SlidingWindow` and `TokenBucket`, each on Redis, Redis Cluster or a pool
  (aw:packages/abuse/src/Adapter/). Appwrite uses `TimeLimit` on Redis through the `timelimit`
  resource (aw:app/init/resources.php:355-357). Per route: `abuse-limit` (requests),
  `abuse-time` (seconds, default 3600) and an `abuse-key` template with `{projectId}`, `{userId}`,
  `{ip}`, `{url}`, `{method}`, `{chunkId}`, `{param-<name>}` (aw:app/controllers/shared/api.php:586-618).
  Default writes: 60 per 60 s (aw:app/init/constants.php:89-90). Response headers
  `X-RateLimit-Limit`, `-Remaining`, `-Reset`; error `GENERAL_RATE_LIMIT_EXCEEDED` (429)
  (aw:app/controllers/shared/api.php:623-637). API keys and privileged users skip it
  (aw:app/controllers/shared/api.php:582-584). `abuse-reset: [201]` clears the counter on success,
  e.g. after a correct login (aw:app/controllers/api/account.php:1006-1008).
- **Caching.** `packages/cache` adapters: Redis, Redis Cluster, Memcached, Hazelcast, filesystem,
  memory, sharding, pool, and a circuit-breaker wrapper (aw:packages/cache/src/Adapter/). Route
  responses are cached by the `cache` label (§2). Documents are cached by `utopia-php/database`.
- **Locks.** `packages/lock`: `Mutex`, `Semaphore`, `File`, `Distributed` (aw:packages/lock/src/).
  The `locks` resource is a Redis lease with `refresh()` and `isHeld()`
  (aw:app/init/resources.php:344-352), used by file upload (§9).
- **Circuit breaker.** `packages/circuit-breaker` (Redis or Swoole-table state) exists; no use
  under `src/` or `app/` was found by grep.
- **Timeouts.** Webhook calls 15 s connect and total (aw:src/Appwrite/Platform/Workers/Webhooks.php:117-119);
  executor calls default 15 s, executions `timeout + 15` (aw:src/Executor/Executor.php:149-152, 189);
  payload limit 12 MB per HTTP request (aw:app/http.php:62).
- **Retries.** Database transactions retry twice (§3). Queue retries are covered in §6.
- **Graceful shutdown.** HTTP traps SIGINT and calls `$http->shutdown()` (aw:app/http.php:450-452).
  Queue workers have a `shutdown` hook (aw:app/worker.php:128).
- **Health.** `/v1/health` plus `/db`, `/cache`, `/pubsub`, `/storage`, `/storage/local`,
  `/anti-virus`, `/certificate`, `/time`, `/geo`, `/stats`, `/usage`, `/version`,
  `/queue/failed/:name` (aw:src/Appwrite/Platform/Modules/Health/Http/).
- **Backpressure.** Nothing on the request path checks queue depth. Queue sizes are only
  observable through the health endpoints.

## 14. Errors

- **One exception class.** `Appwrite\Extend\Exception` with string type constants such as
  `GENERAL_RATE_LIMIT_EXCEEDED` — 299 of them (aw:src/Appwrite/Extend/Exception.php:7-47):

  ```php
  throw new Exception(Exception::STORAGE_BUCKET_NOT_FOUND);
  ```

  The constructor is `__construct(string $type = Exception::GENERAL_UNKNOWN, ?string $message = null, int|string|null $code = null, ?\Throwable $previous = null, ?string $view = null, array $params = [])`
  (aw:src/Appwrite/Extend/Exception.php:445-451).
- **Type table.** `app/config/errors.php` maps each type to `{name, description, code, publish}`,
  e.g. `general_rate_limit_exceeded` → 429 (aw:app/config/errors.php:52-56). `publish` (report to
  Sentry) defaults to `code >= 500` (aw:src/Appwrite/Extend/Exception.php:475).
- **Mapping.** The error hook wraps router errors (`GENERAL_ARGUMENT_INVALID` for 400,
  `GENERAL_ROUTE_NOT_FOUND` for 404), database authorization errors (`USER_UNAUTHORIZED`) and
  database timeouts (`DATABASE_TIMEOUT`); anything else becomes `GENERAL_UNKNOWN`
  (aw:app/controllers/general.php:1283-1359). Only a fixed list of 4xx codes and 501/503 pass
  through; every other code becomes 500 (aw:app/controllers/general.php:1361-1382).
- **What the client gets:** `{message, code, type, version}`; development adds `file`, `line`,
  `trace` (aw:app/controllers/general.php:1388-1401; aw:src/Appwrite/Utopia/Response/Model/Error.php:13-31).
  The SDKs throw `AppwriteException` with `type` (**UNVERIFIED** in generated SDK code).
- **Errors after the response.** Shutdown hooks run after the body is sent (§2). If an event
  publish fails there (events are `critical` by default, aw:src/Appwrite/Event/Event.php:63), the
  error hook runs but the client already holds a success response.

## 15. Observability

- **Spans as logs.** `Utopia\Span` stores a span per coroutine (aw:app/init/span.php:13). Exporters:
  `Pretty` or `Stdout` (NDJSON, with `_APP_LOGGING_FORMAT=json`), plus Sentry when
  `_APP_LOGGING_CONFIG=sentry://…` (aw:app/init/span.php:46-107). Sentry gets only errors whose
  exception is publishable, or 5xx (aw:app/init/span.php:77-83). `_APP_TRACE_PROJECT_ID` and
  `_APP_TRACE_FUNCTION_ID` narrow exported spans to one project or function
  (aw:app/init/span.php:15-45).
- **Tracing.** `Span::init(string $action, ?string $traceparent = null)` accepts a W3C
  `traceparent` and generates trace ids (aw:packages/span/src/Span.php:29, 62-126). The HTTP entry
  calls `Span::init('http.request')` without one (aw:app/http.php:457), so incoming trace context
  isn't joined.
- **Metrics.** `packages/telemetry` defines OpenTelemetry counters, gauges and histograms
  (aw:packages/telemetry/src/), but the container binds `NoTelemetry` (aw:app/init/resources.php:164).
  Product usage metrics (requests, bandwidth, executions, storage…) go through the usage queue to
  ClickHouse (aw:app/config/workers.php:13-19).
- **Audit logs.** `Audit::log(?string $userId, string $event, string $resource, string $userAgent, string $ip, array $data = []): Log`
  (aw:packages/audit/src/Audit.php:48) with Database, SQL and ClickHouse adapters
  (aw:packages/audit/src/Adapter/). Routes opt in with `audits.event` and `audits.resource`
  labels; the shutdown hook enqueues to `v1-audits` (aw:app/controllers/shared/api.php:1004-1074).
  **In the self-hosted edition the audit publisher returns `false` without publishing**
  (aw:src/Appwrite/Event/Publisher/Audit.php:22-24), no worker in this repo consumes `v1-audits`
  (aw:app/config/workers.php), and delivery is "best-effort and should never fail the request
  lifecycle" (aw:src/Appwrite/Event/Publisher/Audit.php:26). Reads (`/account/logs` and similar) go
  through the Database adapter (aw:app/init/resources/request.php:950).
- **Request ids.** None: no request-id header is read or set (grep for `request-id`/`requestId`
  in `app/`).
- **Dashboards.** The Console (`appwrite/new` image, aw:docker-compose.yml:277) shows usage,
  executions, logs and webhook state.

## 16. API surface

- **REST** under `/v1`, the source of truth. Response models are registered classes
  (`Response::setModel`, 295 calls in aw:app/init/models.php) and every endpoint returns
  `$response->dynamic($document, Response::MODEL_X)` (aw:src/Appwrite/Utopia/Response.php:470).
  `output()` strips fields marked `sensitive` unless the caller is privileged or a key
  (aw:src/Appwrite/Utopia/Response.php:603-611).
- **GraphQL** is generated from the REST routes: each route with an `sdk` label becomes a query
  (GET) or mutation (others), and each field resolver **re-dispatches the REST route** through
  `Http::execute()`, so all hooks run per field (aw:src/Appwrite/GraphQL/Schema.php:84-135;
  aw:src/Appwrite/GraphQL/Resolvers.php:349-370).
- **OpenAPI 3** spec generated by the `specs` task from route labels, one per platform (client,
  server, console), with `x-appwrite` extensions for rate limits, scopes and deprecation
  (aw:src/Appwrite/Platform/Tasks/Specs.php:388-456; aw:src/Appwrite/SDK/Specification/Format/OpenAPI3.php:318-345).
- **SDK generation** (`appwrite/sdk-generator`). `new SDK(Language $language, Specification $spec)`
  and `generate(string $target)` (sdkgen:src/SDK/SDK.php:104, 971) render Twig templates per
  language (sdkgen:src/SDK/Language/). Targets: Android, Apple, CLI (a Go program), Dart, Deno,
  .NET, Flutter, Go, GraphQL docs, Kotlin, Node, PHP, Python, React Native, REST docs, Ruby, Rust,
  Swift, Unity, Web, and agent "skills" plugins for Claude, Codex, Cursor and Zed
  (sdkgen:src/SDK/Language/*.php). Operations are grouped by tag and filtered by
  `x-appwrite.platforms` (sdkgen:src/SDK/SDK.php:486-536).
- **Versioning.** The client sends `X-Appwrite-Response-Format: <version>`. The server adds request
  filters (V16–V27) that rewrite old params and response filters (V28 down to V16) that reshape
  new responses into the old format (aw:app/controllers/general.php:938-1047). A newer-than-server
  SDK gets an `X-Appwrite-Warning`. Deprecations are per method:
  `deprecated: new Deprecated(since: '1.8.0', replaceWith: 'tablesDB.get')`
  (aw:src/Appwrite/Platform/Modules/Databases/Http/Databases/Get.php:47-50).
- **CORS.** The exact origin is echoed with credentials allowed, from the project's registered
  platforms (web hostnames, app bundle ids) (aw:app/init/resources/request.php:254-289, 410-420;
  aw:src/Appwrite/Network/Cors.php:31-97).
- **CSRF.** A cross-origin request without an API key must come from a registered platform
  (aw:app/controllers/general.php:1089-1100); session cookies are the attack surface it guards.

## 17. Operations

- **Console** (separate image, aw:docker-compose.yml:270-277) for every resource; its own API is
  the same REST API on the `console` project.
- **CLI.** Server-side tasks via `docker compose exec appwrite <task>`: `install`, `upgrade`,
  `migrate`, `doctor`, `maintenance`, `ssl`, `vars`, `specs`, `sdks`, `queue-retry`,
  `time-travel` (aw:src/Appwrite/Platform/Tasks/). A user CLI (`appwrite` command) is generated by
  sdk-generator (sdkgen:src/SDK/Language/CLI.php:21).
- **Local development** is the full Docker Compose stack; `docker-compose.override.yml` adds
  maildev, request catchers for webhooks and SMS, Gitea, MinIO, ClamAV and DB admin tools
  (aw:docker-compose.override.yml:317-598).
- **Deployment.** Self-hosting with the installer (aw:src/Appwrite/Platform/Installer/) and Traefik
  in front (aw:docker-compose.yml:8-38). Workers can be split per queue (§1).
- **Backups and point-in-time recovery.** Not in this repo. `utopia-php/migration` can carry a
  `backup-policy` resource (name, services, retention, schedule)
  (umig:src/Migration/Resources/Backups/Policy.php:20-28; umig:src/Migration/Resource.php:104),
  but no Appwrite code creates or runs backups (grep for `backupPolic`, `archives`).
  **UNVERIFIED**: presumably a Cloud-only feature.
- **Import and export.** The migrations product (§3): CSV and JSON exports and imports, and
  imports from Firebase, Supabase and NHost.
- **Retention and clean-up.** The deletes worker removes expired sessions, tokens, MFA
  challenges, executions, cache, schedules, transactions, presences and old CSV exports
  (aw:src/Appwrite/Platform/Workers/Deletes.php:254-353), driven by the maintenance task with
  `_APP_MAINTENANCE_RETENTION_*` variables (aw:src/Appwrite/Platform/Tasks/Maintenance.php:46-47).

## 18. Testing

- **End-to-end first.** `tests/e2e/Services/<Service>` runs against the live Compose stack. Traits
  choose the caller: `SideClient`, `SideServer`, `SideConsole`, and project scopes
  `ProjectCustom`, `ProjectConsole`, `ProjectNone` (aw:tests/e2e/Scopes/).
- **Real infrastructure, captured.** Emails go to maildev and webhooks and SMS to request
  catchers; tests read them back with `getLastEmail()` and `getLastRequestForProject()`
  (aw:tests/e2e/Scopes/Scope.php:267, 400; aw:docker-compose.override.yml:332, 374-397).
- **Mock routes.** `app/controllers/mock.php` serves a fake OAuth2 provider (authorize, token,
  user, JWKS, id-token) and a GitHub callback (aw:app/controllers/mock.php:29-412).
- **Time control.** No clock abstraction. The `time-travel` task rewrites a deployment's
  `$createdAt` (aw:src/Appwrite/Platform/Tasks/TimeTravel.php:24-28).
- **Unit tests** in `tests/unit/` and per package (`packages/*/tests`), run with
  `bin/monorepo test <name>` (aw:AGENTS.md).

## 19. Everything else

| Area | What Appwrite has |
|---|---|
| Search | full-text indexes and `Query::search` (udb:src/Database/Query.php:20; aw:app/config/collections/common.php:533) |
| Vectors and AI | VectorsDB with vector indexes, `/v1/embeddings/text` over a local embedding model (default `nomic-embed-text`, aw:docker-compose.yml:1917-1922); `packages/agents` with adapters for Anthropic, OpenAI, Gemini, Deepseek, Ollama, OpenRouter, Perplexity, XAI (aw:packages/agents/src/Adapters/); a console assistant (aw:docker-compose.yml:1665) |
| i18n | `/v1/locale/*` (countries, currencies, languages, phone codes; aw:app/controllers/api/locale.php:15-259); 73 translation files for emails (aw:app/config/locale/translations/) |
| Geo | an `appwrite/geo` service for IP lookup (aw:docker-compose.yml:1720-1727) |
| Feature flags | none (grep) |
| Payments | none; Stripe appears only as an OAuth2 provider (aw:src/Appwrite/Utopia/Response/Model/OAuth2Stripe.php) |
| Analytics | project usage metrics in ClickHouse (§15) |
| Data erasure | deleting a user removes sessions, keys, memberships, tokens, identities, targets and their avatar files (aw:src/Appwrite/Platform/Workers/Deletes.php:1057-1110). Documents the user wrote in databases, and files they uploaded, stay |
| Avatars | generated initials, flags, browser icons, QR codes, screenshots (`Modules/Avatars`, `appwrite/browser`) |

## 20. Public API catalog

Appwrite's public API to apps is REST (and the SDKs generated from it); the PHP libraries below
are what Appwrite's own code is written against.

**Libraries**

| Package | Export | Signature | Purpose |
|---|---|---|---|
| aw:packages/http | `Http::get/post/put/patch/delete` | `(string $url): Route` (aw:packages/http/src/Http.php:184-258) | declare a route |
| aw:packages/http | `Http::init/shutdown/error/options` | `(): Hook` (aw:packages/http/src/Http.php:277-331) | lifecycle hooks, filtered by `groups([...])` |
| aw:packages/servers | `Hook::param` | `(string $key, mixed $default, Validator\|callable $validator, string $description = '', bool $optional = false, array $injections = [], …): static` (aw:packages/servers/src/Hook.php:176) | validated input |
| aw:packages/servers | `Hook::label / inject / action` | `(string $key, mixed $value)`, `(string $injection)`, `(callable)` (aw:packages/servers/src/Hook.php:92, 159, 112) | metadata, DI, body |
| aw:packages/platform | `Action::param / callback / setType` | as above; `callback(mixed $callback): self` (aw:packages/platform/src/Action.php:63-215) | module-style endpoint or worker |
| aw:packages/platform | `HTTP::setHttpPath / setHttpMethod` | `(string): self` (aw:packages/platform/src/Scope/HTTP.php:22, 32) | bind an Action to a route |
| aw:packages/di | `Container::set` | `(string $id, callable $factory, array $dependencies = []): static` (aw:packages/di/src/Container.php:50) | register a resource |
| aw:packages/queue | `Publisher\Synchronous::publish` | `(Queue $queue, array $payload): bool` (aw:packages/queue/src/Publisher/Synchronous.php:22) | enqueue a job |
| aw:packages/queue | `Server::job` | `(string $queue, int $coroutines = 1, ?int $prefetch = null): Job` (aw:packages/queue/src/Server.php:142) | consume a queue |
| aw:packages/queue | `Broker\Redis::retry` | `(Queue, ?int $limit = null, ?int $maxAttempts = null, ?int $newerThan = null): void` (aw:packages/queue/src/Broker/Redis.php:371) | requeue failed jobs |
| aw:packages/schedule | `Scheduler::run` | `(callable $handler): void` (aw:packages/schedule/src/Scheduler.php:668) | cron and one-off timers |
| aw:packages/bus | `Bus::dispatch` | `(Event $event): void` (aw:packages/bus/src/Bus.php:29) | in-process events |
| aw:packages/messaging | `Adapter::send` | `(Message $message): array` (aw:packages/messaging/src/Adapter.php:95) | email/SMS/push provider |
| aw:packages/storage | `Device::upload` | `(StreamInterface $data, string $path, string $contentType, int $chunk = 1, int $chunks = 1, array &$metadata = []): int` (aw:packages/storage/src/Device.php:96) | chunked storage |
| aw:packages/abuse | `TimeLimit::__construct / check` | `(string $key, int $limit, int $seconds)`, `check(): Result` (aw:packages/abuse/src/Adapter/TimeLimit.php:17, 48) | rate limit |
| aw:packages/audit | `Audit::log` | `(?string $userId, string $event, string $resource, string $userAgent, string $ip, array $data = []): Log` (aw:packages/audit/src/Audit.php:48) | audit row |
| aw:packages/span | `Span::init` | `(string $action, ?string $traceparent = null): self` (aw:packages/span/src/Span.php:69) | trace span |
| udb | `Database::createDocument / updateDocument / find` | (udb:src/Database/Database.php:5769, 6354, 8786) | data access with permissions |
| udb | `Database::withTransaction` | `(callable $callback): mixed` (udb:src/Database/Database.php:1705) | transaction with 2 retries |
| udb | `Database::withRequestTimestamp` | `(?\DateTime $requestTimestamp, callable $callback): mixed` (udb:src/Database/Database.php:1037) | optimistic concurrency |
| udb | `Permission::read/create/update/delete/write` | `(Role $role): string` (udb:src/Database/Helpers/Permission.php:186-254) | permission strings |
| udb | `Role::user/users/team/member/label/any/guests` | e.g. `team(string $identifier, string $dimension = ''): self` (udb:src/Database/Helpers/Role.php:115-174) | roles |
| udb | `Authorization::skip` | `(callable $callback): mixed` (udb:src/Database/Validator/Authorization.php:171) | bypass checks |
| aw:src | `Event::trigger / generateEvents` | `(): string\|bool`; `(string $pattern, array $params = [], ?Document $database = null): array` (aw:src/Appwrite/Event/Event.php:353, 486) | publish an event and its wildcards |
| aw:src | `Exception::__construct` | `(string $type = Exception::GENERAL_UNKNOWN, ?string $message = null, int\|string\|null $code = null, ?\Throwable $previous = null, ?string $view = null, array $params = [])` (aw:src/Appwrite/Extend/Exception.php:445) | typed API error |
| aw:src | `Response::dynamic` | `(Document $document, string $model): void` (aw:src/Appwrite/Utopia/Response.php:470) | model-shaped response |
| sdkgen | `SDK::__construct / generate` | `(Language $language, Specification $spec)`; `generate(string $target): void` (sdkgen:src/SDK/SDK.php:104, 971) | generate one SDK |

**REST surface by service** (route prefixes; 654 routes in total, §2)

| Service | Main routes | Source |
|---|---|---|
| Account | `/v1/account`, `/sessions/*`, `/tokens/*`, `/jwts`, `/mfa/*`, `/identities`, `/logs` | aw:app/controllers/api/account.php; aw:src/Appwrite/Platform/Modules/Account |
| Users | `/v1/users`, `/{argon2,bcrypt,…}`, `/:id/{status,labels,sessions,tokens,targets,mfa,impersonator}` | aw:src/Appwrite/Platform/Modules/Users |
| Teams | `/v1/teams`, `/:id/memberships`, `/:id/prefs` | aw:src/Appwrite/Platform/Modules/Teams |
| Databases | `/v1/databases`, `/v1/tablesdb`, `/v1/documentsdb`, `/v1/vectorsdb`, `…/transactions`, `/v1/embeddings/text` | aw:src/Appwrite/Platform/Modules/Databases |
| Storage | `/v1/storage/buckets`, `…/files`, `…/preview`, `…/view`, `…/download`; `/v1/tokens/buckets/:b/files/:f`; `/v1/s3/*` | aw:src/Appwrite/Platform/Modules/{Storage,Tokens,S3} |
| Functions, Sites | `/v1/functions`, `…/deployments`, `…/executions`, `…/variables`; `/v1/sites` | aw:src/Appwrite/Platform/Modules/{Functions,Sites} |
| Messaging | `/v1/messaging/{providers,topics,messages}` | aw:src/Appwrite/Platform/Modules/Messaging |
| Realtime | `wss://…/v1/realtime`; `/v1/presences/:id` | aw:app/realtime.php; aw:src/Appwrite/Platform/Modules/Presences |
| Webhooks | `/v1/webhooks` | aw:src/Appwrite/Platform/Modules/Webhooks |
| Migrations | `/v1/migrations/{appwrite,firebase,supabase,nhost,csv/*,json/*}` | aw:src/Appwrite/Platform/Modules/Migrations |
| Health, Locale, Avatars, GraphQL | `/v1/health/*`, `/v1/locale/*`, `/v1/avatars/*`, `/v1/graphql` | §13, §19, §16 |

## 21. Gaps for syncmesh

**The one rule that changes every Appwrite pattern.** In Appwrite the request *is* the verdict:
the action writes, returns, and the shutdown hook fans out (§2, §7). In syncmesh a `.handler`
write lands on the device first, travels the mesh for minutes or weeks, and is final only when a
signed checkpoint covers it (EC §1, §13.1). So every side effect (email, SMS, push, webhook,
function trigger, audit row, usage counter, realtime to thin clients) must hang off **the
authority's acceptance**, not off a request and never off a device write. A refused write must
produce none of them; a `corrected` write must produce them from the authority's effects; a write
that reaches the authority twice must produce them once.

Appwrite already contains the right instinct in three places, which are worth copying:
- staged writes in a user transaction reset their events and the commit fires them all after
  `withTransaction` returns (§3);
- a chunked upload resets its event on every chunk and fires `files.create` once, when the file is
  whole (§9);
- delayed executions claim their row with `FOR UPDATE` before publishing, and un-claim on failure
  (§6).

And three anti-patterns to avoid: publishing after commit with no outbox (§6), firing
`users.create` from a database listener at write time (§3, §7), and retrying a fan-out job as a
unit so that already-delivered webhooks and functions run again (§6).

### 21.1 Capabilities EC lacks or specifies thinly

| # | Capability | Appwrite | Nearest EC | Verdict |
|---|---|---|---|---|
| 1 | **Side effects after acceptance (outbox)** | events queued in shutdown hooks after a successful action; no outbox; staged-transaction events fire after commit (§2, §3, §6, §7) | §28 #8 (one sentence: "`after(() => …)` through a transactional outbox"); §9.9 deleted `hooks` | **adapt** (21.2) |
| 2 | **Event catalogue and subscriptions** | every write route names an event; wildcards generated; functions and webhooks subscribe by pattern (§7) | none; §22 `onTelemetry` is logging only | **adapt** (21.3) |
| 3 | **Outgoing webhooks** | HMAC-SHA1 over URL+body, no timestamp, last-failure log only, auto-disable after 10 failures, TLS off by default (§7) | none | **adapt**, with better signing (21.3) |
| 4 | **Job queue, retries, dead letters** | Redis queue, ack after handler (at-least-once), failed list, manual `queue-retry`, crashed jobs reaped after 25 h, no dedupe key (§6) | §20 "a scheduled job is plain app code calling a `.server` procedure" with `setInterval`; §30.3 #10 advisory-lock lease | **steal the shape, fix the flaws** (21.4) |
| 5 | **Cron and delayed calls** | per-function cron, `scheduledAt` executions, scheduled messages; jitter by `crc32(id) % spread`; but no leader election (§6, §11) | §20 `setInterval`; §30.3 #10 | **steal** (21.4) |
| 6 | **Email, SMS, push providers; templates; topics** | three systems: auth mail, messaging product with providers/targets/topics and per-batch retry, console notifications (§8) | none | **adapt**: every send goes through the outbox (21.2); provider adapters are a library choice, not engine work |
| 7 | **Push to wake devices** | FCM/APNS targets on users, expired-token handling (§8) | §18 transports; none for wake-up | **adapt**: a device that is offline from the mesh still needs a push to come back and pick up a verdict or a grant; a push target is a per-device row the authority owns |
| 8 | **Scoped API keys and service accounts** | `standard_` keys with scopes and expiry, `ephemeral_` JWT keys minted per function run, scope label per route, `accessedAt` (§4) | §20 `caller` (HTTP door), §7.2 grants for devices only | **steal** (21.5) |
| 9 | **Per-route rate limits** | `abuse-limit/-key/-time` labels, key templates with `{userId}`, `{ip}`, `{param-x}`; `abuse-reset` on success (§13) | §28 #11 "per-user rate limits" open; §12 rung 0 per-peer budgets; §21 `RateLimited` | **steal for the HTTP door, adapt for the mesh** (21.5) |
| 10 | **Anonymous first, account later** | anonymous session, later linked to email or OAuth (§4) | §7.2 grant exchange needs a session; §7.5 links | **adapt** (21.6) |
| 11 | **Impersonation for support** | impersonator flag, target headers, read-only unless the route says `impersonation: allow` (§4) | none (§7.4 delegation is a different thing) | **adapt** (21.6) |
| 12 | **MFA step-up** | `mfaProtected`: factor completed within 30 min (§4) | none; `.server` context has `principal` (§9.5) | **steal, server-only**: a `.server` guard can require a fresh factor; a `.handler` can't, because the device may be offline. Document that |
| 13 | **Resumable uploads, scanning, transforms, share links, quotas** | 5 MB chunks with `Content-Range`, per-file lock, ClamAV, zstd/gzip, AES-GCM, previews with cache, file tokens with expiry, S3 API (§9) | §19 blobs: `put/fetch/stream/retain/release` by instance; no scan, no transform, no link, no quota | **adapt** (21.7) |
| 14 | **Live updates for server-only reads** | realtime channels, per-event read roles, query filters per subscription, `permissionsChanged` re-resolves a socket's roles (§10) | §28 #11 "live updates for server-only queries" open | **steal `permissionsChanged`** for move-outs (§8.6); **skip** the rest: the mesh already delivers rows |
| 15 | **Audit log** | labels → queue; off in self-hosted; best-effort (§15) | none (no "audit" in EC) | **adapt**: the signed event log + checkpoints already is the audit trail (who, which device, which procedure, which verdict). Missing is a query surface, e.g. `server.$audit.list({ account, procedure, partition, outcome })`, and its interaction with erasure (§28 #10) |
| 16 | **Health and readiness** | `/v1/health/{db,cache,queue/failed/:name,time,storage,…}` (§13) | §22 `$status` (client-side); nothing server-side | **steal**: `server.health()` returning DB, checkpoint lag, park depth, outbox depth, failed jobs and **clock drift** (EC's clock rung 6 trusts the authority clock; Appwrite's `/health/time` checks exactly this) |
| 17 | **Tracing and request ids** | spans per coroutine, Sentry exporter, `traceparent` accepted by the library but not read from HTTP (§15) | §22; §30.3 #10 OpenTelemetry metrics list | **adapt**: carry trace context in the frame envelope, never in the signed core; one span per rung of the ladder, keyed by event id |
| 18 | **API versioning for old clients** | `X-Appwrite-Response-Format` + request/response filter chains V16–V28 (§16) | §30.3 #9 procedure version (mesh); nothing for the HTTP door | **steal for HTTP, adapt for events** (21.8) |
| 19 | **Multi-language SDK generation** | OpenAPI 3 from route labels → sdk-generator → 20+ languages, CLI, agent plugins (§16) | §9.4 `contractJson` / `server.openapi()` | **skip for now**: the contract prefix already yields OpenAPI; a thin-client SDK in another language is just an OpenAPI client. A mesh peer in another language needs the wire spec, not a generator |
| 20 | **Import from other backends** | migrations from Firebase, Supabase, NHost, CSV, JSON with status counters (§3) | §13.9 CDC door; §28 #12 | **adapt**: an import is a batch of authority events (CDC door, rules rung skipped), checkpointed in pages, resumable by source cursor. Never a direct table insert (§13.9 forbids it) |
| 21 | **Schema changes that aren't additive** | async attribute creation with `processing/available/failed` status; platform migrations per version, no rollback (§3) | §6 line 289 ("a new partition kind plus a `.server` migration procedure"); §28 #12; §30.3 #10 lenses | **adapt**: a status per schema version on the authority is useful (devices park newer-schema events, rung 5), but devices offline for weeks still hold old-shape rows; the authority must keep a reader for every live schema version |
| 22 | **Secrets and key versions** | encrypted values store a key version; decrypt reads `_APP_OPENSSL_KEY_V{n}`; encrypt only ever writes V1 (§12) | §28 #9 issuer and authority key rotation | **steal the version tag** for secret columns and sealed partitions; for signing keys, it is not enough (needs a signed handover, §28 #9) |
| 23 | **Data erasure** | user delete removes auth data, keeps their documents and files (§19) | §28 #10 | **skip as a model**: Appwrite doesn't solve it either. Its cascade list (sessions, keys, memberships, tokens, identities, targets, avatars) is a useful checklist for the non-mesh tables |
| 24 | **Testing side effects** | real maildev and request catchers; `getLastEmail()`, `getLastRequestForProject()` (§18) | §22 `@syncmesh/testing` has no side-effect capture | **steal** (21.9) |
| 25 | **Teams, invitations, membership privacy** | teams, invite-by-email with a secret, `team:x/role` roles, privacy toggles (§5) | §7.2 Better Auth organizations; §7.4 delegation | **skip**: Better Auth already owns this. Two details to keep: an invite email is a side effect (21.2), and "which member fields others see" is a column read rule (§8.6) |
| 26 | **Functions runtime, Sites, Git previews** | Docker per deployment, cold start, cron, event triggers, PR previews (§11) | none | **skip**: syncmesh runs inside the app's own server. Keep one idea: a per-run **ephemeral scoped key** (§11) for jobs that call procedures (21.5) |
| 27 | **Optimistic concurrency by client timestamp** | `x-appwrite-timestamp` refuses an update if the row changed after it (§3) | §2 invariant 8; §4 replay → `corrected` | **skip**: an author-chosen time can't decide anything (invariant 8). EC's replay plus `deps` (§13.4) already detects "state moved underneath" |
| 28 | **Feature flags, payments, search, vectors** | full-text and vector indexes, embeddings; no flags, no payments (§19) | none | **skip** for the engine; search/vector indexes are an authority-side read concern over Postgres |

### 21.2 Side effects: how each Appwrite pattern has to change

Shape for syncmesh (fills §28 #8): a `.server` step may call `after(effect)`. The effect is **not
run**; it is written as an outbox row **in the same SQL transaction as the verdict** (§11.5 steps
2–6, §13.9), keyed by `(eventId, effectIndex)` where `eventId = (author, partition, seq)`.

```ts
// procedures/invites.ts (sketch)
export const invite = inviteMember
  .server(async ({ input, db, after }) => {
    after(sendEmail({ to: input.email, template: "invite", vars: { workspaceId: input.workspaceId } }));
  })
  .handler(async ({ input, db, id }) => {
    await db.insert(invitation).values({ id: id(), email: input.email, workspaceId: input.workspaceId });
  });
```

| Verdict | Outbox rows | Delivery |
|---|---|---|
| `accepted` | committed with the verdict | released when the checkpoint that covers the event is emitted (the checkpoint is the commit point peers see, §13.1) |
| `corrected` | the effects re-derived from the authority's replay, not the device's | as above; the payload carries the authority's row values |
| `refused` | rolled back with the verdict transaction | nothing is sent |
| duplicate arrival | dedup at rung 3 returns the stored outcome; the outbox key already exists | nothing new |
| authority crash after commit, before send | rows survive | the dispatcher resumes from the outbox; each send carries the outbox key as its idempotency key |

Per Appwrite pattern:

| Appwrite pattern | What changes in syncmesh |
|---|---|
| Event fan-out in the `api` shutdown hook (§2, §7) | fan-out from the **checkpoint**, not the request. The HTTP door and the mesh then behave the same: a write that arrived over BLE a week late fires its webhook when it's accepted, not when it was written |
| `users.create` from a DB listener at write time (§3) | forbidden. The capture in §11.5 records effects; nothing outside the outbox may call out while the transaction is open |
| Staged transaction → events after commit (§3) | this *is* syncmesh's model with one more step: events after the **checkpoint**, which is after commit |
| Chunked upload fires `files.create` only when whole (§9) | a blob-referencing event parks at rung 13 until the authority holds every byte; its effects (scan, thumbnail, notify) are queued then |
| Webhook job retried as a unit (§6) | one outbox row per (event, subscriber), retried alone; a delivery log row per attempt |
| Function triggers by event pattern (§11) | `.server`-only procedures subscribed to accepted events, invoked from the outbox with an ephemeral key (21.5); the trigger carries the verdict and checkpoint `n` |
| Email on invite or sign-in (§4, §8) | from the outbox. An invite created offline is emailed only when accepted; a refused invite sends nothing |
| Realtime to thin clients (§10) | thin clients read the checkpoint stream (or a server-side subscription over it), so they see only judged data; Appwrite's at-most-once pub/sub has no equivalent need |
| Usage and audit counters (§15) | derived from accepted events in the checkpoint, so refused writes never count and replays never double-count |

What the payload must say, because a mesh write has two times: `writtenAt` (the author's HLC,
untrusted, invariant 8) and `acceptedAt` (the checkpoint's `at`). Order deliveries by checkpoint
`n`, not by `writtenAt`.

**Device-side feedback** stays where EC puts it: `.client` steps (a toast, a draft) run on the
device and never cause a network side effect.

### 21.3 Events and webhooks

- **Event names from the procedure, not from tables.** A natural syncmesh event is
  `<procedure label>.<outcome>`, e.g. `invoices.create.accepted`, plus table-level
  `invoice.inserted` derived from the accepted effects. Appwrite's wildcard expansion
  (`Event::generateEvents`, §7) is a reasonable subscription matcher to copy.
- **Subscription is a server config**, e.g. `createServer({ webhooks: [{ url, events, secret }] })`
  or a `_webhooks` table owned by the authority (never synced to devices).
- **Signing better than Appwrite:** HMAC-SHA256 over `timestamp + "." + body`, with a delivery id
  header, as Appwrite already does for its own platform alerts (§7) and not for user webhooks.
  The delivery id is the outbox key, so the receiver can dedupe.
- **Delivery log:** a row per attempt (status, latency, response excerpt), not Appwrite's single
  overwritten `logs` string; manual redelivery by id; auto-pause after N failures (keep Appwrite's
  threshold and owner alert).
- **TLS verification on by default** (Appwrite defaults it off, §7).

### 21.4 Jobs and schedules

- **Durable job table on the authority's Postgres**, not Redis. Rationale from Appwrite's own gaps:
  no outbox (§6), manual retry, 25-hour reap. With the table in the verdict's database, enqueueing
  is transactional by construction.
- **Retry policy per job kind**: max attempts, exponential backoff with jitter (Appwrite's
  messaging worker does this per batch, §8), terminal errors by type (Appwrite has
  `PermanentFailure` but the Redis broker ignores it, §6).
- **Dead letters visible** in `$inspect` and devtools (§22), with a redrive call.
- **Schedules**: `createServer({ schedules: [{ cron: "0 * * * *", call: router.issues.sweepStale, input }] })`
  replacing §20's `setInterval`. One runner per schedule via the advisory-lock lease EC already
  names (§13.7, §30.3 #10); Appwrite shows what happens without it (§6). Spread start times by a
  hash of the id (Appwrite's `crc32(id) % spread`, §6).
- **Delayed one-off calls** (`scheduledAt`) use Appwrite's claim pattern: `SELECT … FOR UPDATE`,
  mark claimed, enqueue, un-claim on failure (§6).
- A scheduled job's writes are **authority events** (no device author), so they go through the
  ladder with the rules rung skipped (§13.9 CDC) and land in the next checkpoint like any write.

### 21.5 Keys, scopes and rate limits

- **Scopes on the contract.** A `.scope("invoices.write")` (or a `scopes` field in `.route()`) is
  pure data on the prefix, so it shows in `contractJson`/OpenAPI like Appwrite's `x-appwrite.scope`
  (§16). The HTTP door checks it against the caller's scopes.
- **Server keys** for other services and CLIs: `server.$keys.create({ scopes, expiresAt })`,
  stored hashed, `lastUsedAt` throttled to once a day (§4). A key is a principal at the HTTP door
  only. Writes it causes are authority events; it never gets a device grant.
- **Ephemeral keys** minted for one job or one subscriber call, with the subscriber's scopes and a
  lifetime of the job's timeout (Appwrite's per-execution key, §11).
- **Rate limits on the prefix**: `.rateLimit({ limit: 10, per: Temporal.Duration.from({ minutes: 1 }), key: ({ principal, input }) => … })`,
  with Appwrite's `abuse-reset` idea (clear on success) for sign-in style routes (§13).
  - **HTTP door and `.server`-only calls:** refuse with the retryable `RateLimited` (§21).
  - **Mesh writes are different.** A phone that was offline for a day legitimately arrives with a
    burst. Counting by the author's HLC is forbidden (invariant 8), and refusing would destroy
    honest offline work. So at ingest a limit should **slow** an author (backpressure at rung 0,
    `RateLimited` to the link, events stay parked) rather than refuse; refusal is reserved for a
    `.server` guard that decides a write is abusive on its merits.

### 21.6 Identity patterns the mesh changes

- **Anonymous first.** A device must be able to write before its owner has an account, which is
  the whole point of offline-first. Appwrite's anonymous session + later link (§4) maps to: a
  device-only principal with a grant for a personal partition, then on sign-up a `_links` row
  (§7.5) that binds the device to the new account, and a `.server` migration that re-homes the
  personal partition's rows. The grant exchange (§7.2) needs an "anonymous" path that today it
  doesn't have.
- **Impersonation** must not produce events signed by the user's device key. Shape: the authority
  issues a short-lived grant whose principal is the target but which records the `actor`
  (support agent); events from it carry that actor, and `permissions` see `principal` as the
  target. Appwrite's default — read-only unless the route opts in (§4) — is the right default:
  an impersonation grant should be `read` unless the procedure declares otherwise.

### 21.7 Files

EC §19 has blob verbs and partition scoping. Missing, in Appwrite's terms (§9):
- **Resumable upload to the authority or a relay** (chunked, with an upload id and a lock per
  blob). Between peers the existing `stream` verb may suffice; toward the server the HTTP door
  needs Appwrite's `Content-Range` protocol or tus.
- **Scanning is a verdict.** An event that references a blob is judged only after the blob is
  scanned; an infected blob makes the event `refused` with a reason, and relays must not serve
  an unscanned blob to other peers. This is exactly Appwrite's "events only when whole" rule
  extended with "and clean".
- **Transforms** (thumbnails, previews) are authority-side reads, cacheable by a key of the
  parameters (Appwrite's `cache.params`, §9). Devices that can't reach the server show the
  original.
- **Share links** are a capability: a signed, expiring token for one blob (Appwrite's file token,
  §9). In syncmesh it can be a grant scoped to one blob hash, verifiable by any relay offline.
- **Quotas** per partition and per account, checked at the authority (and advised at peers,
  like rules).

### 21.8 Versioning

- **HTTP door:** a version header plus request/response transforms per version, as Appwrite does
  (§16). Cheap to copy for thin clients.
- **Mesh events** can't be transformed after signing. EC §30.3 #9 (a procedure version on the
  core, old handlers kept for a window) is the right answer; Appwrite's filters add one useful
  idea: the **input** of an old-version event can be upgraded by a pure function before replay,
  so "keep old handlers" can often be "keep an input upgrader".

### 21.9 Testing

`@syncmesh/testing` (§22) should capture the outbox: `authority.sent()` returning every email,
webhook and job dispatched, so a test can assert "refused write → nothing sent", "accepted after
a week offline → sent once", "duplicate arrival → sent once", "corrected → payload has the
authority's values". Appwrite proves the value of this with maildev and request catchers (§18).

### 21.10 Where EC is already better

| Topic | Appwrite | EC |
|---|---|---|
| Final outcome of a write | the HTTP status; realtime is at-most-once with no cursor (§10) | a signed, hash-chained checkpoint that can't be withheld or reordered (§13.1) |
| Duplicate submissions | no dedupe key in the queue; resends create new jobs (§6) | `(author, partition, seq)` dedup with the stored outcome (§12 rung 3) |
| Validation | permissions plus attribute types; no old/new comparison (§5) | rules over whole `old` and `next` rows, column limits, default deny (§8) |
| Concurrency | client-sent timestamp, last write wins otherwise (§3) | replay decides `accepted` / `corrected` / `refused` (§9.5) |
| Audit trail | optional, off in self-hosted (§15) | every write is a signed event with its verdict |
| Realtime resume | none | cursors and catch-up from the checkpoint (§15) |
| Errors | one exception class with a string type (§14) | typed `TaggedError`s with terminal vs retryable by type (§21) |
| Restore | no backups in this repo (§17) | the authority re-adopts its own checkpoints from the mesh after a restore (§13.7) |
