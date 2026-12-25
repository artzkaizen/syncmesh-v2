# Supabase

A dossier on how Supabase runs a backend, read from source on 2026-10-06, and what of it
`research/engine-complete.md` (EC) doesn't have yet.

## Header

| Tag | Repo | Commit | Clone path | Version read |
|---|---|---|---|---|
| `sb-auth:` | https://github.com/supabase/auth (GoTrue) | `ce9a8eee0cc042be8c7a42981a7ddae631e41d91` | `/tmp/sb-auth-20261006` | 2.197.0 (`CHANGELOG.md:3`) |
| `sb-rt:` | https://github.com/supabase/realtime | `6b03e7efeb0e0c841ab2d9e528ff71a8f8e912fe` | `/tmp/sb-realtime-20261006` | 2.140.10 (`mix.exs:7`) |
| `sb-st:` | https://github.com/supabase/storage | `307c5e31cc428a3367599a711f8b906cdf8b5832` | `/tmp/sb-storage-20261006` | `package.json:141` says 1.11.2; the CLI pins image `storage-api:v1.79.33` (the field looks stale) |
| `sb-js:` | https://github.com/supabase/supabase-js | `cb7682857665fd9e83cfae4212f8d1550370b41c` | `/tmp/sb-supabase-js-20261006` | tag `v2.117.3-canary.0`; CHANGELOGs say 2.117.2 |
| `sb-cli:` | https://github.com/supabase/cli | `5319636ad893252c6457ca34cd67dd1f0d8c1629` | `/tmp/sb-cli-20261006` | `0.0.0-automated` (stamped at release); now a TypeScript/Effect monorepo with a leftover Go copy in `apps/cli-go` |
| `sb-edge:` | https://github.com/supabase/edge-runtime | `d4a4f606a90e8c66864219c9b1d31ef0e3e3f626` | `/tmp/sb-edge-runtime-20261006` | tag `v1.77.4`; Deno 2.1.4 (`deno/Cargo.toml:3`) |
| `sb-pg:` | https://github.com/supabase/postgres | `53aef2ca811fb8dd0e2a513fe9f01953c96a62de` | `/tmp/sb-postgres-20261006` | image `17.11.0.004` (`ansible/vars.yml:10-12`) |
| `sb-sup:` | https://github.com/supabase/supabase (sparse: `apps/studio` data and Integrations, `docker/`) | `53a637a359ece4777e699292b3bb83421f1d63ad` | `/tmp/sb-studio-20261006` | self-host compose, studio `2026.09.07` |
| `pgrst:` | https://github.com/PostgREST/postgrest | `cc508891ccf604e1a0372adfa4f3b3c6a3136dc4` | `/tmp/sb-postgrest-20261006` | 17 (`postgrest.cabal:3`); compose pins v14.17, CLI pins v16.4 |
| `pgnet:` | https://github.com/supabase/pg_net | `8df36f0967c57951727198ad6ec11b4b7d6b4637` | `/tmp/sb-pgnet-20261006` | 0.20.4 (`Makefile:36`), same as `sb-pg:nix/ext/versions.json:358` |
| `pgmq:` | https://github.com/pgmq/pgmq | `8cc0959b2489c5622af5e5cf6fd8eb8a0b7fd459` | `/tmp/sb-pgmq-20261006` | upstream 1.13.1 (`pgmq-extension/pgmq.control:2`); **Supabase ships 1.5.1** (`sb-pg:nix/ext/versions.json:415`) |
| `pgcron:` | https://github.com/citusdata/pg_cron | `5cedfa472ccc83567aa23ec645925ed8489a7797` | `/tmp/sb-pgcron-20261006` | 1.6 (`pg_cron.control:2`); Supabase ships 1.6.4 |
| `vault:` | https://github.com/supabase/vault | `ace8280dd4fa145c7377085c5512918315db36a7` | `/tmp/sb-vault-20261006` | 0.3.1 (`Makefile:3`) |

Not cloned: Supavisor (pooler), postgres-meta, Logflare, Studio's `packages/pg-meta` (it holds the
SQL for exposing queues and creating Vault secrets) and `@supabase/phoenix` (realtime-js's socket).
Anything that depends on them is marked **UNVERIFIED**.

---

## 1. What it is and its processes

Supabase is a **platform**: a set of separate services around one Postgres database. Each service
is its own process and language. They share three things: the database (with its roles), the JWT
that GoTrue signs, and an HTTP gateway in front.

| Service | Language | Path on the gateway | Compose / CLI |
|---|---|---|---|
| gateway (Envoy, earlier Kong) | — | `:8000` | `sb-sup:docker/docker-compose.yml:70-107` |
| auth (GoTrue) | Go | `/auth/v1/` | `:109` |
| rest (PostgREST) | Haskell | `/rest/v1/`, `/graphql/v1` (pg_graphql inside Postgres) | `:249` |
| realtime | Elixir/Phoenix | `/realtime/v1/` | `:284` |
| storage | TypeScript/Fastify | `/storage/v1/` | `:331` |
| imgproxy | Go | internal to storage | `:394` |
| meta (postgres-meta) | TypeScript | `/pg/` | `:417` |
| functions (edge-runtime) | Rust + Deno | `/functions/v1/` | `:434` |
| db (Postgres + extensions) | C | — | `:477` |
| supavisor (pooler) | Elixir | — | `:532` |
| studio (dashboard) | Next.js | `/` | `:15` |

Gateway prefixes are in `sb-sup:docker/volumes/api/envoy/lds.template.yaml:263-570`. The local CLI
starts the same set in this order: postgres, logflare, vector, kong, gotrue, mailpit, realtime,
postgrest, storage, imgproxy, edge_runtime, pg_meta, studio, supavisor
(`sb-cli:apps/cli/src/command-internal/service-catalog.ts:20-39`).

**How they talk.**
- **Through Postgres.** Every data service connects as a login role and switches to the caller's
  role per transaction, copying the JWT claims into settings. PostgREST does
  `set_config('role', …)` and `set_config('request.jwt.claims', …)`
  (`pgrst:src/library/PostgREST/Query/PreQuery.hs:40-55`). Storage does the same
  (`sb-st:src/internal/database/postgres/scope.ts:13-22`). Realtime does it to check channel
  policies (`sb-rt:lib/realtime/tenants/authorization.ex:230-242`). Row Level Security then runs
  inside Postgres.
- **Through the JWT.** GoTrue signs it (`sb-auth:internal/tokens/service.go:975`); the others verify
  it alone, by signature and `exp`, with keys from `/.well-known/jwks.json`
  (`sb-auth:internal/api/jwks.go:15-29`; `pgrst:src/library/PostgREST/Auth/Jwt.hs:63`;
  `sb-st:src/http/plugins/jwt.ts:36-68`; `sb-rt:lib/realtime_web/channels/auth/jwt_verification.ex:15-35`).
- **Through Postgres queues and background workers** inside the database: pg_net (outbound HTTP),
  pg_cron (schedules), pgmq (queues), all preloaded
  (`sb-pg:ansible/files/postgresql_config/postgresql.conf.j2:693`).
- **Realtime reads the WAL**: a logical replication slot per tenant for Postgres changes and for
  database broadcasts (§10).

## 2. Programming model

There is no server framework. A developer declares an endpoint in one of four places.

| Where | How it is declared | What runs it |
|---|---|---|
| a table, view or column | `create table …` + RLS policies in a migration | PostgREST turns the schema into REST |
| a Postgres function | `create function …`; called as `POST /rest/v1/rpc/<fn>` | PostgREST, in its request transaction |
| an Edge Function | `supabase/functions/<name>/index.ts` with `Deno.serve(...)` | edge-runtime, one V8 isolate per worker |
| a trigger, cron job or queue consumer | SQL | Postgres itself, or pg_net / pg_cron workers |

As a user writes it:

```ts
const { data, error } = await supabase.from("todos").insert({ title }).select();   // PostgREST
const { data: n } = await supabase.rpc("claim_number", { invoice_id });              // a Postgres function
const { data: r } = await supabase.functions.invoke("send-receipt", { body: { id } }); // an Edge Function
```

(`sb-js:packages/core/postgrest-js/src/PostgrestQueryBuilder.ts:1086-1101`,
`sb-js:packages/core/postgrest-js/src/PostgrestClient.ts:508-535`,
`sb-js:packages/core/functions-js/src/FunctionsClient.ts:204-207`.)

**Context and dependency injection.** None in the usual sense. The "context" of a SQL endpoint is
the set of Postgres settings PostgREST writes before the query: `search_path`, per-role settings,
`role`, `request.jwt.claims`, `request.method`, `request.path`, `request.headers`,
`request.cookies`, `timezone`, function settings and app settings
(`pgrst:src/library/PostgREST/Query/PreQuery.hs:39-66`). SQL reads them through helpers such as
`auth.uid()` = `nullif(current_setting('request.jwt.claim.sub', true), '')::uuid`
(`sb-pg:migrations/db/init-scripts/00000000000001-auth-schema.sql:94-95`). An Edge Function gets
the `Request`, env vars and whatever client it builds.

**The order a PostgREST request passes through** (`pgrst:src/library/PostgREST/MainTx.hs:95-111`):
1. The gateway routes by prefix and checks the API key (`lds.template.yaml`, RBAC per route).
2. PostgREST verifies the JWT: signature, `exp`, then the role claim
   (`pgrst:src/library/PostgREST/Auth/Jwt.hs:63`, `:116-121`).
3. It opens **one transaction**, with an isolation level per role or per function
   (`MainTx.hs:119-124`; default `ReadCommitted`).
4. It runs the settings query above (`mqTxVars`).
5. It runs the `db-pre-request` function if configured (`MainTx.hs:107-111`,
   `pgrst:src/library/PostgREST/Query/PreQuery.hs:68-69`). This is the only "middleware" hook.
6. It runs the main query. RLS applies inside it.
7. It rolls back if the client sent `Prefer: tx=rollback` or the server is set to roll back all
   (`MainTx.hs:252-261`); otherwise it commits.

**GoTrue's own middleware order** (`sb-auth:internal/api/api.go:169-200`): recoverer → request id →
`Sb-Forwarded-For` → structured logger → XFF → 1 MiB body limit → per-request timeout → tracing →
DB cleanup → background email task → CORS. Per route, rate limiter then CAPTCHA, then
`requireAuthentication` or `requireAdminCredentials` (e.g. `api.go:255-262`, `:275`, `:360`).
Handlers open their own transactions; there is no transaction middleware
(`sb-auth:internal/storage/dial.go:371-375`).

**Storage's order** (`sb-st:src/app.ts:79-103`): connection-close-on-error → blob response →
request context → signals → tenant id (`onRequest`) → metrics → tracing → request log → header
validator → routes. Per authenticated route: JWT (`preHandler`) → a Postgres connection scoped to
the caller → the `Storage` object (`sb-st:src/http/routes/object/index.ts:27-30`).

**Edge Functions.** A main worker receives every request and creates or reuses a user worker by
service path (`sb-edge:examples/main/index.ts:144-221`):

```ts
const worker = await EdgeRuntime.userWorkers.create({ servicePath, memoryLimitMb, workerTimeoutMs,
  noModuleCache, envVars, forceCreate, cpuTimeSoftLimitMs, cpuTimeHardLimitMs });
return await worker.fetch(req, { signal });
```

There are no guards, interceptors or pipes. Per-function JWT checking is a config flag,
`verify_jwt` (`sb-cli:packages/config/src/functions.ts:25-70`).

## 3. Data

**Access.** Direct Postgres. Clients reach it through PostgREST (REST), pg_graphql (GraphQL, off by
default: `sb-pg:migrations/db/migrations/20260421000000_pg_graphql-off-by-default.sql:2`), or a
direct or pooled connection. The postgrest-js builder: `select`, `insert`, `upsert` (with
`Prefer: resolution=merge-duplicates`), `update`, `delete`, about 40 filters, `.rpc()`,
`.rollback()` (`sb-js:packages/core/postgrest-js/src/PostgrestQueryBuilder.ts:905-1736`,
`PostgrestTransformBuilder.ts:967`, `PostgrestFilterBuilder.ts:182-2180`).

**App migrations (CLI).**
- `supabase migration new <name>` writes `supabase/migrations/<YYYYMMDDHHMMSS>_<name>.sql`
  (`sb-cli:apps/cli/src/command-internal/migration-file.ts:42-59`). Names must match
  `/^([0-9]+)_(.*)\.sql$/` (`migration-history.ts:67`). Order is the timestamp.
- History lives in `supabase_migrations.schema_migrations(version, name, statements)`
  (`migration-history.ts:27-40`). A file's statements run in one implicit transaction and its
  history row is inserted in the last batch, so it is recorded only if every statement succeeds
  (`migration-apply.ts:385-396`). `-- pg-delta: transaction=false` opts out (`:395`).
- `db push` applies pending files; out-of-order local files are refused unless `--include-all`
  (`migration-pending.ts:21-22,47-99`). It also applies `roles.sql` and upserts Vault secrets
  (`commands/db/push/db-push-core.ts:235-259`).
- **No down migrations.** `migration down --last n` drops user schemas and re-applies up to an
  earlier version (`commands/migration/down/down.handler.ts:118-127`). `migration repair --status
  applied|reverted` edits history by hand (`repair.command.ts:13`). `migration squash` rebuilds
  through a shadow database (`squash.handler.ts:82-85,317-320`).
- **`db diff`** writes a migration by diffing the live database against a shadow database that
  replayed the local migrations (`commands/db/diff/diff.handler.ts:607-648`). Engines: pg-delta
  (in process), migra, pgAdmin's differ, or the old pg-schema-diff (`diff.command.ts:14-35`,
  `command-internal/diff-engine.ts:12-36`).

