# PocketBase — backend dossier

| | |
|---|---|
| Platform | PocketBase: a Go framework that also ships as a ready-made single binary, with a JS client SDK |
| Repos | https://github.com/pocketbase/pocketbase · https://github.com/pocketbase/js-sdk |
| `pb:` | `/tmp/pocketbase-20261006` @ `5cec579da984436a258602a46a96302fbd31f77c` (2026-09-12, "bumped app version"). Version **v0.40.4** (`pb:CHANGELOG.md:1`; `pb:pocketbase.go:27` holds `"(untracked)"`, stamped at build time). Go 1.27, `modernc.org/sqlite` v1.57.0 (pure-Go SQLite), `dop251/goja` (JS VM), `pocketbase/dbx` v1.12.0 (`pb:go.mod:3-26`) |
| `pbjs:` | `/tmp/pbjs-20261006` @ `01efa38294141f71bc60dc6359a06c29e19b93fb`. npm `pocketbase` **0.28.1** (`pbjs:package.json`, `pbjs:CHANGELOG.md:1`) |
| `EC` | `research/engine-complete.md` in this repo |

Read: `core/`, `apis/`, `forms/`, `mails/`, `migrations/`, `cmd/`, `tests/`, `ui/embed.go`,
`tools/{hook,router,search,cron,mailer,filesystem,subscriptions,security,routine}`,
`plugins/{jsvm,migratecmd,ghupdate}`, and the SDK's `src/`. The Dart SDK and the admin UI's Svelte/JS
source were not read beyond the embed and file list.

---

## 1. What it is and its processes

**A framework and a binary.** You either run the prebuilt `pocketbase serve`, or import
`github.com/pocketbase/pocketbase`, call `pocketbase.New()`, bind hooks and call `Start()`
(`pb:pocketbase.go:73,167`). Both are the same program.

**One OS process does everything.** There is no second service, no worker, no broker.