**Service migrations.** Each service owns its schema and migrates it at boot:
- GoTrue: 76 up-only SQL files, run by gobuffalo pop into `schema_migrations`
  (`sb-auth:cmd/migrate_cmd.go:76-111`).
- Storage: 73 tenant files and 29 multitenant files, run by `postgres-migrations` with hash
  checks and a global advisory lock (`sb-st:src/internal/database/migrations/migrate.ts:1094`,
  `:1125-1139`). Strategy `on_request`, `progressive` or `full_fleet`
  (`migrate.ts:71-76`; `sb-st:src/config.ts:593`).
- Realtime: 88 Ecto migrations per tenant database, run when `migrations_ran` is behind
  (`sb-rt:lib/realtime/tenants/migrations.ex:20-124`, `:282-286`).

**Seeds.** `[db.seed] sql_paths = ["./seed.sql"]`
(`sb-cli:apps/cli/src/shared/init/project-init.templates.ts:67-72`). They run after migrations on a
fresh `start`, on `db reset` and on `migration down`; `db push` seeds only with `--include-seed`.
A file whose sha256 is already in `supabase_migrations.seed_files` is skipped
(`sb-cli:apps/cli/src/command-internal/migrate-and-seed.ts:57-89`, `seed.ts:92-118`).

**Branching and preview databases.** `supabase branches create` calls the Management API
`createABranch({ ref, branch_name, git_branch, region, persistent, with_data, … })`
(`sb-cli:apps/cli/src/commands/branches/create/create.handler.ts:90-100`). The branch itself is
created by the hosted platform (**UNVERIFIED**: not in any clone). Per-branch config overrides go
in `[remotes.<name>]` blocks matched by `project_id` (`sb-cli:packages/config/src/base.ts:45-80`,
`config-document.ts:84`).

**Functions and triggers.** Plain Postgres. Supabase adds wrappers that make triggers useful:
`supabase_functions.http_request()` for webhooks (§7), `realtime.broadcast_changes()` (§10).

**Transactions.** One per PostgREST request (`MainTx.hs:96`, `transactionNoRetry`). A multi-step
write is a Postgres function called by `.rpc()`. Isolation is per role or per function
(`MainTx.hs:119-124`). There are no client-side transactions across requests.

**Type generation.** `supabase gen types --lang typescript|go|swift|python` introspects the database
with `@supabase/typegen` (`sb-cli:apps/cli/src/commands/gen/types/types.command.ts:16-53`,
`types.generator.service.ts:68`). Types flow **from the database to the code**.

## 4. Identity

GoTrue is a full auth server.

| Capability | Where |
|---|---|
| `/token` grants: `password`, `refresh_token`, `id_token`, `pkce`, `web3` | `sb-auth:internal/api/token.go:40-68` |
| password sign-up | `signup.go:110` |
| OAuth: 25 built-in providers plus `custom:` providers | `external.go:605-695` |
| `id_token` sign-in (Apple, Google, Azure, Facebook, Keycloak, Kakao, …) | `token_oidc.go:45-126` |
| magic link, email or SMS OTP | `magic_link.go:41`, `otp.go:63,102`, `verify.go:95` |
| **anonymous users** (`/signup` with no email or phone) | `api.go:238-245`, `anonymous.go:12` |
| SSO / SAML 2.0 (crewjam/saml) | `sso.go:40`, `samlacs.go:48` |
| passkeys (WebAuthn login) | `passkey_authentication.go:33,69` |
| Web3: Solana, Ethereum | `web3.go:54,206` |
| Supabase as an OAuth 2.1 / OIDC provider | `internal/api/oauthserver`, `api.go:446-462` |
| SCIM | `api.go:464-471` |

**MFA.** Factor types `totp`, `phone`, `webauthn`, `recovery_code`
(`sb-auth:internal/models/factor.go:36-39`). Enroll, challenge, verify, unenroll
(`internal/api/mfa.go:337,597,1020,1056`). Assurance levels `aal1`–`aal3`
(`models/sessions.go:23-25`) and the methods used (`amr`) go into the JWT
(`tokens/service.go:683,727-728`). Enrolling a factor or removing a verified one needs AAL2
(`mfa.go:131`, `:1074`).

**The access token** (`sb-auth:internal/tokens/service.go:79-92`):

```go
type AccessTokenClaims struct {
    jwt.RegisteredClaims
    Email, Phone string; AppMetaData, UserMetaData map[string]interface{}; Role string
    AuthenticatorAssuranceLevel string `json:"aal,omitempty"`; AuthenticationMethodReference AMRClaim `json:"amr,omitempty"`
    SessionId string `json:"session_id,omitempty"`; IsAnonymous bool `json:"is_anonymous"`; ClientID, Scope string
}
```

Signed with RS256 (also AWS KMS), ES256, EdDSA or HS256, with a `kid`
(`sb-auth:internal/conf/jwk.go:127,207-218`; `service.go:975-988`). Several keys can be held, so
signing keys rotate by `kid`.

**Sessions and refresh.**
- Tables `sessions` and `refresh_tokens` (`models/sessions.go:78-101`, `models/refresh_token.go:26-38`).
- Rotation on by default; a reuse interval; reuse detection (`conf/configuration.go:927-931`).
  v1 tokens: reusing a revoked token outside the interval revokes the whole family
  (`service.go:395-406`). v2 tokens are HMAC'd `{version, session, counter}`
  (`internal/crypto/refresh_tokens.go:28-36`); a reuse that isn't a race destroys the session
  (`service.go:523-576`).
- Session policy: `timebox`, `inactivity_timeout`, `single_per_user`, `allow_low_aal`
  (`configuration.go:275-282`), checked in `Session.CheckValidity` (`sessions.go:215-232`).
- Logout scopes `global`, `local`, `others` (`logout.go:15-64`).
- **Revocation reaches GoTrue at once, the other services only at `exp`.** GoTrue's
  `requireAuthentication` loads the session (`auth.go:20-42`). PostgREST, Storage and Realtime check
  only the signature and `exp` (citations in §1); Realtime re-arms a timer to the token's `exp`
  (`sb-rt:lib/realtime_web/channels/realtime_channel.ex:815-830`).

**API keys and service accounts.** No per-app service accounts. There are two project keys: `anon`
(publishable) and `service_role` (secret), which are JWTs or newer `sb_` keys mapped by the gateway
(`sb-sup:docker/docker-compose.yml:96-101`). `service_role` is a Postgres role with `bypassrls`
(`sb-pg:migrations/db/init-scripts/00000000000000-initial-schema.sql:29-31`). GoTrue's admin check
is "the JWT's role is in `admin_roles`" (`sb-auth:internal/api/auth.go:53-71`; defaults
`service_role`, `supabase_admin` at `configuration.go:1163-1164`).

**Impersonation.** Not in GoTrue (no matches for "impersonat"). **UNVERIFIED**: Studio's
"impersonate a role" in the SQL editor is not in the sparse checkout.

**Admin API** (`/admin/*`, behind `requireAdminCredentials`, `api.go:359-443`): users CRUD with
keyset paging (`admin.go:118-595`), factors, passkeys, `generate_link` for signup / invite /
magiclink / recovery / email_change (`mail.go:52`), invite (`invite.go:20`), SSO providers, OAuth
clients, audit log (`audit.go:17`). Delete can be soft: it obfuscates email and phone, clears
secrets and sets `deleted_at` (`models/user.go:1054-1083`).

**Auth hooks.** Seven extension points (`sb-auth:internal/hooks/v0hooks/v0hooks.go:19-25`):
`send-sms`, `send-email`, `customize-access-token`, `mfa-verification`, `password-verification`,
`before-user-created`, `after-user-created`.
- The URI scheme picks the transport: `http(s):` or `pg-functions:`
  (`v0hooks/manager.go:163-168`).
- **HTTP hooks** are signed with Standard Webhooks (`webhook-id`, `webhook-timestamp`,
  `webhook-signature`, `v1,whsec_…` secrets), 5 s timeout, 3 tries 2 s apart, 200 KB limit
  (`internal/hooks/hookshttp/hookshttp.go:27-30,152-155,265-283`). 429/503 retry only with
  `retry-after` (`:234-241`).
- **Postgres hooks** run `select <fn>(?)` with `set local statement_timeout` of 2 s, inside the
  caller's transaction if there is one (`internal/hooks/hookspgfunc/hookspgfunc.go:17,90-114`).
- A hook rejects with `{"error":{"http_code":N,"message":"…"}}`
  (`internal/hooks/hookserrors/hookserrors.go:72-110`), or for MFA and password hooks with
  `{"decision":"reject"}` (`v0hooks.go:29,140,163`).
- The custom access token hook's output claims are validated (`tokens/service.go:735,1006`).
- **`after-user-created` runs after the commit, synchronously, and refuses to run inside a
  transaction** (`internal/api/hooks.go:15-32,116-122`; order in `anonymous.go:40-58`). If it
  fails, the user exists but the request returns an error. It is not queued or retried.

## 5. Authorization and tenancy

**The model is Postgres roles plus Row Level Security.** Every request runs as `anon`,
`authenticated` or `service_role` with its claims in settings (§1). Policies read `auth.uid()`,
`auth.jwt()` (`sb-cli:apps/cli/src/command-internal/db-bootstrap/templates/db-initial-schema-13.sql.ts:214-222`)
and table data. `service_role` and `postgres` bypass RLS
(`initial-schema.sql:29-31`; `sb-pg:migrations/db/migrations/10000000000000_demote-postgres.sql:22`).
Per-role statement timeouts: `anon` 3 s, `authenticated` 8 s (`initial-schema.sql:59-60`).

**Where it is enforced:**

| Surface | Enforcement |
|---|---|
| REST / GraphQL | RLS on tables, in PostgREST's transaction |
| Storage | RLS on `storage.objects` and `storage.buckets`, tested by a dry-run insert (`sb-st:src/storage/uploader.ts:73-99`; `migrations/tenant/0002-storage-schema.sql:83`) |
| Realtime private channels | RLS on `realtime.messages`: a probe insert then select as the user's role, rolled back (`sb-rt:lib/realtime/tenants/authorization.ex:245-345`); cached per channel until the token is refreshed (`realtime_channel.ex:1054-1056`) |
| Realtime Postgres changes | `realtime.apply_rls` re-runs each change as each subscriber's role (`…/20260709120000_fix_apply_rls_filter_role_leak.ex:114-230`) |
| Edge Functions | whatever the code does; `verify_jwt` only checks a token is present and valid |
| Queues | RLS optional on `pgmq.q_<name>`; exposure through `pgmq_public` (`sb-sup:apps/studio/data/database-queues/database-queues-create-mutation.ts:49-51`); the wrapper SQL is **UNVERIFIED** (in pg-meta) |

`app_metadata` is admin-only and `user_metadata` is user-editable; both land in the JWT
(`sb-auth:internal/api/user.go:100-102,239-240`; `service.go:83-84`). So `app_metadata` is where a
role claim goes.

**Tenancy, organizations, teams, invitations.** None in the app layer. GoTrue has no org, team or
role tables (`grep` of migrations finds none). The "tenant" in Realtime and Storage is the Supabase
**project**, not an app's customer (`sb-rt:lib/realtime/api/tenant.ex:15-37`). An app models
orgs and members as its own tables with RLS. "Invite" means an email invite to become a user
(`invite.go:20`), not a membership.

## 6. Background work

Five separate mechanisms, none of them a workflow engine.

| Mechanism | What it is | Delivery | Retries | Dead letters | Cited |
|---|---|---|---|---|---|
| **pgmq** | a queue as a table per queue; `send` is an `INSERT` | at least once, by visibility timeout | the reader re-reads after `vt` expires; `read_ct` counts tries | none built in; app checks `read_ct` and archives | `pgmq:pgmq-extension/sql/pgmq.sql:340-378,690-711,1199-1240` |
| **pg_cron** | cron and interval schedules running SQL | at most one run in flight per interval job | none | — | `pgcron:src/pg_cron.c:743-757` |
| **pg_net** | async HTTP from SQL | at most once (see below) | none | — | `pgnet:src/core.c:196-225` |
| **pg-boss** (inside Storage only) | Storage's own job queue | at least once | `retryLimit: 20`, backoff | yes, 30-day retention | `sb-st:src/internal/queue/queue.ts:63-78,275-288` |
| **`EdgeRuntime.waitUntil`** | keep a worker alive for a promise after the response | best effort; dies with the worker | none | — | `sb-edge:types/global.d.ts:201`, `ext/runtime/js/async_hook.js:6-39` |

**pgmq in detail.** A queue is `pgmq.q_<name>(msg_id, read_ct, enqueued_at, last_read_at, vt,
message, headers)` plus an archive `pgmq.a_<name>` (`pgmq.sql:1199-1240`). `send` inserts with
`vt = now + delay` (`:690-711`). `read(queue, vt, qty)` picks rows whose `vt <= clock_timestamp()`
with `FOR UPDATE SKIP LOCKED`, pushes `vt` forward and bumps `read_ct` (`:340-378`). The consumer
calls `delete` or `archive` when done (`:580-690`). Because `send` is an `INSERT`, **a send inside
the writer's transaction is a transactional outbox**: it exists only if the transaction commits.
No grep hit for dead letters or max retries in `pgmq.sql`. Studio creates queues with
`select pgmq.create(name)`, `pgmq.create_unlogged`, or `pgmq.create_partitioned`
(`sb-sup:apps/studio/data/database-queues/database-queues-create-mutation.ts:42-47`). Consumers are
app code: an Edge Function on a cron, a worker, or SQL. Supabase ships pgmq 1.5.1, older than the
upstream HEAD read here; `sb-pg:nix/tests/expected/pgmq.out:45-58` confirms the `vt` and
`read_ct` behaviour on the shipped version.

```sql
select pgmq.send('emails', '{"to":"a@b.c"}'::jsonb);
select * from pgmq.read('emails', 30, 10);   -- hide for 30 s, take 10
select pgmq.archive('emails', 42);
```

**pg_cron in detail.** `cron.job(jobid, schedule, command, …)` with RLS by `username`
(`pgcron:pg_cron.sql:18-29`); one row per run in `cron.job_run_details(status, return_message,
start_time, end_time)` (`pg_cron--1.2--1.3.sql:4-15`). An interval job that overruns queues one run,
not many (`src/pg_cron.c:743-757`). No retries, no backoff. Supabase preloads it on database
`postgres` (`sb-pg:ansible/files/postgresql_config/conf.d/pg_cron.conf:1`). Studio builds jobs as
SQL, HTTP calls, or Edge Function calls, all as `cron.schedule`
(`sb-sup:apps/studio/components/interfaces/Integrations/CronJobs/CronJobs.utils.tsx:88-123`):