| Part | Where it lives | Code |
|---|---|---|
| HTTP server (`net/http` + a `ServeMux` built from PocketBase's router) | in process | `pb:apis/serve.go:61-273` |
| REST API, auth, files, batch, admin SQL | in process | `pb:apis/base.go:19-55` |
| Realtime (SSE) broker and subscriptions | in memory | `pb:tools/subscriptions/broker.go`, `pb:apis/realtime.go` |
| Cron ticker | goroutine, in memory | `pb:tools/cron/cron.go:178-230` |
| Rate limiters | in memory (`app.Store()`) | `pb:apis/middlewares_rate_limit.go:148-245` |
| JS hooks (optional) | a pool of goja VMs | `pb:plugins/jsvm/jsvm.go:238-360` |
| Admin dashboard | static files embedded in the binary, served at `/_/` | `pb:ui/embed.go:11`, `pb:apis/serve.go:84` |
| Data | `pb_data/data.db` (SQLite): collections, records, `_params` settings, `_migrations`, auth system tables | `pb:core/base.go:49,1258-1316` |
| Logs | `pb_data/auxiliary.db` (a second SQLite file) | `pb:core/base.go:50,1318-1343` |
| Uploaded files | `pb_data/storage` or S3 | `pb:core/base.go` `NewFilesystem` |

**Boot order** (`pb:core/base.go:412-466`): create the data dir → open `data.db` → open
`auxiliary.db` → start the logger → run system migrations → load the collections cache → load
settings. `Serve` then runs all migrations again (system + app), builds the router, binds CORS,
triggers `OnServe`, builds the mux and listens (`pb:apis/serve.go:66-273`). Cron starts from an
`OnServe` handler with priority 999 (`pb:core/base.go:1434`).

**Two connection pools per database.** A "concurrent" pool for reads (default 120 open) and a
"nonconcurrent" pool capped at **one** connection for writes (`pb:core/base.go:34-37,1258-1290`).
`app.DB()` routes `SELECT` to the first and everything else to the second (`pb:core/base.go:525-535`). That is how PocketBase serializes SQLite writes inside one process.

**Several processes on the same `pb_data`** (for example the CLI while the server runs) tell each
other about settings and collection changes by touching files in a notify directory watched with
fsnotify (`pb:core/notify_watcher.go:19-80`). There is no cluster mode: limiters, subscriptions and
cron are per process.

**Restart** replaces the process with `execve` (UNIX only), used by restore and by JS hot reload
(`pb:core/base.go:822-845`).

## 2. Programming model

**Everything is a hook.** One generic type carries app events, model events, request events and
HTTP middleware:

```go
type Handler[T Resolver] struct { Func func(T) error; Id string; Priority int }   // pb:tools/hook/hook.go:12-33
```

- `Bind` keeps handlers sorted by `Priority`, stable for equal priorities (`pb:tools/hook/hook.go:99-101`).
  A handler with an existing `Id` replaces it; `Unbind(id)` removes it.
- `Trigger(event, finalFuncs...)` builds a chain: each handler must call `e.Next()` to continue. The
  framework's default action is the last link (`pb:tools/hook/hook.go:153-173`). Not calling
  `e.Next()` stops everything after it, including the database write.
- **Tags.** `app.OnRecordCreate("posts")` returns a `TaggedHook` that wraps each handler and skips it
  unless the event's tags (collection id or name, table name) match (`pb:tools/hook/tagged.go:40-70`).

```go
// a user writes
app.OnRecordCreateRequest("posts").BindFunc(func(e *core.RecordRequestEvent) error {
    e.Record.Set("status", "pending")
    return e.Next()
})

app.OnRecordAfterCreateSuccess("posts").BindFunc(func(e *core.RecordEvent) error {
    // fires only after the row is committed
    return e.Next()
})

app.OnServe().BindFunc(func(se *core.ServeEvent) error {
    se.Router.GET("/hello/{name}", func(e *core.RequestEvent) error {
        return e.JSON(http.StatusOK, map[string]string{"hi": e.Request.PathValue("name")})
    }).Bind(apis.RequireAuth())
    return se.Next()
})
```

**Three kinds of record hook.** This split is the main thing to understand
(`pb:core/app.go:740-1580`):

| Kind | Example | Fires for | Inside the DB transaction? |
|---|---|---|---|
| request hook | `OnRecordCreateRequest` | only the REST API route | no; it wraps the whole handler |
| model hook | `OnRecordCreate`, `OnRecordValidate`, `OnRecordCreateExecute` | every `app.Save()`, from any code path | yes, when the save runs in one |
| after hook | `OnRecordAfterCreateSuccess` / `...Error` | every save | no: deferred until the transaction commits or rolls back |

`OnRecord*` are proxies: a system handler at priority −99 on `OnModel*` re-triggers the record
hook when the model is a record (`pb:core/record_model.go:57-130`).

**The exact path of `POST /api/collections/posts/records`:**

| # | Step | Code |
|---|---|---|
| 1 | global middlewares, sorted by priority: CORS (−1041), activity logger (−1040), panic recover (−1030), load auth token (−1020), superuser IP allowlist (−1015), security headers (−1010). The global rate limiter (−1000) is unbound on the records group | `pb:apis/middlewares.go:30-49`, `pb:apis/middlewares_cors.go:28`, `pb:apis/record_crud.go:28` |
| 2 | route middleware: body limit computed from the collection's file fields (−990) | `pb:apis/record_crud.go:31`, `pb:apis/middlewares_body_limit.go:42-75` |
| 3 | handler: find collection; collection rate limit `posts:create`; `CreateRule == nil` and not superuser → 403 | `pb:apis/record_crud.go:209-233` |
| 4 | load the body into a form; check the **create rule** against the proposed row; grant manage access if the manage rule passes | `pb:apis/record_crud.go:235-338` |
| 5 | `OnRecordCreateRequest` chain; its final action is `form.Submit()` → `app.Save()` | `pb:apis/record_crud.go:346-372`, `pb:forms/record_upsert.go:284-292` |
| 6 | `OnModelCreate` → `OnRecordCreate` → `OnModelValidate` → `OnRecordValidate` → `OnModelCreateExecute` → `OnRecordCreateExecute` → `INSERT` (with lock retry) | `pb:core/db.go:273-330` |
| 7 | `OnModelAfterCreateSuccess` → `OnRecordAfterCreateSuccess`: at once if there is no transaction, otherwise on commit | `pb:core/db.go:343-362` |
| 8 | realtime broadcast, itself an after-success handler | `pb:apis/realtime.go:419-436` |
| 9 | JSON response, written after commit when inside a transaction | `pb:apis/record_helpers.go:571-583` |

**Routing.** Groups and routes carry middlewares that are themselves hook handlers with an `Id` and
`Priority`. At mux build time all parent-group, group and route middlewares go into **one** hook per
route, sorted by priority, so declaration order only breaks ties; `.Unbind(id)` excludes one
(`pb:tools/router/router.go:83-140`).

**Context and DI.** There is no container. Handlers receive `*core.RequestEvent` with `App`, `Auth
*Record`, `Request`, `Response` and helpers (`e.JSON`, `e.BindBody`, `e.RequestInfo()`)
(`pb:core/event_request.go:24-90`, `pb:tools/router/event.go:166-366`). Inside a transaction the
event carries a transaction-scoped app, so `e.App.Save(...)` joins the transaction.

**JS hooks** use the same hooks with lower-camel names (§11):

```js
onRecordCreateRequest((e) => { e.record.set("status", "pending"); e.next() }, "posts")
routerAdd("GET", "/hello", (e) => e.json(200, { message: "Hello!" }), $apis.requireAuth())
```

## 3. Data

**Model.** A *collection* is a table plus metadata: type (`base`, `auth`, `view`), fields, indexes,
five API rules and options (`pb:core/collection_model.go:351-385`). Every field has a stable `id`.
Record ids default to 15 chars of `[a-z0-9]`; a client may send its own id on create
(`pb:core/collection_model.go:966-969`).

**Schema changes are diffs by field id.** `SyncRecordTableSchema` creates the table, or for an
update: drops indexes, renames the table, drops columns whose field id disappeared, adds new
columns, renames columns whose id stayed but name changed (through a temporary name, so swaps
work), then recreates indexes, all in one transaction (`pb:core/collection_record_table_sync.go:21-150`).
A rename is never mistaken for drop + add.

**Access.** `app.DB()` is a `dbx` query builder; records via
`app.FindRecordById`, `app.FindRecordsByFilter(collection, filter, sort, limit, offset, params...)`
(`pb:core/app.go:580-703`), using the same filter language as API rules (§5).

**Transactions.**
- `app.RunInTransaction(func(txApp core.App) error)` nests: an inner call reuses the outer
  transaction (`pb:core/db_tx.go:25-50`).
- `txApp.TxInfo().OnComplete(func(txErr error) error)` registers a callback for after commit or
  rollback (`pb:core/db_tx.go:85-110`). After-success hooks and "write the response after commit" are
  built on it.
- These callbacks live in memory. A crash between `COMMIT` and the callback loses them.

**Migrations.**

| Aspect | How | Code |
|---|---|---|
| Go | `m.Register(up, down, optFilename)`; the file name defaults to the caller's file | `pb:core/migrations_list.go:61-80` |
| JS | `migrate((app) => {…}, (app) => {…})` in `pb_migrations/` | `pb:plugins/jsvm/internal/types/types.go:1279` |
| order | sorted by file name (Unix-timestamp prefix) | `pb:core/migrations_list.go:43-55` |
| apply | all pending migrations in **one** transaction spanning `data.db` and `auxiliary.db`; recorded in `_migrations` | `pb:core/migrations_runner.go:122-170` |
| roll back | `migrate down [n]` reverts the last n | `pb:core/migrations_runner.go:179` |
| re-apply | optional `ReapplyCondition` per migration | `pb:core/migrations_list.go:13` |
| system vs app | system migrations at bootstrap, app migrations at serve | `pb:core/base.go:446`, `pb:apis/serve.go:66` |
| automigrate | when a superuser changes a collection in the dashboard, a request hook writes a migration file with the diff (up and down) and marks it applied in the same transaction. OAuth2 provider configs are left out | `pb:plugins/migratecmd/automigrate.go:18-95`, `pb:plugins/migratecmd/migratecmd.go:82-87` |
| snapshot | `migrate collections` writes every collection as JSON; applying it calls `ImportCollectionsByMarshaledJSON(json, deleteMissing)` | `pb:plugins/migratecmd/migratecmd.go:198-202`, `pb:plugins/migratecmd/templates.go:355`, `pb:core/app.go:482` |

**Seeds:** none; people use migrations. **Branching / preview databases:** none; tests clone the
data dir (§18). **Triggers and DB functions:** not used; logic is in hooks. **Views:** a `view`
collection is a SQL view with API rules (`pb:core/app.go` `SaveView`, `CreateViewFields`).

**SQLite settings.** Every connection opens with `busy_timeout(10000)`, `journal_mode(WAL)`,
`journal_size_limit(200000000)`, `synchronous(NORMAL)`, `foreign_keys(ON)`, `temp_store(MEMORY)`,
`cache_size(-32000)`, defensive mode (`pb:core/db_connect.go:14`). On a lock error it retries up to
12 times (50 ms → 1 s), detecting the error by **matching the message text** "database is locked"
(`pb:core/db_retry.go:15-60`). A daily cron runs `wal_checkpoint(TRUNCATE)` and `PRAGMA optimize`
(`pb:core/base.go:1451-1466`). Logs go to a separate file so log writes never take the data write
lock (`pb:core/base.go:1500-1530`).

**What the single-binary SQLite choice buys and costs:**

| Buys | Costs |
|---|---|
| one file to deploy, back up (`VACUUM INTO`) and restore | one writer per database file; all writes queue on one connection |
| reads scale across many connections in WAL | no horizontal scale: rate limits, realtime and cron are per process |
| no network hop to the DB; hooks run in the same transaction as the write | `synchronous=NORMAL` in WAL can lose the last commits on power loss (OS crash), not on process crash |
| transactional DDL: a whole migration batch or schema diff is atomic | `ALTER` limits are worked around by add/rename sequences |
| cross-process cache invalidation with files | a second process on the same `pb_data` must be on the same host |

## 4. Identity

**Auth collections.** Any number of `auth` collections; each record is an account with `email`,
`password`, `tokenKey`, `verified` (`pb:core/collection_model_auth_options.go:100-150`). Superusers
are records of the system collection `_superusers`.

| Method | Code | Notes |
|---|---|---|
| password | `pb:apis/record_auth_with_password.go` | identity fields configurable (email, username …) |
| OTP by email | `pb:apis/record_auth_otp_request.go:17-115`, `pb:apis/record_auth_with_otp.go` | 8 digits, 3 min by default; after 10 live OTPs the last one is reused; unknown email gets a dummy `otpId` (enumeration guard); the email is sent fire-and-forget |
| OAuth2 | `pb:apis/record_auth_with_oauth2.go`, `pb:tools/auth/*.go` | ~35 providers plus generic OIDC; PKCE option; links stored in `_externalAuths`; can create the user with `createData` |
| MFA | `pb:apis/record_helpers.go:189-256` | "two different methods": the first success returns 401 `{mfaId}`; a second success with a **different** method within the MFA window completes. Optional MFA rule decides who needs it |
| magic link, passkeys, TOTP apps, anonymous, SAML | — | not present |

**Tokens.** HS256 JWTs, signed with `record.tokenKey + collection.authToken.secret`
(`pb:core/record_tokens.go:51-73`). Verification re-reads the record and rebuilds the key, so every
authenticated request costs a lookup (`pb:core/record_query.go:483-540`). Five token types: auth,
file, verification, password reset, email change, each with its own secret and duration (auth
5 days, file 3 min) (`pb:core/collection_model_auth_options.go:60-93`). Sent as the `Authorization`
header; a `Bearer ` prefix is optional (`pb:apis/middlewares.go:184-224`).

**Refresh and revocation.**
- `POST …/auth-refresh` returns a new token for a still-valid refreshable one.
- **Revoke all of a user's sessions:** change `tokenKey`. It changes automatically on password or
  email change (`pb:core/record_model.go:1443-1457`).
- **Revoke everyone in a collection:** change the collection's secret; live realtime clients of that
  collection are logged out (`pb:apis/realtime.go:333-358`).
- There is no session table, so no per-device sign-out and no session list.

**Impersonation and API keys.** `POST /api/collections/{c}/impersonate/{id}`, superusers only,
returns a **non-refreshable** token with a custom duration (`pb:apis/record_auth_impersonate.go:11-41`).
That is also how you make a long-lived service token. Nothing marks or logs the token as
impersonated beyond `refreshable: false`.

**Auth gates and alerts.**
- `authRule` runs after any successful sign-in and can refuse it (e.g. `verified = true`)
  (`pb:apis/record_helpers.go:58-61`).
- **New-device alert:** fingerprint `MD5(ip + userAgent)`, up to 5 known origins in `_authOrigins`;
  an unknown one sends an email (`pb:apis/record_helpers.go:589-650`).
- Superuser sign-in is refused outside the IP allowlist (`pb:apis/record_helpers.go:45-50`).
- First superuser: the installer prints a URL carrying a 30-minute static token
  (`pb:apis/installer.go:25-40`); or `pocketbase superuser upsert email pass`
  (`pb:cmd/superuser.go:34`).

**Auth hooks:** `OnRecordAuthRequest` plus one per flow (`OnRecordAuthWithPasswordRequest`,
`…OAuth2…`, `…OTP…`, `OnRecordAuthRefreshRequest`, password reset, verification, email change)
(`pb:core/app.go:1359-1480`).

**SDK:**
```ts
const pb = new PocketBase("https://example.com");
await pb.collection("users").authWithPassword("a@b.co", "secret");      // pbjs:src/services/RecordService.ts:358
await pb.collection("users").authWithOAuth2({ provider: "google" });    // popup + realtime "@oauth2" topic, :545-670
const { otpId } = await pb.collection("users").requestOTP("a@b.co");    // :1092
await pb.collection("users").authWithOTP(otpId, "12345678");            // :1114
const asUser = await pb.collection("users").impersonate(id, 3600);      // returns a new Client, :1143
pb.authStore.onChange((token, record) => { … });                         // pbjs:src/stores/BaseAuthStore.ts:215
```

## 5. Authorization and tenancy

**Five rules per collection** — `listRule`, `viewRule`, `createRule`, `updateRule`, `deleteRule`
(`pb:core/collection_model.go:358-362`) — plus, on auth collections, `authRule`, `manageRule`
(admin-like edits of other users' auth fields) and the MFA rule.

| Rule value | Means | Code |
|---|---|---|
| `nil` | superusers only (the default) | `pb:core/record_query.go:605-608` |
| `""` | anyone | `pb:core/record_query.go:610-613` |
| an expression | allowed when the row matches | `pb:core/record_query.go:615-638` |

Superusers skip every rule (`pb:core/record_query.go:600-603`).

**The filter language** (parsed by `ganigeorgiev/fexpr`, compiled by `pb:tools/search/filter.go`):

| Piece | Examples | Code |
|---|---|---|
| operators | `= != > >= < <= ~ !~`; "any of" forms `?= ?!= ?> …` for multi-value fields | `pb:tools/search/filter.go:181-230,461-475` |
| row fields | `author`, `author.org.name` (relation paths, up to 6 deep), back-relations `comments_via_post` | `pb:core/record_field_resolver_runner.go:22,438-500` |
| request | `@request.auth.*`, `@request.body.*`, `@request.query.*`, `@request.headers.*`, `@request.method`, `@request.context` | `pb:core/record_field_resolver.go:97-125` |
| other tables | `@collection.members.user` (an arbitrary join) | `pb:core/record_field_resolver_runner.go:76-200` |
| modifiers | `:isset`, `:changed`, `:length`, `:each`, `:lower` | `pb:core/record_field_resolver.go:19-26` |
| macros, functions | `@now`, `@yesterday`, … (server clock); `geoDistance(...)`, `strftime(...)` | `pb:tools/search/identifier_macros.go:15-40`, `pb:tools/search/token_functions.go:13-110` |
| limits | 200 expressions, 3500 characters | `pb:tools/search/provider.go:19-31` |

Illustrative rule a user writes (syntax from the code above):
`@request.auth.id != "" && (author = @request.auth.id || @collection.members.user ?= @request.auth.id)`.

**How a rule becomes SQL.** Each identifier resolves to a column (adding `LEFT JOIN`s for relation
paths) or, for `@request.*`, to a randomly named bound parameter `{:fXXXXXXXXXX}`
(`pb:core/record_field_resolver.go:306-380`). Equality uses `IS` / `IS NOT` with null fallbacks
(`pb:tools/search/filter.go:340-420`); multi-value fields become `EXISTS`-style subqueries
(`pb:tools/search/multi_match_subquery.go`). Then per operation:

| Operation | What runs | On failure | Code |
|---|---|---|---|
| list | rule `AND` client filter in one `WHERE` | rows are absent | `pb:apis/record_crud.go:52-70` |
| view, update, delete | `FindRecordById(…, ruleFunc)`: the stored row must match | **404** (no existence leak) | `pb:apis/record_crud.go:439-461,561-583` |
| create | the proposed row is exported as params into a CTE `WITH {{tmp}} AS (SELECT {:p} AS [[col]], …)`, then `SELECT 1 FROM tmp WHERE <rule>` | 400 | `pb:apis/record_crud.go:270-329` |

Consequences:
- **Update rules see the stored row only.** New values are reachable only as `@request.body.x`
  (raw request input), not as "the row after the change".
- **Rules are checked on the concurrent (read) pool before the write**, outside the write
  transaction (`pb:apis/record_crud.go:309,459`). A concurrent write between check and save is not
  re-checked.
- Rules are enforced **only by the REST handlers** and realtime. `app.Save()` from Go or JS skips
  them.
- `@now` and `@collection` make a rule depend on the clock and on other tables.
- Clients may not use `@collection.` or `@request.` in their own filters (`pb:apis/record_helpers.go:511-534`).
- A list with a rule and a filter that keeps returning nothing gets a random 0–500 ms delay, against
  timing probes on hidden fields (`pb:apis/record_crud.go:104-121`).

**Tenancy, orgs, teams, invitations, roles:** none built in. Tenancy is a relation field plus rules
(`org = @request.auth.org`), roles are a select field on the user. **UNVERIFIED** whether the
dashboard offers templates for this; no code for it in `core` or `apis`.

## 6. Background work

**Cron is the only background mechanism.**

| Property | Behaviour | Code |
|---|---|---|
| API | `app.Cron().MustAdd(id, "*/5 * * * *", fn)`; JS `cronAdd(id, expr, fn)` | `pb:tools/cron/cron.go:70-110`, `pb:plugins/jsvm/binds.go:105-127` |
| tick | every minute, aligned to :00, UTC by default | `pb:tools/cron/cron.go:37-45,178-208` |
| run | each due job in its own goroutine (`FireAndForget`, panic recovered and logged) | `pb:tools/cron/cron.go:219-230`, `pb:tools/routine/routine.go:14-36` |
| overlap | none prevented: a slow job can run twice at once | same |
| missed runs | skipped while the process is down; no catch-up, no persistence | same |
| retries, backoff, dead letters | none | — |
| admin | `GET /api/crons` lists jobs; `POST /api/crons/{id}` runs one now (superusers) | `pb:apis/cron.go:15-60` |
| system jobs | daily DB optimize, logs cleanup every 6 h, rate-limiter cleanup, scheduled backups | `pb:core/base.go:1451,1652`, `pb:apis/middlewares_rate_limit.go:219`, `pb:core/backup.go:33-80` |

**No queues, workflows, outbox or idempotency keys.** Work that should not block a request is done
with `routine.FireAndForget`: OTP emails (`pb:apis/record_auth_otp_request.go:103-110`), storage
deletes after a record delete (`pb:core/base.go:1394-1430`), realtime sends. Delivery is
**at most once**: lost on crash, never retried. The after-success hooks are the nearest thing to an
outbox, and they are in memory too (§3).

## 7. Events and integrations

- **In-process hooks** are the event system (§2). There is no pub/sub between processes.
- **Database change events** reach browsers through realtime (§10). No CDC, no change feed for
  servers.
- **Outgoing webhooks:** none. No code mentions webhooks. Users call out with `$http.send({ url,
  method, body, timeout })` from a hook (`pb:plugins/jsvm/binds.go:891-940`, timeout 120 s by
  default) or `net/http` in Go.
- **Incoming webhooks:** no signing or verification helpers.

## 8. Messaging

- **Email only.** `mailer.Mailer` has one method, `Send(*Message) error`
  (`pb:tools/mailer/mailer.go:12-30`). The client is SMTP when configured, else `sendmail`
  (`pb:core/base.go:655-690`).
- **Templates** are per auth collection: verification, password reset, email change, OTP, auth
  alert. Placeholders `{APP_NAME}`, `{APP_URL}`, `{RECORD:<field>}` (HTML-escaped) and per-flow ones
  (`{TOKEN}`, `{OTP}`); the body is rendered into a shared HTML layout
  (`pb:mails/record.go:54-127,251-300`).
- **Hooks:** `OnMailerSend` for every message and `OnMailerRecord*Send` per flow, so a user can
  rewrite or replace the send (`pb:core/app.go:1230-1275`). `POST /api/settings/test/email` sends a
  test (`pb:apis/settings.go:18`).
- **Delivery:** synchronous or fire-and-forget; no queue, retry or delivery log.
- **SMS, push, in-app notifications:** none.

## 9. Files

| Aspect | How | Code |
|---|---|---|
| declaring | a `file` field: `maxSize`, `maxSelect`, `mimeTypes`, `thumbs`, `protected` | `pb:core/field_file.go:78-114` |
| upload | multipart on record create/update (or the batch API); body limit computed from the collection's file fields | `pb:apis/record_crud.go:690-730`, `pb:apis/middlewares_body_limit.go:42-75` |
| storage | local dir or S3-compatible (own S3 client) | `pb:tools/filesystem/internal/{fileblob,s3blob}` |
| download | `GET /api/files/{collection}/{recordId}/{filename}`, proxied through the server, rate-limited as `file` | `pb:apis/file.go:44-46,85-217` |
| protected files | need `?token=` (a file token, 3 min, from `POST /api/files/token`) **and** the collection's view rule | `pb:apis/file.go:62-83,109-135` |
| thumbnails | `?thumb=100x100` (or sizes listed on the field), made on first request; singleflight per thumb and a semaphore of `NumCPU+2` workers, 60 s wait | `pb:apis/file.go:26-41,164-240` |
| delete | a deleted record's file prefix is removed in the background | `pb:core/base.go:1394-1430` |
| not present | resumable/chunked upload, presigned direct-to-S3 URLs, CDN, scanning, per-user quotas | — |

Backups don't include S3 files (`pb:core/backup_create.go:39-41`).

## 10. Realtime

**Transport: Server-Sent Events.**

1. `GET /api/realtime` opens the stream; the server sends `PB_CONNECT` with a `clientId`
   (`pb:apis/realtime.go:43-100`). Idle timeout 5 min, max lifetime 30 min (`:68-70`).
2. `POST /api/realtime` with `{clientId, subscriptions}` sets the topics. The auth on this request
   must match the one bound to the client earlier (`pb:apis/realtime.go:184-256`).
3. Topics: `posts/*` (list rule), `posts/RECORD_ID` (view rule), each with optional
   `?options={"query":…,"headers":…}` so `filter`, `expand`, `fields` apply per subscription
   (`pb:apis/realtime.go:600-613`).

**How a write becomes messages** (`pb:apis/realtime.go:419-526,594-770`):
- after-success hooks on create and update call `realtimeBroadcastRecord`;
- clients are split in chunks of 150, each chunk in a goroutine;
- **for every client and every matching subscription**, the rule and the client filter run as a SQL
  query against the record (`realtimeCanAccessRecord`, `:856-905`);
- each message is sent with `FireAndForget` into an **unbuffered** channel
  (`pb:tools/subscriptions/client.go:96,274-285`), so order between two messages is not guaranteed
  and a slow client holds goroutines, not a bounded buffer.
- **Deletes:** messages are computed *before* the delete (a cascade may remove rows the rule needs),
  held in a "dry cache", and sent after commit, or dropped on rollback (`:459-526`).
- **Auth changes:** a client's auth is refreshed when its record changes and cleared when the record
  or collection is deleted or the secret rotates (`:333-418`).

**No resume.** The SDK reconnects forever with intervals 200 ms … 2 s and resubmits its topics
(`pbjs:src/services/RealtimeService.ts:24-27,419-470`); events during the gap are lost.
`onDisconnect(activeSubscriptions)` tells the app (`:51`).

**Presence and broadcast channels:** none. Custom messages are possible from Go through
`app.SubscriptionsBroker()` (`pb:core/app.go:91`).

## 11. Functions and compute

- **No serverless.** Server code is Go compiled into the binary, or JS run by the `jsvm` plugin.
- **jsvm** (`pb:plugins/jsvm/jsvm.go:61-360`):
  - files `pb_hooks/*.pb.js` run once in a *loader* VM, which registers hooks, routes
    (`routerAdd`, `routerUse`) and cron (`cronAdd`);
  - **each handler's source text is recompiled into an executor VM** from a pool
    (`pb:plugins/jsvm/binds.go:60-63`), so a handler can't close over variables of the file that
    declared it;
  - the pool prewarms 15 VMs by default (`pb:examples/base/main.go:42-48`); when all are busy a
    throwaway VM is created (`pb:plugins/jsvm/pool.go:57-63`);
  - `--hooksWatch` restarts the process when a hook file changes;
  - bindings: `$app`, `$apis`, `$http`, `$os`, `$security`, `$mails`, `$filesystem`, `$template`,
    `require`, `console` (`pb:plugins/jsvm/jsvm.go:290-310`).
- **Isolation and limits:** none. Hooks run in the server process with OS access; no CPU, memory or
  time limits except the 120 s `$http` default.
- **Cold start:** n/a — one long-lived process.

## 12. Configuration, secrets and environments

- **Boot config** is CLI flags and `pocketbase.Config`: data dir, dev mode, encryption env name,
  query timeout, pool sizes, `--http`, `--https`, `--origins`, hook and migration dirs
  (`pb:pocketbase.go:47-63`, `pb:cmd/serve.go:17-75`, `pb:examples/base/main.go:27-80`).
- **Runtime settings** (SMTP, S3, backups, rate limits, trusted proxy, batch, logs, app name/URL,
  superuser IPs) are one JSON row in `_params`, edited from the dashboard or
  `PATCH /api/settings`, reloaded live with `OnSettingsReload` (`pb:core/settings_model.go:122-184`,
  `pb:apis/settings.go:15-21`).
- **Encryption at rest:** if the env var named by `--encryptionEnv` holds a 32-char key, the
  settings row is AES-GCM encrypted (`pb:core/settings_model.go:245-275`,
  `pb:core/settings_query.go:57-80`, `pb:tools/security/encrypt.go:14-37`). Token secrets and OAuth2
  client secrets live in `_collections.options` **unencrypted**
  (`pb:core/collection_model_auth_options.go:74-93,537`).
- **Rotation:** change a token secret and its tokens die. No key versioning.
- **Environments / preview environments:** none; only `--dev`, which prints SQL and lowers the log
  level.

## 13. Reliability

| Concern | Behaviour | Code |
|---|---|---|
| rate limiting | fixed window, in memory, keyed by client IP. Rules are `{label, audience, maxRequests, duration}`; labels match `METHOD /path`, a path prefix, `collection:action`, `*:action`; audience `""` / `@guest` / `@auth`. **Off by default.** Superusers and allow-listed IPs skip it | `pb:apis/middlewares_rate_limit.go:28-200,320-370`, `pb:core/settings_model.go:177-184` |
| client IP | from trusted proxy headers, rightmost by default | `pb:core/event_request.go:40-75` |
| body limits | 32 MiB default; per collection from file fields; batch 128 MiB | `pb:apis/middlewares_body_limit.go:14-75`, `pb:apis/batch.go:104-108` |
| timeouts | HTTP read/write 5 min, read-header 1 min; SQL query 30 s; batch transaction 3 s | `pb:apis/serve.go:152-154`, `pb:core/base.go:38`, `pb:core/db_retry.go:20-35`, `pb:apis/batch.go:95-98` |
| retries | SQLite lock retry only (§3) | `pb:core/db_retry.go:44-60` |
| caching | collections cache in memory; parsed filters (500 entries) | `pb:core/app.go` `FindCachedCollectionByNameOrId`, `pb:tools/search/filter.go:30,104` |
| shutdown | `OnTerminate` → `server.Shutdown` with a **1 s** deadline | `pb:apis/serve.go:171-195` |
| health | `GET /api/health` → `{code, message, data}`; extra data for superusers. No readiness | `pb:apis/health.go:11-50` |
| circuit breakers, backpressure | none (realtime has none, §10) | — |

## 14. Errors

- **One error type:** `router.ApiError{ Status, Message, Data }` with constructors per status
  (`pb:tools/router/error.go:36-131`).
- **Mapping:** a non-`ApiError` becomes 404 if it wraps `sql.ErrNoRows` or `fs.ErrNotExist`, else
  400 (`pb:tools/router/error.go:134-147`). Panics become 500 (`pb:apis/middlewares.go:253-285`).
- **Field errors:** validation errors become `data: { field: { code, message, params? } }`, nested
  for nested errors; other errors expose only a generic `validation_invalid_value`
  (`pb:tools/router/error.go:150-230`). Raw error text stays in the log, not the response.
- **Rules:** a failed view/update/delete rule is 404; create is 400; MFA needed is 401 `{mfaId}`
  (§4, §5).
- **SDK:** `ClientResponseError { url, status, response, isAbort, originalError }`
  (`pbjs:src/ClientResponseError.ts:6-60`).

## 15. Observability

- **Logs** go through `slog` into a batching handler (200 entries or 3 s) that writes `_logs` in
  `auxiliary.db` (`pb:core/base.go:1500-1560`).
- **Request log** per request: type, execTime, url, method, status, referer, user agent, auth
  collection, optional auth id, error and details (`pb:apis/middlewares.go:350-440`).
- **Retention** `Logs.MaxDays`, cleaned every 6 h (`pb:core/base.go:1652`). API: list, hourly stats,
  view, truncate (`pb:apis/logs.go:19-22`); viewer in the dashboard.
- **Not present:** tracing, metrics, request ids (no code mentions request ids), an audit log of
  superuser actions or impersonation.

## 16. API surface

- **REST + JSON** under `/api` (`pb:apis/base.go:39-52`): collections, records CRUD, record auth,
  files, realtime, batch, settings, logs, backups, crons, health, and `POST /api/sql` (superusers run
  raw SQL, up to 1000 rows, 3 min) (`pb:apis/sql.go:16-60`).
- **List queries:** `page`, `perPage` (max 1000), `sort`, `filter`, `expand`, `fields`, `skipTotal`
  (`pb:tools/search/provider.go:19-31`).
- **Batch:** `POST /api/batch` runs up to 50 create / update / upsert / delete requests in **one
  transaction** with a 3 s timeout; each item goes through the normal handler and hooks; off by
  default (`pb:apis/batch.go:26-240`, `pb:core/settings_model.go:172-176`).
- **No OpenAPI, no GraphQL, no RPC, no versioning.** The dashboard shows per-collection API docs
  (`pb:ui/src/apiPreview/`).
- **SDKs:** JS (`pbjs`) and Dart (**UNVERIFIED**, not cloned). No type generation: records are
  `RecordModel` unless the user passes a generic (`pbjs:src/Client.ts:236`).
- **CORS:** default origins `*`, set by `--origins` (`pb:apis/serve.go:62-80`).
- **CSRF:** tokens travel in the `Authorization` header, never cookies, so there is no CSRF
  surface; the SDK keeps the token in `localStorage` (`pbjs:src/stores/LocalAuthStore.ts`).

```ts
const page = await pb.collection("posts").getList(1, 20, { filter: pb.filter("title ~ {:q}", { q }) });
const batch = pb.createBatch();                       // pbjs:src/Client.ts:229
batch.collection("posts").create({ title: "a" });     // pbjs:src/services/BatchService.ts:30
await batch.send();                                   // :46
pb.autoCancellation(false);                           // duplicate requests are cancelled by default, :247
```

## 17. Operations

- **Dashboard** at `/_/`, embedded in the binary: collection editor (which feeds automigrate),
  record browser, rule editor with API preview, settings, logs, backups, crons, SQL runner. UI
  extensions are served from `/_/extensions` (`pb:apis/extensions.go:19-70`).
- **CLI:** `serve [domains]` (with Let's Encrypt via autocert, `pb:apis/serve.go:134-140`),
  `superuser upsert|create|update|delete|otp|ips` (`pb:cmd/superuser.go`), `migrate up|down|create|collections`,
  `update` (self-update from GitHub releases, `pb:plugins/ghupdate`).
- **Deploy:** copy the binary and `pb_data`; that's the only mode (self-hosted).
- **Backups** (`pb:core/backup_create.go:26-110,200-270`):
  - a zip of `pb_data`; both databases copied with `VACUUM INTO` (write lock held only for that
    statement); files deleted during the backup are copied in first;
  - stored locally or on S3; scheduled by cron with keep-N (`pb:core/backup.go:33-80`);
  - API to list, create, upload, download, delete, restore (`pb:apis/backup.go:19-24`).
- **Restore** extracts the zip, swaps directory contents and restarts with `execve`; reverts on
  failure; marked experimental and UNIX-only (`pb:core/backup_restore.go:50-190`). No point-in-time
  recovery.
- **Import/export:** collections as JSON (`PUT /api/collections/import`,
  `pb:apis/collection.go:26`). No record export.

## 18. Testing

- `tests.NewTestApp()` copies a data dir (default `tests/data`) to a temp dir per app
  (`pb:tests/app.go:74-135`).
- `TestApp.EventCalls` counts every hook fired; `TestMailer` captures messages
  (`pb:tests/app.go:24-70`, `pb:tests/mailer.go:13`).
- `tests.ApiScenario{ Method, URL, Body, Headers, ExpectedStatus, ExpectedContent,
  NotExpectedContent, ExpectedEvents, BeforeTestFunc, AfterTestFunc, TestAppFactory, Delay,
  Timeout }` drives the real router (`pb:tests/api.go:24-110`). `ExpectedEvents` asserts exactly which
  hooks ran and how often.
- Real SQLite always; no fakes for the DB.
- **Time control:** none public. Filter macros read a package variable `timeNow` that only internal
  tests swap (`pb:tools/search/identifier_macros.go:11-13`).

## 19. Everything else

- **Search:** `~` is `LIKE`; no full-text index (no FTS code found). **Geo:** `geoPoint` field and
  `geoDistance()` in filters.
- **Vectors / AI, feature flags, payments, analytics:** none.
- **i18n:** the SDK sends a `lang` (`pbjs:src/Client.ts:120-123,179`); no server code reads it
  (**UNVERIFIED** beyond a grep for `Accept-Language`).
- **Erasure:** deleting a record cascades along relation fields with `cascadeDelete`
  (`pb:core/field_relation.go:82-84`) and removes its files; no export-my-data or erasure tooling.
- **Record enrich:** `OnRecordEnrich` adds or hides fields per request (`pb:core/app.go:1006-1022`).

## 20. Public API catalog

| Package | Export | Signature (as declared) | Purpose |
|---|---|---|---|
| `pocketbase` | `New` / `NewWithConfig` | `func New() *PocketBase` / `func NewWithConfig(config Config) *PocketBase` | create the app (`pb:pocketbase.go:73,88`) |
| `pocketbase` | `(*PocketBase).Start` | `func (pb *PocketBase) Start() error` | run the CLI (`:167`) |
| `core` | `App` | interface, ~250 methods | the app (`pb:core/app.go:28`) |
| `core` | `App.Save` | `Save(model Model) error` | validate and persist with hooks |
| `core` | `App.RunInTransaction` | `RunInTransaction(fn func(txApp App) error) error` | nested transactions (`:368`) |
| `core` | `App.TxInfo` | `TxInfo() *TxAppInfo` | `OnComplete(fn func(txErr error) error)` (`:52`, `pb:core/db_tx.go:85`) |
| `core` | `App.FindRecordsByFilter` | `(collectionModelOrIdentifier any, filter string, sort string, limit int, offset int, params ...dbx.Params) ([]*Record, error)` | query with the rule language (`:636`) |
| `core` | `App.CanAccessRecord` | `(record *Record, requestInfo *RequestInfo, accessRule *string) (bool, error)` | evaluate a rule (`:695`) |
| `core` | `App.OnRecordCreateRequest` | `(tags ...string) *hook.TaggedHook[*RecordRequestEvent]` | REST create hook (`:1512`) |
| `core` | `App.OnRecordAfterCreateSuccess` | `(tags ...string) *hook.TaggedHook[*RecordEvent]` | after commit (`:1052`) |
| `core` | `App.Cron` | `Cron() *cron.Cron` | scheduler (`:88`) |
| `core` | `App.NewMailClient` | `NewMailClient() mailer.Mailer` | SMTP or sendmail (`:95`) |
| `core` | `App.CreateBackup` / `RestoreBackup` | `(ctx context.Context, name string) error` | backups (`:121,133`) |
| `core` | `App.ImportCollections` | `(toImport []map[string]any, deleteMissing bool) error` | schema import (`:482`) |
| `core` | `(*Record).NewAuthToken` / `NewStaticAuthToken` | `() (string, error)` / `(duration time.Duration) (string, error)` | tokens (`pb:core/record_tokens.go:42-48`) |
| `hook` | `Hook[T].Bind` / `BindFunc` / `Unbind` / `Trigger` | `Bind(handler *Handler[T]) string` … `Trigger(event T, oneOffHandlerFuncs ...func(T) error) error` | hook chains (`pb:tools/hook/hook.go`) |
| `router` | `RouterGroup.GET/POST/…`, `.Bind`, `.BindFunc`, `.Group` | `GET(path string, action func(e T) error) *Route[T]` | routes (`pb:tools/router/group.go:33-150`) |
| `apis` | `RequireAuth`, `RequireSuperuserAuth`, `RequireGuestOnly`, `BodyLimit`, `Gzip`, `CORS`, `Static` | `func RequireAuth(optCollectionNames ...string) *hook.Handler[*core.RequestEvent]` … | middlewares (`pb:apis/middlewares.go:62-152`) |
| `migrations` / `core` | `AppMigrations.Register` | `Register(up func(txApp App) error, down func(txApp App) error, optFilename ...string)` | migrations (`pb:core/migrations_list.go:61`) |
| `tests` | `NewTestApp`, `ApiScenario` | `func NewTestApp(optTestDataDir ...string) (*TestApp, error)` | testing (`pb:tests/app.go:74`) |
| jsvm globals | `onX`, `routerAdd`, `routerUse`, `cronAdd`, `cronRemove`, `migrate` | `routerAdd(method, path, handler, ...middlewares)`, `cronAdd(jobId, cronExpr, handler)`, `migrate(up, down?)` | JS hooks (`pb:plugins/jsvm/internal/types/types.go:43-107,1279`) |
| `pocketbase` (npm) | `Client` | `new PocketBase(baseURL = "/", authStore?, lang = "en-US")` | SDK (`pbjs:src/Client.ts:179`) |
| npm | `collection(idOrName)` | `collection<M = RecordModel>(idOrName: string): RecordService<M>` | records (`:236`) |
| npm | `RecordService` | `getList(page, perPage, options)`, `getFullList`, `getOne`, `create`, `update`, `delete`, `subscribe(topic, callback, options)`, auth methods | (`pbjs:src/services/CrudService.ts:34-200`, `RecordService.ts:146-1150`) |
| npm | `filter` | `filter(raw: string, params?: { [key: string]: any }): string` | safe filter building (`pbjs:src/Client.ts:302`) |
| npm | `createBatch` | `createBatch(): BatchService` | batch (`:229`) |

## 21. Gaps for syncmesh

### 21.1 Hooks and side effects on an offline-first mesh

In PocketBase a write and its judgement are the same moment. In syncmesh they are weeks apart: the
write lands on a device, other peers fold it as advice, and only the authority's verdict in a
checkpoint is final (EC §1, §4, §13). So the question is which PocketBase hook layer corresponds to
which syncmesh moment.

| PocketBase layer | What it is there | syncmesh moment | Verdict |
|---|---|---|---|
| **request hook** `OnRecordCreateRequest` (§2) | runs once, at the HTTP door, with the caller and the request; may refuse before the write | the authority's `.server` guard: it has `principal` and `request?`, and a throw is a refusal before `mesh.tx` (EC §9.2, §9.5) | **already in EC.** Note what PocketBase shows: request hooks don't fire for writes from other entry points. syncmesh events arrive by relay, peer and CDC too, so the guard must key on the **procedure**, never on the door (EC invariant 3) |
| **model hook** `OnRecordCreate` / `OnRecordCreateExecute` (§2) | runs inside the save, on every code path, can change the row | `.handler`: runs on the device now and is **replayed** by the authority inside its transaction (EC §4) | **already in EC**, with one hard rule PocketBase doesn't need: it must be deterministic and side-effect free, because it runs on the author's device and again at the authority (other peers only fold the signed changes). An email in a model hook would be sent twice, the first time before any verdict |
| **after hook** `OnRecordAfterCreateSuccess` (§2, §3) | fires after `COMMIT`, never on rollback; in memory | **after the authority's verdict commits**: `accepted` or `corrected`, never on `refused` or on a peer's advice | **steal, made durable.** This is EC §28 #8 (`after(() => …)` through a transactional outbox). Shape below |
| **after-error hook** `OnRecordAfterCreateError` | fires on rollback | `refused` at the authority | **steal**: the same `after` with the outcome, so a refusal can notify the author by email when they're offline (EC only delivers it in-app via `onOverruled`, §11) |
| `TxInfo().OnComplete` (§3) | a callback on transaction end | the verdict transaction | **adapt**: not a callback; a row |

**Shape (adapt for the mesh).** PocketBase's after hooks are lost on a crash between commit and
callback, and OTP mail is fire-and-forget (§6). syncmesh needs at-least-once with a key:

- `after(fn)` is available in `.server` steps and in the authority's replay of `.handler`
  (`{ …, after }` in the context, EC §9.5 table). On the device it's a no-op (the build plugin can
  strip it, EC §9.6).
- Calling it **writes an outbox row in the same SQL transaction that records the verdict** (EC §11.5
  step 5, §16 "one transaction per batch"), keyed by the event id `(author, partition, seq)` plus a
  per-call index. A corrected event writes the outbox from the authority's effects, not the
  device's.
- A worker drains the outbox after the covering checkpoint is fsynced (EC §13.7 "durability"), with
  retries and backoff, under the advisory-lock lease so one instance runs it (EC §30.3 #10). The key
  goes to providers as their idempotency key.
- A **`.server`-only** procedure (online call) can use the same `after`; its key is EC §9.7's
  `(principal, x-request-id, hash(input))`.
- Per-table triggers ("whenever an invoice is inserted, by any procedure") are what `OnModel*` gives
  PocketBase. EC removed per-table `hooks` on purpose (EC §9.9). If they come back, they must read
  the **verdict stream** (accepted rows per checkpoint) with a durable cursor, not fire inline.

### 21.2 Capability gaps

| Capability | PocketBase (§) | Nearest EC | Verdict |
|---|---|---|---|
| **Durable side effects** | after hooks + fire-and-forget (§2, §6) | §28 #8 (open) | **steal + adapt**, §21.1 |
| **Scheduled jobs** | in-process cron, list and run-now API, no overlap guard, no catch-up (§6) | §20 (`setInterval`), §30.3 #10 | **steal** the declaration and the operator view: `createServer({ cron: { sweep: { every: "0 * * * *", run: (api) => api.issues.sweepStale(…) } } })`, each run under the advisory-lock lease, with a "last run / next run / run now" surface. **Adapt:** a cron body calls `.server` procedures, so its writes are authority events and replicate; never raw SQL |
| **Job queue / retries / dead letters** | none (§6) | none | **steal from elsewhere**: the outbox in §21.1 is the queue; it needs a dead-letter state visible in devtools (EC §22) |
| **Email / messaging** | mailer interface, per-flow templates, `OnMailerSend`, test mailer (§8) | none (identity mail is Better Auth's, EC §7.2) | **adapt**: a `mailer` port consumed only by the outbox, plus a test double in `@syncmesh/testing` (like `TestMailer`). Skip templates: app code |
| **Rate limits per user / procedure** | rules by label (`collection:action`, path) and audience, per IP, settings-editable (§13) | §12 rung 0 (per-peer + per-IP budgets), §21 `RateLimited`, §28 #11 (per-user, open) | **adapt.** Steal labels-by-procedure and audience (`guest` / `auth`) for the **HTTP door and online `.server` calls**. Don't apply request-rate rules to ingest of signed offline events: a phone back after a week sends hundreds at once, legitimately. On ingest, limit by bytes and park (backpressure), never refuse; refusal stays a verdict |
| **Revoke all sessions of an account** | rotate `tokenKey` (§4) | §7.3 `_revocations` per grant, §17 custody | **steal**: a `_revocations` row naming an **account** (or a device) that voids every grant issued before it. Judged at basis like any revocation (EC §13.6) |
| **Impersonation / support access** | superuser-only static token, not marked (§4) | none | **steal + improve**: the issuer mints a grant whose claims carry `impersonatedBy: account`; every event signed under it is marked, so the checkpoint chain is the audit trail. Short `validFor`, no `mayIssue` |
| **New-device alert** | `_authOrigins` fingerprint + email (§4) | §7.2 grant exchange | **steal**: the grant exchange already sees a new device public key; that is a stronger fingerprint than IP+UA. Send through the outbox |
| **Operator console** | embedded dashboard, superusers, IP allowlist, SQL runner, logs, backups, crons (§17) | §22 devtools (device-side) | **adapt**: a server-side console served by `createServer` over the same procedures: partitions, refusals, parked events, grants and revocations, outbox, cron. Every write from it is an authority event (a correction, EC §13.9). **Skip** the raw SQL runner for writes: direct SQL is refused by design (EC §13.9) |
| **Backups and restore** | `VACUUM INTO` zip, cron, S3, keep-N, restore by swap + restart (§17) | §13.7 (restore semantics only), §7.1 (device re-key) | **steal** the mechanism for the SQLite authority adapters (`sqlite-node`, `sqlite-bun`): `VACUUM INTO` is an online consistent copy. **Adapt**: restore must start in "collect checkpoints from the mesh, or open a new epoch" mode before judging (EC §13.7); a backup must never be restored onto a device without re-keying (EC §7.1) |
| **Migrations with renames** | stable field ids; diff-by-id renames; automigrate files; snapshot import; down migrations (§3) | §6 "Evolution" (additive only; breaking = new partition kind) | **steal** stable column ids in `syncSchema` so a rename is a rename. **Adapt**: devices offline for weeks still send events in the old shape (EC §6 `schemaVersion`), so a rename needs a mapping kept by the authority, not just an `ALTER`. Data backfills run as a `.server` procedure recorded in a `_migrations` table, so their writes are signed and replicate. Closes part of EC §28 #12 |
| **Rule language gaps** | `:changed`, `:isset`, `:length`, `:each`; back-relations; `?=` any-of (§5) | §8.1-8.2 | **steal two**: a `has`-style any-of over a list **column** (`next.tags.includes(x)`), and `:length` (`next.tags.length.atMost(10)`); both deterministic. `:changed` is already `only` / `except` / `columns`. **Skip** `@now` and `@collection` (clock and arbitrary joins break EC §8.3 determinism; relations cover joins, §8.7) |
| **Rule failure on reads = 404** | view/update/delete return 404 when the rule hides the row (§5) | §8.6 HTTP door, §21 errors | **steal**: at the HTTP door, an update or delete of a row the caller can't read answers `NotFound`, not `PolicyDenied`, so refusals don't confirm existence |
| **Protected file URLs for browsers** | short-lived file token in the query string + view rule (§9) | §19 blobs | **steal**: `<img src>` can't send a grant. A signed blob URL `(partition, hash, exp)` minted by the HTTP door for a caller covered for that partition, a few minutes long |
| **Blob validation and thumbnails** | `maxSize`, `mimeTypes`, lazy thumbs with singleflight + semaphore (§9) | §19 | **steal** `maxSize` / `mimeTypes` on the blob column, checked at the ladder's columns rung (EC §12 #14). **Adapt** thumbnails: a derivative is a new content-addressed blob made by whoever has the original (device or server), referenced from the row; never a server-only transform that offline peers can't serve |
| **Live server-only queries for thin clients** | SSE with per-subscription rule + filter (§10) | §28 #11 (open) | **adapt**: steal the transport (SSE is simple, proxy-friendly), not the model. Each message carries the checkpoint number, and a reconnect resumes from it (EC §15 cursors), which PocketBase lacks |
| **Health and readiness** | `/api/health` only (§13) | `$status` is device-side (EC §18) | **steal + extend**: `server.fetch` answers `/health` (process up) and `/ready` (migrations applied, authority key loaded, checkpoint lease held or standby) |
| **Graceful shutdown** | 1 s `Shutdown` (§13) | §20 `stop()` | **specify**: stop admitting, finish in-flight judging, emit and fsync the pending checkpoint, release the advisory lock, then close sockets |
| **Body and input limits** | 32 MiB default, per-collection from file fields (§13) | §12 rung 0 frame size | **steal**: derive the HTTP door's body limit from the procedure's input schema and blob columns |
| **Request log store** | batched `slog` → separate SQLite file, retention, stats API (§15) | §22, `onTelemetry`, §30.3 #10 (OTel) | **steal** the separate log database for SQLite authorities (log writes never take the data write lock) and a retention knob. Add request ids, which PocketBase lacks (the orpc package already exports `REQUEST_ID_HEADER`, EC §24) |
| **Runtime settings + encryption** | `_params` JSON row, AES-GCM with an env key, live reload (§12) | §7.2 keys from the secret manager | **skip** runtime-editable settings (config as code). Issuer and authority key rotation stays EC §28 #9 |
| **Test harness** | cloned data dir, `ExpectedEvents` hook counts, `TestMailer` (§18) | §22 `@syncmesh/testing` | **steal** `ExpectedEvents`: assert which procedures, guards, replays and outbox entries ran, and how many times, per scenario. Pairs with the rejection suite |
| **Batch API** | 50 REST writes in one transaction (§16) | §9, §11.5 | **skip**: a procedure is already one transaction and one event |
| **JS-in-Go hooks** | goja VM pool, hot reload (§11) | — | **skip**: syncmesh is TypeScript end to end |
| **Outgoing webhooks** | none (§7) | none | gap in both. **Adapt** later as an outbox consumer that signs payloads |
| **Erasure** | cascade delete + files (§19) | §28 #10, §30.3 #7 | both thin; nothing to steal |

### 21.3 What EC already does better

- **Rules see `old` and `next` as whole rows, evaluated inside the write**, and default to deny
  (EC §8.1, §8.3). PocketBase's update rule sees the stored row plus raw `@request.body`, runs on a
  separate read before the write (a race), and `nil` vs `""` is an easy-to-miss default.
- **One ladder at every door** (EC §12, invariant 3). PocketBase enforces rules only in REST
  handlers and offers `@request.context` so rules can differ by door; `app.Save()` skips them.
- **Deterministic rules** (EC §8.3). `@now` and `@collection` joins would give peers different
  answers.
- **Realtime with cursors and certified state** (EC §10, §15). PocketBase loses events on
  disconnect, doesn't order messages, and runs one SQL rule check per client per subscription per
  write.
- **Idempotent writes** (EC §2 #2, §12 rung 3, §9.7). PocketBase has no idempotency keys; a
  client-chosen record id is its only guard against a duplicate create.
- **Typed errors with an outcome class** (EC §21). PocketBase decides lock retries by matching error
  text (`pb:core/db_retry.go:51-53`), which EC §13.8 rules out.
- **Verdicts are an audit log** (EC §13.1): the signed checkpoint chain records every decision.
  PocketBase has no audit log.
- **Revocation reaches offline peers** (EC §7.3, §17). PocketBase revocation works only because every
  request goes to the server.

### 21.4 SQLite lessons for syncmesh's adapters

For `sqlite-node`, `sqlite-bun` and `sqlite-expo`, especially when one of them is the authority:

- **One write connection plus a read pool** (`pb:core/base.go:1258-1290`). EC §30.3 #4's
  per-partition serialization collapses to one global writer on SQLite, so group commit (one
  transaction per ingest batch) matters more than on Postgres.
- **`busy_timeout` before WAL** in the connection string (`pb:core/db_connect.go:11-14`).
- **`synchronous=NORMAL` is not enough for the authority.** EC §13.7 requires checkpoints to be
  fsynced before emission; WAL + NORMAL can lose the last commits on power loss. The authority's
  SQLite adapter should use `FULL` (at least for the transaction that commits a checkpoint).
  Devices can keep `NORMAL`: a lost local write is still in the author's log or re-sent.
- **A separate database file for logs and telemetry** keeps those writes off the data write lock
  (`pb:core/base.go:1318-1343`).
- **Online backup with `VACUUM INTO`** and a daily `wal_checkpoint(TRUNCATE)` + `PRAGMA optimize`
  (`pb:core/backup_create.go:210,256`, `pb:core/base.go:1451-1466`).
- **Don't classify `SQLITE_BUSY` by message text**; use the driver's error code.
- **A SQLite authority is one process.** No fleet: availability comes from the checkpointer stand-in
  (EC §13.7), not from running two servers on one file.

### 21.5 Couldn't verify

- The admin UI's internals (Svelte source) beyond its file list and embed.
- The Dart SDK.
- Whether any server code reads the SDK's `lang`; a grep found none.
- Throughput numbers for PocketBase's single writer or realtime fan-out; nothing in the repo measures
  them.