```sql
select cron.schedule('sweep', '*/5 * * * *', $$ select net.http_post(url := '…/functions/v1/sweep',
  headers := '{"Authorization":"Bearer …"}'::jsonb, body := '{}'::jsonb, timeout_milliseconds := 5000) $$);
```

**pg_net in detail.** `net.http_post(...)` inserts into `net.http_request_queue` and wakes the
worker (`pgnet:sql/pg_net.sql:152-214`). The queue is an **unlogged** table (`:12-19`), so:
- the request is only visible to the worker after the caller commits (it is a normal insert);
- a Postgres crash truncates unlogged tables, so queued requests are lost.

The worker deletes a batch from the queue and sends it in the same worker transaction
(`src/core.c:196-225`, `src/worker.c:324-405`). Results go to `net._http_response`, also unlogged,
kept for `pg_net.ttl` = 6 hours (`sql/pg_net.sql:35-46`, `src/worker.c:557-559`). There is no
retry on a failed or timed-out HTTP call; the failure is just a response row. Batch 200
(`worker.c:561-563`), max timeout 600 s (`src/core.h:4`).

**Storage's own jobs** are worth noting because they are the most complete in the code base:
pg-boss with `retryBackoff`, `retryLimit: 20`, `expireInHours: 23`
(`sb-st:src/internal/queue/queue.ts:63-78`) and a dead-letter queue per queue (`:275-288`). Its
upload webhook is enqueued **before** the upload's transaction commits, on a separate connection
(`sb-st:src/storage/uploader.ts:210,254-283`), so a rolled-back upload can still fire a webhook.
A single delete fires after commit (`sb-st:src/storage/object.ts:143-181`). If the queue is off or
the enqueue fails, some events run inline (`sb-st:src/internal/queue/event.ts:259-281`). The
pg-boss dependency is a fork branch named `feat/exactly_once` (`sb-st:package.json:108`); what
"exactly once" means there is **UNVERIFIED**.

**Durable workflows, steps, idempotency keys, concurrency keys, rate keys.** None in any clone.

## 7. Events and integrations

**Database Webhooks** are a trigger function plus pg_net. The function
`supabase_functions.http_request()` takes `url, method, headers, params, timeout_ms` as trigger
arguments, builds `{old_record, record, type, table, schema}` and calls `net.http_post`, then logs
`(hook_table_id, hook_name, request_id)` to `supabase_functions.hooks`
(`sb-cli:apps/cli/src/command-internal/db-bootstrap/templates/db-webhook.sql.ts:33-105`; the same
file in `sb-sup:docker/volumes/db/webhooks.sql:28-101`). Default timeout 1000 ms. Properties that
follow from the code:
- It fires **only after the row's transaction commits** (pg_net's queue is an ordinary insert).
- It is **not signed**. Headers are whatever the trigger was created with.
- It is **not retried** and is lost on a crash (§6).
- The "delivery log" is `supabase_functions.hooks` joined to `net._http_response`, which expires
  after 6 hours.

Studio lists a trigger as a webhook when its function schema is `supabase_functions`
(`sb-sup:apps/studio/data/database-triggers/database-triggers-query.ts:52-58`).

**Database change events to clients** go through Realtime (§10): at most once, filtered by RLS.

**Database to broadcast.** `realtime.send(payload, event, topic, private)` inserts into
`realtime.messages`, and `realtime.broadcast_changes(...)` wraps a row change for a trigger
(`sb-rt:lib/realtime/tenants/repo/migrations/20260605120000_rename_broadcast_send_warning.ex:7-35`,
`…/20240919163303_add_payload_to_messages.ex:29-52`). Realtime reads them from WAL (§10). Errors in
`realtime.send` become a `WARNING` and don't abort the caller.

**Outgoing webhooks from Storage**: `{type: "Webhook", event, sentAt, tenant}` to one URL, with
`authorization: Bearer <key>`, no HMAC, 4 s timeout, retried by pg-boss on non-2xx
(`sb-st:src/storage/events/lifecycle/webhook.ts:59-64,106-195`).

**Signed outgoing calls exist only for auth hooks** (Standard Webhooks, §4).

**Verifying incoming webhooks.** No helper in any clone. An Edge Function verifies a Stripe or
GitHub signature itself.

## 8. Messaging

**Email** is auth email only.
- Mailer interface with invite, confirmation, recovery, magic link, email change,
  reauthentication and seven notification templates
  (`sb-auth:internal/mailer/mailer.go:33`; `conf/configuration.go:543-559`).
- SMTP via gomail (`internal/mailer/mailmeclient/mailmeclient.go:9,67,83`); background sending
  optional (`api.go:198-200`).
- Per-address frequency limit `SMTP.MaxFrequency` and a global email rate limit
  (`mail.go:323-326,806`).
- Local dev captures mail in Mailpit (`sb-cli:…/service-catalog.ts:20-39`).
- The `send-email` hook replaces SMTP with your own sender (§4).

**SMS** for OTP: Twilio, MessageBird, Textlocal, Vonage, Twilio Verify, or the `send-sms` hook
(`sb-auth:internal/api/sms_provider/sms_provider.go:42-58`).

**App email, push notifications, in-app notifications.** None. Apps send email from an Edge
Function, usually driven by a webhook, queue or cron. In-app notifications are a table plus
Realtime.

## 9. Files

| Capability | How | Cited |
|---|---|---|
| standard upload | stream to S3 or file backend; then in one transaction take an object lock, refuse if another version won (`KeyAlreadyExists`) unless upsert, write the row; old version deleted by a job | `sb-st:src/storage/uploader.ts:110-252` |
| upsert | header `x-upsert: true` | `sb-st:src/http/routes/object/createObject.ts:75` |
| resumable (TUS) | `@tus/server` with an S3 or file store; Postgres advisory-lock locker; 50 MB parts, 1 h URL expiry | `sb-st:src/http/routes/tus/index.ts:64-178`; `src/config.ts:467-480` |
| S3 protocol | SigV4; multipart upload, part copy | `sb-st:src/http/routes/s3/`, `src/http/plugins/signature-v4.ts:174-191` |
| signed download URL | HS/ES JWT with `{url, scope: download}`, checked against the path and `exp` | `sb-st:src/storage/object.ts:849-861,973-1006` |
| signed upload URL | RLS checked first, then a JWT with `{owner, url, upsert, scope: upload}`; default 60 s | `object.ts:945-962`; `config.ts:459-464` |
| public buckets | `/public/:bucket/*` as superuser when `public = true` | `sb-st:src/http/routes/object/getPublicObject.ts:37-63` |
| image transforms | imgproxy: width, height, `cover`/`contain`/`fill`, quality 20–100, `origin`/`avif`/`webp`; max 2000 px; per-tenant source resolution cap | `sb-st:src/storage/renderer/image.ts:14-42,383-386` |
| access rules | RLS on `storage.objects` with helpers `storage.foldername()`, `filename()`, `extension()`; `owner_id = sub` | `migrations/tenant/0002-storage-schema.sql:83-109`; `0018-…:1-5`; `src/http/plugins/jwt.ts:57` |
| per-bucket limits | `file_size_limit`, `allowed_mime_types` (exact or `type/*`) | `migrations/tenant/0013-…:1-2`, `0014:6-7`; `src/storage/validators/mime-type.ts:50-68` |
| CDN | stored `cache-control` plus `stale-while-revalidate`; purge by object, bucket or tenant | `sb-st:src/storage/renderer/renderer.ts:175-206`; `src/storage/cdn/cdn-cache-manager.ts:23-76` |
| scanning | **none** ("scanner" finds orphaned keys, not malware) | `sb-st:src/storage/scanner/scanner.ts:19-22` |
| quotas | per-tenant max file size; no per-user byte quota found | `sb-st:src/storage/limits.ts:57-71` |

As a user writes it (`sb-js:packages/core/storage-js/src/packages/StorageFileApi.ts:221,382,696`):

```ts
await supabase.storage.from("avatars").upload(`${uid}/a.png`, file, { upsert: true });
const { data } = await supabase.storage.from("avatars").createSignedUrl(path, 60, { transform: { width: 200 } });
```

## 10. Realtime

One Phoenix service, multi-tenant, clustered with libcluster and syn
(`sb-rt:lib/realtime/application.ex:113-209`). A tenant's database connection is a process on one
node, placed by region and load (`lib/realtime/nodes.ex:15-180`). A channel offers three features.

**Broadcast.** Client to client over Phoenix PubSub (`realtime_channel.ex:459-493`,
`broadcast_handler.ex:150-171`). Options `self`, `ack`, `replay` (`payloads/broadcast.ex:11-14`).
Private channels check `realtime.messages` RLS on the first send (`broadcast_handler.ex:250-258`).
From the server: REST `POST /api/broadcast` (unauthorised private messages are dropped silently,
`lib/realtime/tenants/batch_broadcast.ex:72-89`) and from SQL via `realtime.send` (§7), read from a
temporary `pgoutput` slot (`lib/realtime/tenants/replication_connection.ex:73,306,414-481`).
Persisted broadcasts can be replayed on join, private channels only, at most 25, from
`realtime.messages` partitions kept 72 h (`lib/realtime/messages.ex:11,98-151`).

**Presence.** Phoenix.Presence CRDT (`lib/realtime_web/channels/presence.ex:8-11`), track and
untrack, tenant and per-client rate limits (`presence_handler.ex:72,255,314-349`).

**Postgres changes.** A temporary `wal2json` slot polled every 100 ms
(`lib/extensions/postgres_cdc_rls/replications.ex:20`, `db_settings.ex:8-12`). Each change is
re-checked against every subscriber's role by `realtime.apply_rls`, then filtered by
`eq|neq|lt|lte|gt|gte|in|like|ilike|is|match|imatch|isdistinct`
(`subscriptions.ex:20`). **At most once**: `pg_logical_slot_get_changes` consumes changes as it
reads, rate-limited changes are dropped, and the slot disappears on disconnect, so there is no
catch-up (`replication_poller.ex:438-447`).

```ts
supabase.channel("room:42", { config: { private: true, presence: { key: uid } } })
  .on("broadcast", { event: "cursor" }, (m) => …)
  .on("postgres_changes", { event: "INSERT", schema: "public", table: "msgs", filter: "room=eq.42" }, (c) => …)
  .subscribe();
```

(`sb-js:packages/core/realtime-js/src/RealtimeChannel.ts:35-72,254-266,422-910`.)

**Client offline behaviour.** Reconnect after 1, 2, 5, 10 s (`RealtimeClient.ts:51-52`); a push
buffer of 100, oldest dropped (`lib/constants.ts:32`, `phoenix/channelAdapter.ts:85-92`). Rejoin
details are in `@supabase/phoenix` (**UNVERIFIED**, not installed).

## 11. Functions and compute

**Runtime.** edge-runtime: Rust, a vendored Deno 2.1.4, `deno_core` and `rusty_v8` forks
(`sb-edge:Cargo.toml:34,224-226`). npm specifiers work (`crates/deno_facade/metadata.rs:8-10`).
User workers can't use Deno file-system APIs, `exit` or signals
(`ext/runtime/js/bootstrap.js:405-420,676-720`).

**Isolation.** One V8 isolate per worker, with a heap limit and a capped ArrayBuffer allocator
(`crates/base/src/runtime/mod.rs:860-914`). User workers run on a separate thread pool so they
can't starve the main worker (`crates/base_rt/src/lib.rs:40-80`).

**Reuse and cold start.** Workers are pooled by service path. Policies `per_worker` (default,
round robin), `per_request`, `oneshot` (`crates/base/src/worker/pool.rs:55-75,185-221`). Per-key
concurrency semaphore; a request waits up to 10 s for a worker (`pool.rs:104,330-389`). Cold start
is a module load from an eszip or the module cache; there is no warm pool beyond reuse.

**Limits and what happens** (`sb-edge:.cargo/config.toml:4-8`):

| Limit | Default | On breach |
|---|---|---|
| memory | 256 MB | V8 limit raised ×5 to avoid process OOM, then shut down `Memory` (`supervisor/mod.rs:182-191`) |
| CPU soft / hard | 1 s / 2 s | soft: retire and `beforeunload` once tasks settle; hard: shut down `CPUTime` (`strategy_per_worker.rs:344-393`) |
| wall clock | 400 s | half: retire; full: shut down `WallClockTime` (`:193-199,426-445`) |

The client sees whatever the main worker returns; the example returns 500 or 504
(`examples/main/index.ts:246-283`).

**After the response.** `EdgeRuntime.waitUntil(promise)` keeps the worker until the promise settles
(`types/global.d.ts:201`); `beforeunload` carries the reason (`cpu`, `memory`, `wall_clock`,
`early_drop`, `termination`; `:1-13`). Nothing is persisted: if the worker dies, the work is gone.

**AI.** `new Supabase.ai.Session("gte-small")` runs embeddings in-process with ONNX Runtime;
other model names go to an Ollama or OpenAI-compatible host (`ext/ai/js/ai.js:96-129`).

## 12. Configuration, secrets and environments

**Service config** is environment variables. GoTrue: `envconfig.Process("gotrue", …)`, defaults,
then `Validate()` (`sb-auth:internal/conf/confload/confload.go:108-123`;
`configuration.go:1158,1370`), hot-reloaded from a watch directory (`cmd/serve_cmd.go:72,137`).
Storage: `src/config.ts`. Realtime: `config/runtime.exs`.

**Project config** is `supabase/config.toml` with sections `api`, `db`, `auth` (and
`[auth.hook.*]`), `realtime`, `storage`, `edge_runtime`, `functions`, `studio`, `experimental`,
`remotes` (`sb-cli:packages/config/src/base.ts:29-80`). Values may be `env(NAME)`, resolved from
the environment, `supabase/.env` and `.env.local` (`packages/config/src/lib/env.ts:5-8`,
`io.ts:599-616`). One validator (`apps/cli/src/command-internal/config-validate.ts:239-273`).

**Secrets.**
- **Vault**: `vault.secrets(id, name, description, secret, key_id, nonce, …)` encrypted with
  deterministic XChaCha20-AEAD; read through the `vault.decrypted_secrets` view
  (`vault:sql/supabase_vault--0.3.0.sql:16-51`). The root key comes from a `getkey` script at
  postmaster start (`vault:src/supabase_vault.c:41-65`). `create_secret`'s `new_key_id` is marked
  "unused" (`supabase_vault--0.3.0.sql:53-60`): there is one root key and no per-secret rotation
  in code. Config: `[db.vault]` in `config.toml`, upserted on `db push`
  (`sb-cli:packages/config/src/db.ts:204-215`; `apps/cli/src/command-internal/vault.ts:29-38`).
- **Edge Function secrets**: `supabase secrets set NAME=VALUE`; names starting `SUPABASE_` are
  reserved (`sb-cli:apps/cli/src/commands/secrets/set/set.handler.ts:247-287`).
- **JWT signing keys** rotate by `kid` (§4).

**Environments and previews.** Local (`supabase start`), linked remote projects (`supabase link`
writes `.temp/project-ref` and service versions, `command-internal/temp-paths.ts:38-50`), and
preview branches (§3).

## 13. Reliability

| Concern | What exists | Cited |
|---|---|---|
| auth rate limits | per IP via tollbooth (5-minute windows mostly), global email and SMS limits, per-address email frequency | `sb-auth:internal/api/apilimiter/apilimiter.go:184-240`; `configuration.go:484-494` |
| realtime limits | per tenant: concurrent users 200, events/s 100, joins/s 100, channels per client 100; `max_bytes_per_second` is **declared but not enforced** | `sb-rt:config/runtime.exs:141-145`; `lib/realtime/tenants.ex:240-262` |
| storage limits | only image rendering (5 req/s per tenant+IP+path) | `sb-st:src/http/routes/render/rate-limiter.ts:19-44` |
| statement timeouts | `anon` 3 s, `authenticated` 8 s, `authenticator` 8 s lock timeout | `sb-pg:…/initial-schema.sql:59-60`; `…/20231130133139_…sql:2` |
| client retries | postgrest-js retries only GET/HEAD/OPTIONS on 520/503, 3 times, exponential to 30 s; auth refresh retries with backoff inside one 30 s tick | `sb-js:…/postgrest-js/src/fetchWithRetry.ts:66-83`; `auth-js/src/GoTrueClient.ts:4782-4804` |
| backpressure | realtime per-process heap cap 50 MB, frame cap 5 MB; edge per-key concurrency semaphore | `sb-rt:lib/realtime_web/socket.ex:36`, `endpoint.ex:21`; `sb-edge:…/pool.rs:161-166` |
| graceful shutdown | GoTrue 1 min drain; Storage phases with 60 s each; Realtime refuses joins then drains; edge 15 s | `sb-auth:cmd/serve_cmd.go:178-181`; `sb-st:src/start/shutdown.ts:25-94`; `sb-rt:…/signal_handler.ex:23-25`; `sb-edge:cli/src/flags.rs:153-164` |
| health | `/health` (GoTrue, Storage), `/healthcheck` and per-tenant health (Realtime), `/_internal/health` (edge example) | `sb-auth:api.go:202`; `sb-st:src/http/routes/health/index.ts:6-9`; `sb-rt:lib/realtime_web/router.ex:60,96-97` |
| circuit breakers | none found | — |
| caching | JWKS `max-age=600`; JWT verification caches; policy cache per realtime channel | `sb-auth:internal/api/jwks.go`; `pgrst:src/library/PostgREST/Auth/JwtCache.hs` |

## 14. Errors

Each service has its own shape. There is no shared error type.

| Service | Shape | Mapping |
|---|---|---|
| PostgREST | `{code, message, details, hint}` | SQLSTATE → HTTP: `23505`/`23503` → 409, `42501` → 403 or 401, `P0001` → 400, `PTxyz` → status `xyz` (`pgrst:src/library/PostgREST/Error.hs:529-586`); own codes `PGRST1xx`–`PGRST3xx` (`:135-168`) |
| GoTrue | `{code, error_code, msg, error_id}`, or `{code, message}` from API version 2024-01-01; header `x-sb-error-code` | 113 `ErrorCode` constants (`sb-auth:internal/api/apierrors/errorcode.go`; `apierrors.go:48-55`; `errors.go:76-180`) |
| Storage | `{statusCode: "404", code, error, message}` sent with HTTP **400** unless the route opts in | `sb-st:src/internal/errors/storage-error.ts:23,90-96`; `src/http/error-handler.ts:39-53` |
| Realtime | `{reason}` strings such as `ChannelRateLimitReached: Too many channels` | `sb-rt:lib/realtime_web/channels/realtime_channel.ex:57-282` |
| Edge | whatever the function returns | — |

**What the client receives.** supabase-js returns `{ data, error }` and does not throw unless
`.throwOnError()` (`sb-js:packages/core/postgrest-js/src/PostgrestBuilder.ts:471-483`). A network
failure resolves with `status: 0` (`:345-357`). auth-js has typed classes and
`isAuthRetryableFetchError` (`auth-js/src/lib/errors.ts:14-387`; retryable = status 0, 500–504,
520–530, `lib/fetch.ts:75-97`). functions-js: `FunctionsFetchError`, `FunctionsRelayError`,
`FunctionsHttpError` (`functions-js/src/types.ts:30-93`).

An app raises a typed error from SQL with `raise sqlstate 'PT402' using message = '…'` and
PostgREST turns it into HTTP 402 (`Error.hs:586`).

## 15. Observability

- **Logs.** GoTrue logrus JSON (`sb-auth:main.go:20`); Storage pino with token redaction
  (`sb-st:src/internal/monitoring/logger.ts:81-93,285`); Realtime Logger with `error_code`
  metadata, shipped to Logflare (`sb-rt:lib/realtime_web/channels/realtime_channel/logging.ex:71`;
  `config/runtime.exs:340-348`). Self-host collects with Vector into Logflare
  (`sb-sup:docker/volumes/logs/vector.yml`).
- **Tracing.** OpenTelemetry OTLP in GoTrue, Storage, Realtime and the edge runtime
  (`sb-auth:internal/observability/tracing.go:48-66`; `sb-st:src/internal/monitoring/otel-tracing.ts:20-64`;
  `sb-rt:lib/realtime/application.ex:250-254`; `sb-edge:types/global.d.ts:77-106` `otelConfig`).
- **Metrics.** Prometheus or OTLP (`sb-auth:internal/observability/metrics.go:17-80`;
  `sb-st:src/http/plugins/metrics.ts:31-41`; `sb-rt:lib/realtime/monitoring/prom_ex.ex:111-123`).
- **Request ids.** GoTrue (`internal/observability/request-logger.go:16-29`), Storage
  (`src/internal/monitoring/request-context.ts:12-15`), Realtime from OTel baggage
  (`lib/realtime_web/plugs/baggage_request_id.ex:23-35`), edge `sb-request-id`
  (`examples/main/index.ts:64,232`).
- **Audit log.** Auth only: `auth.audit_log_entries` with about 30 actions (login, logout,
  token_refreshed, user_deleted, factor_*, identity_linked, …)
  (`sb-auth:internal/models/audit_log_entry.go:24-150`). No audit of data writes; pgaudit is
  preloaded (`postgresql.conf.j2:693`) but its config is **UNVERIFIED**.
- **Job history.** `cron.job_run_details`, `net._http_response` (6 h), `supabase_functions.hooks`.
- **Database inspection.** `supabase inspect db` has 26 reports (bloat, locks, outliers, …)
  (`sb-cli:apps/cli/src/commands/inspect/db/db.command.ts:31`).

## 16. API surface

| Surface | Path | Contract |
|---|---|---|
| REST (tables, views, functions) | `/rest/v1/` | PostgREST; OpenAPI generated from the schema (`pgrst:src/library/PostgREST/Response/OpenAPI.hs`) |
| GraphQL | `/graphql/v1` | pg_graphql, off by default |
| RPC | `/rest/v1/rpc/<fn>` | a Postgres function |
| Auth | `/auth/v1/` | GoTrue REST, plus OIDC discovery and JWKS |
| Realtime | `/realtime/v1/` | Phoenix websocket + REST broadcast |
| Storage | `/storage/v1/` | REST, TUS and S3 |
| Functions | `/functions/v1/<name>` | any HTTP |

**Client SDKs** are hand-written (`supabase-js`, plus Dart, Swift, Kotlin, Python outside these
clones). Types come from `supabase gen types` (§3). **Versioning**: GoTrue reads
`X-Supabase-Api-Version` for its error shape (`sb-auth:internal/api/apiversions.go:7-13`);
PostgREST versions by schema (`Accept-Profile`, **UNVERIFIED** in code, not traced). **CORS**:
GoTrue wraps all routes (`api.go:474-481`); PostgREST has `Cors.hs`. **CSRF**: not applicable to
bearer tokens; no CSRF code found.

## 17. Operations

- **Studio** manages tables, RLS, SQL, queues, cron, webhooks, Vault, auth config and hooks. Its
  data layer issues SQL directly (e.g. `pgmq.create`, `cron.schedule`, `vault.decrypted_secrets`,
  `sb-sup:apps/studio/data/…`) and calls the platform API for auth config
  (`data/auth/auth-hooks-update-mutation.ts:15-19`).
- **CLI** (`sb-cli:apps/cli/src/commands/`): `start`, `stop`, `db diff|push|pull|reset|dump|lint`,
  `migration *`, `gen types`, `functions new|serve|deploy`, `secrets`, `branches`, `link`,
  `projects`, `backups`, `inspect`, `test db`.
- **Local dev**: the whole stack in Docker on ports 54321–54329
  (`apps/cli/src/shared/init/project-init.templates.ts:10-391`).
- **Deployment**: `db push` for schema, `functions deploy` for code; the services themselves are
  the hosted platform's job.
- **Backups and PITR**: `supabase backups list` and `backups restore -t <unix>` call the Management
  API (`commands/backups/restore/restore.handler.ts:38-39`). The mechanism (WAL archiving) is on the
  platform: **UNVERIFIED**.
- **Import and export**: `db dump` with `--data-only`, `--role-only`, `--schema`
  (`commands/db/dump/dump.command.ts:30-92`), excluding service migration tables
  (`command-internal/pg-dump.scripts.ts:8`).
- **Self-hosting**: `sb-sup:docker/docker-compose.yml` with optional overlays for logs, S3, pooler
  and alternative gateways (`docker/docker-compose.*.yml`).

## 18. Testing

- **App tests**: `supabase test db` runs pgTAP through `pg_prove` on `supabase/tests`
  (`sb-cli:apps/cli/src/command-internal/test-db.handler.ts:36-40,329`). `db lint` runs
  `plpgsql_check` (`commands/db/lint/lint.lint-sql.ts:18-21`).
- **Real infrastructure** is the norm. GoTrue tests need a live Postgres (`sb-auth:hack/test.env:6-9`).
  Storage starts Postgres, pgbouncer, an S3 server and imgproxy in Docker
  (`sb-st:.docker/docker-compose-infra.yml`). Realtime has a tenant-DB pool, peer-node clustering
  and a websocket client (`sb-rt:test/support/`).
- **Fakes**: Storage mocks its queue and S3 backend (`sb-st:src/test/common.ts:49-85`). No fakes
  for app developers (no mock Supabase client in supabase-js).
- **Time control**: Realtime mocks JWT time (`test/support/joken_current_time_mock.ex`) and ticks
  rate counters (`rate_counter_helper.ex:35-41`). Nothing for app developers.
- **Seeded tests**: `seed.sql` (§3).

## 19. Everything else

- **Vectors and AI**: pgvector 0.8.2 (`sb-pg:nix/ext/versions.json:633`); in-runtime embeddings
  (§11).
- **Foreign data**: `wrappers` 0.6.3 (Stripe, S3, Firebase and others as foreign tables)
  (`versions.json:790`).
- **JSON Schema checks in SQL**: `pg_jsonschema` (`:75`).
- **Search**: Postgres full-text through postgrest-js `textSearch`
  (`PostgrestFilterBuilder.ts:1704`); no separate search service.
- **i18n, feature flags, payments, product analytics**: none in code.
- **Erasure (GDPR)**: admin delete, or soft delete that obfuscates email and phone and clears
  identity data (`sb-auth:internal/models/user.go:1054-1126`). App rows are the app's job
  (foreign keys to `auth.users`).
- **Offline**: none. No write queue in any supabase-js package; a failed write resolves with
  `status: 0` (`sb-js:…/postgrest-js/src/PostgrestBuilder.ts:345-357`). The only buffer is the
  realtime push buffer of 100, lost on reload.

## 20. Public API catalog

| Package | Export | Signature (as declared) | Purpose |
|---|---|---|---|
| `@supabase/supabase-js` | `createClient` | `createClient(supabaseUrl: string, supabaseKey: string, options?: SupabaseClientOptions<SchemaName>)` (`sb-js:packages/core/supabase-js/src/index.ts:48-71`) | the client |
| `@supabase/supabase-js` | `SupabaseClient#from` / `#rpc` / `#channel` / `#schema` | `SupabaseClient.ts:433,511,556,457` | table builder, function call, realtime channel, schema switch |
| `@supabase/postgrest-js` | `PostgrestQueryBuilder` | `select(columns?, { head?, count? })`, `insert(values, { count?, defaultToNull? })`, `upsert(values, { onConflict?, ignoreDuplicates?, … })`, `update`, `delete` (`PostgrestQueryBuilder.ts:905-1736`) | CRUD |
| `@supabase/postgrest-js` | `PostgrestError` | `class PostgrestError extends Error { details; hint; code }` (`PostgrestError.ts:25-49`) | error |
| `@supabase/auth-js` | `GoTrueClient` | `signUp`, `signInWithPassword`, `signInWithOtp`, `signInWithOAuth`, `signInWithIdToken`, `signInWithSSO`, `signInAnonymously`, `signInWithWeb3`, `getClaims`, `onAuthStateChange`, `signOut({ scope })`, `mfa.*`, `admin.*` (`GoTrueClient.ts:825-6690`; `GoTrueAdminApi.ts:140-834`) | auth |
| `@supabase/realtime-js` | `RealtimeChannel` | `on(type, filter, cb)`, `subscribe(cb?, timeout?)`, `send(args, opts)`, `httpSend(event, payload, { timeout })`, `track`, `untrack` (`RealtimeChannel.ts:422-1151`) | realtime |
| `@supabase/storage-js` | `StorageFileApi` | `upload`, `uploadToSignedUrl`, `createSignedUploadUrl`, `createSignedUrl(path, expiresIn, { download, transform })`, `getPublicUrl`, `download`, `remove`, `list` (`StorageFileApi.ts:221-1500`) | files |
| `@supabase/functions-js` | `FunctionsClient#invoke` | `invoke<T>(functionName, { headers, method, region, body, signal, timeout })` (`FunctionsClient.ts:204-207`; `types.ts:113-145`) | call a function |
| edge-runtime | `EdgeRuntime.waitUntil` | `waitUntil<T>(promise: Promise<T>): Promise<T>` (`sb-edge:types/global.d.ts:201`) | work after the response |
| edge-runtime | `EdgeRuntime.userWorkers.create` | options at `types/global.d.ts:77-106` | main worker only |
| SQL `pgmq` | `send` / `read` / `archive` / `delete` | `pgmq.send(queue_name text, msg jsonb, …)`, `pgmq.read(queue_name text, vt integer, qty integer, conditional jsonb default '{}')` (`pgmq.sql:340,690`) | queues |
| SQL `cron` | `schedule` | `cron.schedule(job_name text, schedule text, command text)` (`pgcron:pg_cron--1.3--1.4.sql:5`) | schedules |
| SQL `net` | `http_post` | `net.http_post(url text, body jsonb, params jsonb, headers jsonb, timeout_milliseconds integer)` (`sb-sup:docker/volumes/db/webhooks.sql:157`) | async HTTP |
| SQL `vault` | `create_secret` / `decrypted_secrets` | `vault.create_secret(new_secret text, new_name text = NULL, new_description text = '', new_key_id uuid = NULL)` (`vault:sql/supabase_vault--0.3.0.sql:53-60`) | secrets |
| SQL `realtime` | `send` / `broadcast_changes` | `realtime.send(payload jsonb, event text, topic text, private boolean DEFAULT true)` (`sb-rt:…/20260605120000_rename_broadcast_send_warning.ex:7`) | broadcast from SQL |
| SQL `supabase_functions` | `http_request()` | trigger args `(url, method, headers, params, timeout_ms)` (`sb-cli:…/db-webhook.sql.ts:33`) | database webhook |
| SQL `auth` | `uid()`, `role()`, `email()`, `jwt()` | `sb-pg:…/00000000000001-auth-schema.sql:94-105` | claims in RLS |

---

## 21. Gaps for syncmesh

**The one difference that shapes every row.** In Supabase a write is final when its transaction
commits, so "after commit" is the right moment for a side effect, and that is when pg_net, pgmq
and `after-user-created` fire (§6, §7, §4). In syncmesh a write lands on a device first, may sit
above the base for days, and is final only when a signed checkpoint covers the authority's
verdict (EC §1, §13). It can be `accepted`, `corrected` (the authority's effects win) or `refused`
(EC §4, §9.5). So **the syncmesh equivalent of "after commit" is "after the verdict is written"**,
and nothing with a side effect may be triggered by the device's own projection, by a peer's
projection, or by the authority merely receiving an event.

### 21.1 Capabilities EC doesn't specify, or specifies thinly

| # | Capability | Supabase (§) | Nearest EC | Verdict |
|---|---|---|---|---|
| 1 | **Side effects after a write: transactional outbox** | pgmq `send` inside the writer's transaction is an outbox; pg_net requests become visible after commit but are unlogged and never retried; Storage's pg-boss has retries and dead letters but enqueues before commit (§6, §7) | §28 #8 names `after(() => …)` and an outbox and stops there; §9.5, §13.8 | **adapt for the mesh** (below, 21.2) |
| 2 | **Database change webhooks** | trigger + `net.http_post` with `{type, table, schema, record, old_record}`; unsigned, 1 s timeout, no retries, 6 h response log (§7) | §13.9 CDC (inbound only); §20 | **adapt**: fire on the verdict, never on a projection (21.2); sign them, unlike Supabase |
| 3 | **Queues with retry, backoff and dead letters** | pgmq: visibility timeout and `read_ct`, no DLQ; pg-boss in Storage: `retryLimit: 20`, backoff, DLQ (§6) | none; §20 has only `setInterval` | **steal** the pgmq table shape (visibility timeout, `read_ct`, archive) plus pg-boss's retry limit and dead-letter table, as the store behind `after()` |
| 4 | **Scheduled jobs** | pg_cron: `cron.schedule(name, spec, sql)`, run history in `cron.job_run_details`, one queued run when an interval job overruns, no retries; Studio schedules SQL, HTTP or a function (§6) | §20 (`setInterval` calling a `.server` procedure); §30.3 #10 (one instance via the advisory-lock lease) | **steal**: a `schedules` option on `createServer` that names `.server`-only procedures with a `Temporal.Duration` or cron spec, runs each under the §13.7 lease, and records each run (status, error, start, end) like `job_run_details`. A scheduled `.server` call is the authority's own write, so it needs no mesh change |
| 5 | **Auth hooks** | seven hooks over HTTP (Standard Webhooks signed, 5 s, 3 tries) or Postgres functions (2 s); `customize-access-token` edits claims; `before-user-created` can refuse (§4) | §7.2 grant exchange, where `memberships` is the only app code | **steal two**: (a) `memberships` already is the "custom access token" hook for grants; add a `beforeGrant` refusal (ban, plan limit) with a typed error; (b) `after-user-created`-style notifications go through `after()` (row 1), not synchronously after commit as GoTrue does (§4: a failed hook leaves a created user and an error) |
| 6 | **MFA assurance in what peers check** | `aal` and `amr` in the JWT; enrolling or removing a factor needs AAL2 (§4) | §7.2–7.3 grants carry role and claims | **adapt**: copy `aal` into the grant's claims at exchange time so a rule (`claims.aal.equals("aal2")`) or a `.server` guard can require step-up. Offline peers can check it because it is signed in the grant; it is stale for at most `validFor` |
| 7 | **Session revocation reaching every door** | GoTrue checks the session; PostgREST, Storage and Realtime check only `exp`, so logout lags until the access token expires (§4) | §7.2 "membership changes are pushed", §13.6 lease, §28 #1 | **EC already does better on the mesh** (revocation rows plus lease, stated honestly). Gap: EC doesn't say what "sign out everywhere" or a password reset does to grants. Add: on session revocation, `createGrantExchange` writes `_revocations` for every grant minted from that session |
| 8 | **Anonymous users and account linking** | `signInAnonymously`; `is_anonymous` in the JWT; `linkIdentity` later (§4) | §7.1 device key, §7.2 | **adapt**: a device key with no account is already an anonymous identity. Missing: a grant for an anonymous principal (a personal partition) and a linking step that re-issues grants to the account and re-attributes `_links` without re-signing old events |
| 9 | **SSO/SAML, passkeys, OAuth breadth, OTP** | all in GoTrue (§4) | §7.2 delegates to Better Auth | **skip**: identity stays with the provider (Jazz 2 split). Only the exchange's `jwtSession({ getToken })` adapter needs to accept a Supabase JWT, verified against JWKS |
| 10 | **Service principals and admin calls** | `service_role` key bypasses RLS; admin API gated by role claim (§4, §5) | §3 roles; §13.9 corrections; §20 `caller` | **steal, narrowly**: a named service principal for `caller` (a CLI, a cron, another service) whose calls are authority writes with an audit trail, instead of one bypass key. Never a bypass of `.server` guards |
| 11 | **Audit log for identity and admin actions** | `auth.audit_log_entries` (§15) | §22; the checkpoint chain and evidence frames (§13) | **EC does better for data writes** (signed, hash-chained, verifiable by peers). Gap: grant mints, revocations, policy changes and `$correct` calls should be authority events too, so they land in the same chain |
| 12 | **Files: signed URLs, transforms, per-scope limits, resumable uploads** | TUS, S3 protocol, signed download and upload URLs, imgproxy transforms, bucket `file_size_limit` and `allowed_mime_types`, RLS on objects (§9) | §19 blobs (`put/fetch/stream/retain/release`, keyed `(partition, hash)`, chunked, resumable) | **adapt**: (a) a **signed blob URL** for thin clients and `<img>` tags: the authority signs `{partition, hash, exp}`; (b) per-partition limits (bytes, mime) checked on the ladder, not only at upload; (c) a blob uploaded offline is referenced by an event that may be refused, so a blob stays "pending" until a covering checkpoint references it, and pending blobs count against the author's quota and are swept after `retain`; (d) transforms are a `.server` query, cached by `(hash, params)`. **Skip** S3 compatibility |
| 13 | **Server-originated broadcast and live updates for thin clients** | `realtime.send` from SQL, REST broadcast, Postgres changes filtered by RLS (§10) | §19 presence; §28 #11 "live updates for server-only queries" | **steal**: a `.server` step may publish to a presence-like topic (ephemeral, not an event). For thin clients, live `.server` queries re-run on checkpoint (the checkpoint is the invalidation), which EC can do and Supabase can't (its change feed is at-most-once and lost on disconnect) |
| 14 | **Compute limits for server code** | per-worker memory 256 MB, CPU 1 s/2 s, wall clock 400 s, typed shutdown reasons (§11) | §28 #3 (determinism), §4 replay, §20 | **steal**: a CPU and wall-clock budget per `.server` step and per replay, with its own `RefusalReason` (e.g. `Budget`) or a retryable error, so one slow handler can't stall a partition's serialized writer (§30.3 #4) |
| 15 | **Migrations as files with history, diff, seeds, branches** | timestamped SQL, `schema_migrations`, no down, `db diff` against a shadow DB, seeds hashed, preview branches via `[remotes]` (§3) | §6 "Evolution" (additive only, `ALTER` at boot), §28 #12, §30.3 #10 | **adapt**: (a) keep the TS schema as the source, but record each boot `ALTER` in a history table with the manifest hash; (b) a breaking change is a new partition kind plus a `.server` migration procedure (EC §6), so the migration is **events**, not DDL, and devices replay it; (c) seeds are authority events, so a fresh device gets them by sync; (d) a preview branch is a separate authority key and epoch, so its checkpoints can never be confused with production's |
| 16 | **Config validation and secrets** | `config.toml` with `env()`, one validator; Vault in-database secrets with one root key and no rotation; reserved `SUPABASE_` names (§12) | §7.2 `scripts/keys.ts` ("store the private halves in your secret manager"), §28 #9 key rotation | **steal** the shape (one validated config object for `createServer`, keys loaded by a named source) and **skip** Vault: syncmesh's issuer and authority keys must not live in the database they sign for. Rotation stays §28 #9 |
| 17 | **Rate limits per user and per action** | GoTrue per IP per endpoint; Realtime per tenant; Storage only on rendering (§13) | §12 rung 0 (per peer and per IP); §28 #11 per-user limits | **steal**: limits keyed by `(principal, procedure)` at the HTTP door and for `.server`-only calls. On the mesh a limit is advice at peers and a `RateLimited` refusal only at the authority (offline writes can't be throttled at write time) |
| 18 | **App messaging: email, SMS, push, in-app** | auth email and SMS only; app email is DIY from an Edge Function (§8) | none | **adapt**: no messaging package; document that every message is an `after()` effect (row 1), so it is sent once, only for accepted writes, and carries the event id as an idempotency key to the provider |
| 19 | **Erasure** | soft delete obfuscates email and phone, clears identity data (§19) | §28 #10, §30.3 #7 commitments | **EC's plan is the right one** (redactable bodies under commitments). Gap: an erasure procedure must also erase pending `after()` payloads and blob references for that account |
| 20 | **Errors to HTTP** | per-service shapes; SQLSTATE → HTTP; `raise sqlstate 'PT402'` (§14) | §21 | **EC does better** (typed `TaggedError`, terminal vs retryable by type). Gap: EC doesn't state the HTTP mapping for the thin-client door; take PostgREST's table as the default (`Refused` → 403/409/422 by reason, `RateLimited` → 429, `AuthorityUnreachable` → 503) |
| 21 | **Observability** | OTel traces and metrics in every service, request ids, `cron.job_run_details`, `inspect db` (§15) | §22; §30.3 #10 OTel metrics | **steal**: a request id that travels A → B → authority with the event (EC §9.7 already has `x-request-id` for the idempotency key) and OTel spans for ladder, `.server`, replay, checkpoint and outbox dispatch |
| 22 | **Testing** | pgTAP, real infrastructure, no fakes for app developers (§18) | §22 `@syncmesh/testing` | **EC does better** (mock authority, convergence harness, rejection suite). Add one thing: an outbox inspector in `testMesh` that asserts which `after()` effects fired after `refuseNext` and `down()`/`up()` |
| 23 | **Local dev, CLI, dashboard, backups** | `supabase start` runs everything in Docker; Studio; PITR via the platform (§17) | §13.7 restore from backup (collect checkpoints back from the mesh) | **EC's restore logic is better** than PITR for this model (a restored authority must not forget verdicts peers hold). Gap: no CLI. A `syncmesh dev` that starts an authority on SQLite or Postgres with fixed dev keys (never the demo's bundled seeds, EC §7.2) is the minimum |
| 24 | **Tenancy, orgs, invitations** | none; the app builds it with RLS (§5) | §7.2 Better Auth orgs → per-workspace grants | **EC does better**: partitions and grants are the tenancy model, and membership comes from Better Auth |
| 25 | **Authorization in the database (RLS)** | the whole model (§5) | §8.6 read policy, RLS optional and failing closed | **EC does better** for this case (§8.6 lists why). Note Supabase's own leaks: Realtime caches policies until token refresh, and REST broadcast drops unauthorised messages silently (§5, §10) |

### 21.2 After-accept side effects: how each Supabase pattern has to change

EC §28 #8 says side effects need `after(() => …)` through a transactional outbox. Supabase shows
the parts and also the ways they go wrong. The shape, kept inside the agreed `procedure()` chain:

```ts
export const create = createInvoice
  .server(async ({ input, db, errors, after }) => {               // the authority, before the replay
    if (input.amountCents > await creditLimit(db, input.customerId)) throw errors.CREDIT_LIMIT();
    after("invoice.created", { customerId: input.customerId });     // queued, not sent
  })
  .handler(async ({ input, db, id, now, principal }) => { /* as EC §9.3 */ });
```

**Rules.**
1. `after()` exists only in the `.server` context (EC §9.5 contexts). `.handler` runs on devices,
   so it can never fire an effect.
2. `after()` inserts into an outbox table **in the same authority transaction that writes the
   verdict** (EC §13.9's single transaction). If the guard or the replay refuses, the row rolls
   back with it. This is pgmq's property (§6), not pg_net's.
3. The outbox row is keyed `(author, partition, seq, name)`, so a resent event (EC rung 3 dedup)
   or a retried ingest doesn't enqueue twice. The key is also sent to the provider as the
   idempotency key.
4. The dispatcher reads rows whose verdict is `accepted` or `corrected`. On `corrected`, the
   payload is computed from the authority's effects, not the device's. Whether it waits for the
   covering checkpoint or only for the committed verdict is a choice: the checkpoint is fsynced
   before emission (EC §13.7), and a verdict is never reversed, so the committed verdict is enough
   on a single authority. With a checkpointer stand-in (§13.7) it must wait for the checkpoint.
5. Delivery is at least once, with a visibility timeout and `read_ct` (pgmq), a retry limit and a
   dead-letter table (pg-boss). Not pg_net's at-most-once, and not an unlogged table.
6. Webhooks are signed with Standard Webhooks, like GoTrue's hooks (§4), not unsigned like
   Database Webhooks (§7) or bearer-only like Storage (§7).

**Each Supabase pattern, translated.**

| Supabase pattern | Fires when | In syncmesh it must fire when | Change |
|---|---|---|---|
| Database Webhook (trigger + pg_net) | the row commits | the authority commits an `accepted`/`corrected` verdict | never a trigger on projection tables: devices and relays project too, and the authority projects events above the base before judging them. Drive it from the verdict row instead, through the outbox |
| `pgmq.send` in a trigger or function | the transaction commits | the verdict commits | same table shape; enqueue from `after()`; key by event id; add a DLQ |
| `pg_cron` job | on schedule | on schedule | unchanged in meaning (the authority is the author); run under the advisory-lock lease; record runs |
| `net.http_post` from SQL | after commit, at most once | after the verdict, at least once | outbox + retries + signing; idempotency key = event id |
| `EdgeRuntime.waitUntil` | after the response, best effort | — | **don't copy**: work tied to a process dies with it. A thin client's `.server` call that wants "after the response" uses `after()` |
| GoTrue `after-user-created` | after commit, synchronously; failure returns an error for a user that exists | after the grant exchange commits | through the outbox, so a hook failure never fails the exchange |
| GoTrue `send-email` hook | inside the request | — | auth email stays with the identity provider; app email is an `after()` effect |
| Storage webhook on upload | **before** the upload commits | when a checkpoint first references the blob | a blob is not "created" until an accepted event references it (21.1 row 12) |
| Realtime `broadcast_changes` from a trigger | the row commits | n/a for data (peers already sync events); for thin clients, on checkpoint | live `.server` queries re-run on checkpoint (row 13) |

**What about the device?** A device may want instant feedback ("email will be sent"). That is a
`.client` step (EC §9.2) or UI driven by `useOperation`; it promises nothing. If the write is later
refused, `onOverruled` (EC §11) tells the user, and because the outbox row was never written, no
email went out. That is the property Supabase can't offer, because its writes are never pending.

### 21.3 What EC already does better

- **Writes offline.** supabase-js has no write queue; a failed write resolves with `status: 0`
  (§19). EC accepts every write locally (invariant 1).
- **Every write gets one final, signed outcome.** Supabase's change feed is at-most-once and lost on
  disconnect (§10); pg_net drops on crash (§6). EC delivers verdicts inside a hash-chained
  checkpoint (§13).
- **Revocation is explicit and bounded.** Supabase's revocation reaches PostgREST, Storage and
  Realtime only at token expiry, and nobody states it (§4). EC states its bound (`lease`, §13.6).
- **One error model.** Four shapes across Supabase services (§14) vs `TaggedError` everywhere.
- **Types flow from the schema in code**, not from the database back to code (§3).
- **Tenancy is built in** (partitions and grants), where Supabase leaves it to app RLS (§5).
- **Restore from backup** keeps the verdicts peers hold (EC §13.7); PITR can silently forget them.

### 21.4 Not verified

- Supabase's hosted branching, PITR and backup mechanics (Management API only in the CLI).
- The SQL that exposes pgmq through `pgmq_public` and the SQL behind Vault creation in Studio
  (both in `packages/pg-meta`, not checked out).
- realtime-js rejoin and push-buffer flush rules (`@supabase/phoenix`, not installed).
- What Storage's pg-boss fork `feat/exactly_once` changes.
- pgaudit configuration in the image.
- PostgREST schema versioning via `Accept-Profile` (not traced to a line).
- Supabase ships pgmq 1.5.1; the upstream code read here is 1.13.1. The `vt` and `read_ct`
  behaviour is confirmed for 1.5.1 only through `sb-pg:nix/tests/expected/pgmq.out:45-58`.
