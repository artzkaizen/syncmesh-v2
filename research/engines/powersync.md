# PowerSync — engine dossier

| | |
|---|---|
| Engine | PowerSync (PowerSync Service + PowerSync client SDKs + `powersync-sqlite-core` extension) |
| Service repo | https://github.com/powersync-ja/powersync-service |
| Service commit | `e703ca5d9989ce1b196c016652ebb94d0de4dd58` |
| Service clone root, cited as **`[svc]`** | `/tmp/powersync-service-20261005` |
| Service package versions | `@powersync/service-core` 1.27.0, `@powersync/service-sync-rules` 0.43.0, `@powersync/service-types` 0.19.0, `@powersync/service-rsocket-router` 0.2.28, `@powersync/service-module-postgres` 0.23.2, `@powersync/service-module-mongodb-storage` 0.23.0, `@powersync/service-module-postgres-storage` 0.19.2, `@powersync/service-core-tests` 0.18.3 |
| JS SDK repo | https://github.com/powersync-ja/powersync-js |
| JS SDK commit | `1a209a0aab7f8fd6cca8d289fe8db6af767b302b` |
| JS SDK clone root, cited as **`[js]`** | `/tmp/powersync-js-20261005` |
| JS SDK package versions | `@powersync/common` 2.3.1, `@powersync/web` 2.4.2, `@powersync/shared-internals` 1.3.1, `@powersync/react` 2.0.2, `@powersync/node` 1.1.1, `@powersync/attachments` 3.0.0; web pins `@journeyapps/wa-sqlite` 2.0.6 (`[js] pnpm-workspace.yaml:23-25`) |
| Core extension repo | https://github.com/powersync-ja/powersync-sqlite-core |
| Core extension commit | `d63f9273cff97c6013de2eb80acf89db7939d405` (shallow clone of `HEAD`, workspace version 0.5.3, `[core] Cargo.toml:31`) |
| Core clone root, cited as **`[core]`** | `/tmp/powersync-sqlite-core-20261005` |

Citations are `[root] path:line`. The JS SDK requires core `>=0.5.2 <0.6.0` (`[js] packages/shared-internals/src/client/BasePowerSyncDatabase.ts:388-391`); the core clone is `HEAD` (0.5.3), not necessarily the exact build bundled into wa-sqlite 2.0.6, so a core detail that differs between 0.5.2 and 0.5.3 is **UNVERIFIED** for the shipped web build. The JS SDK calls core commands (`target_checkpoint_request_id`, `next_checkpoint_request_id`, ...) that exist in this core (`[core] crates/core/src/sync/interface.rs:285-335`), so the two are consistent.

**The most important structural fact:** the JS SDK no longer contains a sync algorithm. Since `common` 2.x, `@powersync/common` is types and interfaces only; the database class lives in `@powersync/shared-internals`, and every sync decision (parsing lines, validating checksums, applying checkpoints, gating on uploads, rollback) is made inside the Rust core extension, reached through one SQL function: `SELECT powersync_control(op, payload)` (`[js] packages/shared-internals/src/client/sync/bucket/BucketStorageAdapter.ts:62-70`). JS only does networking, locks and the upload loop.

---

## 1. Topology and roles

**Star, with a sidecar.** Three kinds of processes:

1. **The app's own backend and database** (Postgres, MongoDB, MySQL, MSSQL, Convex modules exist: `[svc] modules/`). This is the **write authority**. PowerSync never accepts writes.
2. **The PowerSync Service** — a read-only replication and fan-out server. It tails the source database (Postgres logical replication over `pgoutput` with publication `powersync`, `[svc] modules/module-postgres/src/replication/WalStream.ts:92`, `:569`, `:1075-1094`), evaluates every replicated row against sync rules / sync streams into buckets, stores a per-bucket op log in its own storage (MongoDB or Postgres, `[svc] modules/module-mongodb-storage`, `[svc] modules/module-postgres-storage`), and streams buckets to clients on `POST /sync/stream` (`[svc] packages/service-core/src/routes/endpoints/sync-stream.ts:15-27`) or the same route over RSocket/WebSocket (`[svc] packages/service-core/src/routes/endpoints/socket-route.ts:11-13`).
3. **Clients** — a SQLite database with the core extension loaded, plus an SDK. Each client has a `client_id` generated once (`INSERT INTO ps_kv(key, value) values('client_id', uuid())`, `[core] crates/core/src/migrations.rs:132`; read by `[core] crates/core/src/kv.rs:23-32`).

Data flow is a loop, not a line:

```
client SQLite --(ps_crud queue; connector.uploadData)--> app backend --(SQL)--> source DB
source DB --(WAL / change stream)--> PowerSync Service --(buckets over /sync/stream)--> client SQLite
client --(GET /write-checkpoint2.json  or  POST /sync/checkpoint-request)--> PowerSync Service
```

Who is authoritative: the source database, and transitively the app backend that decides what to write into it. The service is authoritative for *what each user sees* (bucket membership and ordering via op ids), not for *what is true*. There is no peer-to-peer path; clients never talk to each other. Multi-tab on the web is the only "multi-replica on one device" case and it is solved by a shared worker owning one sync connection (section 11).

## 2. Data model and schema

**Client schema** is declared in JS and is purely a set of SQLite views:

```ts
const documents = new Table({ title: column.text, created_at: column.text });
const document_updates = new Table(
  { document_id: column.text, created_at: column.text, update_b64: column.text },
  { indexes: { by_document: ['document_id'] } }
);
export const AppSchema = new Schema({ documents, document_updates });
```
(`[js] demos/yjs-react-supabase-text-collab/src/library/powersync/AppSchema.ts:3-20`)

- Column types: only `TEXT`, `INTEGER`, `REAL` (`[js] packages/common/src/db/schema/Column.ts:5-9`, `column = { text, integer, real }` at `:51-55`). Max 1999 columns (`[js] packages/common/src/db/schema/Table.ts:10`, `:165-166`).
- Table options: `localOnly`, `insertOnly`, `trackPrevious`, `trackMetadata`, `ignoreEmptyUpdates`, `viewName`, `indexes` (`[js] packages/common/src/db/schema/Table.ts:17-26`, defaults `:76-81`). `Table.createLocalOnly` / `createInsertOnly` at `:240-246`.
- Raw tables (user-managed real SQLite tables with `put`/`delete` statements the sync client runs): `Schema.withRawTables` (`[js] packages/common/src/db/schema/Schema.ts:62-64`, `RawTable.ts:15-98`).

**Physical storage:** every synced table is `CREATE TABLE ps_data__<name>(id TEXT PRIMARY KEY NOT NULL, data TEXT)` — the row is a JSON blob (`[core] crates/core/src/schema/management.rs:58-61`). The user-facing name is a `CREATE VIEW` whose columns are `json_extract`+cast over `data` (`[core] crates/core/src/views.rs:12-58`), with `INSTEAD OF` triggers for writes (section 6). Indexes are expression indexes on `json_extract(data, ...)` (`[core] crates/core/src/schema/management.rs:91-114`). The schema is pushed into the core with `SELECT powersync_replace_schema(?)` (`[js] packages/shared-internals/src/client/BasePowerSyncDatabase.ts:427-429`).

**IDs:** client-generated text. The insert trigger raises if `id` is null or not text (`[core] crates/core/src/utils/sql_buffer.rs:103-108`); updates cannot change `id` (`:97-101`). The core registers `uuid()` and `gen_random_uuid()` SQL functions (`[core] crates/core/src/uuid.rs:23-45`); the SDK tests write `INSERT INTO lists (id, name) values (uuid(), ?)` (`[js] packages/node/tests/sync.test.ts:906`). Server side, every sync-rules data query must output an `id` column (`[svc] packages/sync-rules/src/legacy/SqlDataQuery.ts:146-166`).

**Relationships:** none declared. Joins are plain SQL over the views. Referential integrity is not enforced across sync (there is a core test "can use foreign key constraints" for raw tables, `[core] dart/test/sync_test.dart:2078`; details **UNVERIFIED**).

**Server-side schema** is not declared to PowerSync; it is whatever the source DB has. Sync rules/streams are SQL `SELECT`s over source tables whose output columns define what clients get. The service can *generate* client schema code from sync rules for several languages (`[svc] packages/sync-rules/src/schema-generators/` — `TsSchemaGenerator.ts`, `DartSchemaGenerator.ts`, `KotlinSchemaGenerator.ts`, `SwiftSchemaGenerator.ts`, ...).

**Schema evolution:**

- Because rows are JSON, client schema N+1 meeting data written on N needs no data migration: a new column reads as `NULL` until a row carrying it is synced, and removed columns stay inside `data` but are not projected by the view.
- Rows for a table the client schema does not know are stored in `ps_untyped(type, id, data)` instead of being dropped (`[core] crates/core/src/sync/sync_local.rs:144-180`). When a later schema adds that table, rows move from `ps_untyped` into the new `ps_data__` table; when a table is removed from the schema, its rows move back into `ps_untyped` (`[core] crates/core/src/schema/management.rs:63-89`). Switching a table between local-only and synced recreates it (`:42-50`).
- `updateSchema` is refused while connected (`[js] packages/shared-internals/src/client/BasePowerSyncDatabase.ts:406-409`).
- Client-internal tables are migrated by the core's own numbered migrations with stored down-migrations so older SDKs can downgrade (`[core] crates/core/src/migrations.rs:45-60`, e.g. migration 14 at `:438-520`).
- Server side, deploying changed sync rules reprocesses data into new bucket names (bucket names depend on "persisted state", `[svc] packages/sync-rules/src/HydratedSyncConfig.ts` header comment); clients drop buckets that no longer appear in a checkpoint (`[core] crates/core/src/sync/streaming_sync.rs:898-922`, `storage_adapter.rs:145-191`). The exact reprocessing lifecycle is **UNVERIFIED** in detail.

## 3. Identity and auth

**Credential:** a JWT. The client sends it as `Authorization: Token <jwt>` on every HTTP call (`[js] packages/shared-internals/src/client/sync/stream/AbstractRemote.ts:152-174`), or inside RSocket setup metadata for the WebSocket transport (`[svc] packages/service-core/src/routes/configure-rsocket.ts:26-56`). The service accepts `Token` or `Bearer` (`[svc] packages/service-core/src/routes/auth.ts:12-19`).

**Who verifies, where, when:** the PowerSync Service, on every request: `authUser` is the `authorize` hook of `/sync/stream`, `/write-checkpoint2.json` and `/sync/checkpoint-request` (`[svc] packages/service-core/src/routes/endpoints/sync-stream.ts:26`, `checkpointing.ts:54`, `:91`, `:115`). The app backend that receives `uploadData` calls must verify its own credentials separately; PowerSync has no say there.

**Verification code** (`[svc] packages/service-core/src/auth/KeyStore.ts:69-126`):

1. `jose.jwtVerify` with `clockTolerance: 60`, `algorithms: SUPPORTED_ALGORITHMS`, `requiredClaims: ['sub', 'iat', 'exp']` (`:70-78`).
2. Key selection (`:146-201`): if the JWT has a `kid`, use the key with that exact `kid` and fail if its algorithm doesn't match; otherwise try every key **without** a `kid` ("wildcard") whose algorithm matches, by signature. On no match it triggers a background key refresh and fails with `PSYNC_S2101`.
3. `aud` must be present and intersect the allowed audiences — the global `client_auth.audience` list, or a per-key override (`requiresAudience`) (`:80-106`).
4. Lifetime `exp - iat` must not exceed `token_max_expiration` (`'1d'` default, `[svc] packages/service-core/src/util/config/compound-config-collector.ts:169`) or the key's `maxLifetimeSeconds` (`KeyStore.ts:108-118`).
5. `parameters` claim, if present, must be an object (`:120-123`).

User identity is `sub`, stringified (`[svc] packages/service-core/src/auth/JwtPayload.ts:6-17`).

**Key sources** (`[svc] packages/service-core/src/util/config/compound-config-collector.ts:76-152`):

- Static `client_auth.jwks.keys` (`:79-81`).
- `client_auth.jwks_uri` (string or list), each wrapped in `CachedKeyCollector(RemoteJWKSCollector(uri))` (`:103-125`). The remote collector rejects symmetric `oct` keys and keys whose `use != 'sig'` or whose `key_ops` lacks `verify` (`[svc] packages/service-core/src/auth/RemoteJWKSCollector.ts:112-131`). SSRF protection via `jwks_reject_ip_ranges` / deprecated `block_local_jwks` (`compound-config-collector.ts:108-121`). Caching: background refresh after 5 min, hard expiry after 60 min, rate-limited retries (`[svc] packages/service-core/src/auth/CachedKeyCollector.ts:13-41`).
- Supabase: `client_auth.supabase: true` plus `supabase_jwt_secret` adds a wildcard HS256 key (`compound-config-collector.ts:83-100`); with `supabase: true` and a Supabase connection string it also adds the project's JWKS URL (`:126-145`). Supabase keys require `aud = 'authenticated'` and allow 1 week + 20 min lifetimes (`[svc] packages/service-core/src/auth/StaticSupabaseKeyCollector.ts:5-8`).

**Token fetch and refresh (client):** `PowerSyncBackendConnector.fetchCredentials()` returns `{ endpoint, token, expiresAt? }` (`[js] packages/common/src/client/connection/PowerSyncBackendConnector.ts:19`, `PowerSyncCredentials.ts:4-8`). The SDK caches credentials until invalidated (`[js] packages/shared-internals/src/client/sync/stream/AbstractRemote.ts:99-119`). Invalidation happens:

- On any HTTP 401 (`AbstractRemote.ts:204-206`, `:333-335`), which also calls an optional duck-typed `connector.invalidateCredentials?.()` (`:143-146`; the method is on `RemoteConnector`, `:18-21`, but not on the public `PowerSyncBackendConnector` interface).
- Driven by the server: the sync stream interleaves `{"token_expires_in": n}` keepalives every ~20 s and 20 s before expiry, and ends the stream at 0 (`[svc] packages/service-core/src/sync/util.ts:20-25`, `:46-86`). The core turns `n <= 30` into `FetchCredentials { did_expire: false }` (prefetch) and `n <= 0` into `FetchCredentials { did_expire: true }` plus closing the iteration (`[core] crates/core/src/sync/streaming_sync.rs:309-324`, `line.rs:346-356`). JS invalidates, refetches in the background, then injects `refreshed_token`, which makes the core close the iteration with `hide_disconnect: true` so the client reconnects immediately with the new token (`[js] packages/shared-internals/src/client/sync/stream/AbstractStreamingSyncImplementation.ts:795-814`, `:879-883`; `[core] crates/core/src/sync/streaming_sync.rs:472-477`).

**Integrations, as code found in the repos:**

Supabase (canonical, used by ~15 demos):

```ts
async fetchCredentials() {
  const { data: { session }, error } = await this.client.auth.getSession();
  if (!session || error) throw new Error(`Could not fetch Supabase credentials: ${error}`);
  return { endpoint: this.config.powersyncUrl, token: session.access_token ?? '' } satisfies PowerSyncCredentials;
}
```
(`[js] demos/react-supabase-todolist/src/library/powersync/SupabaseConnector.ts:88-104`)

Better Auth (via Neon Auth, whose client uses Better Auth's React adapter):

```ts
export const client = createClient<Database>({
  auth: { adapter: BetterAuthReactAdapter(), url: import.meta.env.VITE_NEON_AUTH_URL },
  dataApi: { url: import.meta.env.VITE_NEON_DATA_API_URL },
});
// connector
return { endpoint: import.meta.env.VITE_POWERSYNC_URL, token: this.currentSession.session.token ?? '' };
```
(`[js] demos/react-neon-tanstack-query-notes/src/lib/auth.ts`, `src/lib/powersync.ts:99-119`). Service-side configuration for this demo is "JWKS URI = Neon Auth JWKS URL, audience = project root URL" — this is README prose (`demos/react-neon-tanstack-query-notes/README.md:103-111`), not code; the mechanism it relies on is the `jwks_uri` + `audience` path above.

Self-issued JWT + JWKS endpoint (Next.js demo, `jose`):

```ts
const token = await new SignJWT({})
  .setProtectedHeader({ alg, kid }).setSubject(userId).setIssuedAt()
  .setIssuer(JWT_ISSUER).setAudience(POWERSYNC_URL).setExpirationTime('5m').sign(privateKey);
// GET /api/auth/keys  ->  { keys: [publicJwk] }   (pointed to by client_auth.jwks_uri)
```
(`[js] demos/example-nextjs/src/app/api/auth/token/route.ts:6-20`, `keys/route.ts:4-9`). Note the demo takes `user_id` from a query string with no session check, so it is not an auth example.

**Clerk:** no Clerk code exists in either repo (grep for `clerk` returns only a lockfile hit). A Clerk integration would be a JWKS-URI configuration plus a `fetchCredentials` returning a Clerk session token — **UNVERIFIED**, not traced to code.

**Device identity and keys:** only the random `client_id` (above). It is sent in sync requests and write-checkpoint requests and namespaces write checkpoints per device (`user_id/client_id`, `[svc] packages/service-core/src/util/checkpointing.ts:15-23`). There are no device keys, no signing of mutations, no attestation.

## 4. Permissions

**Read side only.** Declared server-side in YAML, in SQL.

Current format ("sync streams", `config.edition: 3`, compiled by the new compiler `[svc] packages/sync-rules/src/compiler/`):

```yaml
streams:
  lists:
    query: SELECT * FROM lists WHERE owner_id = auth.user_id()
    auto_subscribe: true
  todos:
    query: SELECT * FROM todos WHERE list_id = subscription.parameter('list') AND list_id IN (SELECT id FROM lists WHERE owner_id = auth.user_id())
config:
  edition: 3
```
(`[js] demos/react-supabase-todolist-sync-streams/README.md:15-25`; same shape in `demos/react-multi-client/sync-config.yaml`.) Options per stream: `query` or `queries` (exactly one, `[svc] packages/sync-rules/src/from_yaml.ts:280-291`), `auto_subscribe` (`:258`), `priority` 0..3 (`:259`, `:483-490`), `with:` common table expressions (`:262-270`). Edition 3 rejects `bucket_definitions` (`:205`).

Legacy format (`bucket_definitions` with separate `parameters:` and `data:` queries, `token_parameters.*`, `bucket.*`):

```yaml
bucket_definitions:
  mybucket:
    parameters:
      - SELECT token_parameters.user_id as user_id
      - SELECT users.id as user_id FROM users WHERE users.id = token_parameters.user_id
    data:
      - SELECT id FROM assets WHERE assets.user_id = bucket.user_id
```
(`[svc] packages/sync-rules/test/src/legacy/sync_rules.test.ts:86-92`)

**Context variables** (`[svc] packages/sync-rules/src/request_functions.ts:97-133`, `legacy/streams/functions.ts:12-46`, new compiler `compiler/sqlite.ts:194-201`, `:541-551`):

| Function | Source | Trust |
|---|---|---|
| `auth.user_id()` | JWT `sub` (desugared to `auth.parameters() ->> '$.sub'`) | authenticated |
| `auth.parameters()`, `auth.parameter('k')` | full JWT payload | authenticated |
| `request.user_id()`, `request.jwt()` (legacy) | JWT | authenticated |
| `subscription.parameters()` / `.parameter('k')` | per-stream params sent by the client | **unauthenticated** |
| `connection.parameters()` / `.parameter('k')`, `request.parameters()` | global `params` from `connect()` | **unauthenticated** |

**Evaluation model:** not query rewrite, not crypto. Two halves:

1. At replication time, each changed row is evaluated once against every data query and assigned to zero or more **buckets** whose names embed the parameter values (e.g. `mybucket["user1"]`, see the CLI help `[svc] packages/service-core/src/entry/commands/compact-action.ts:29`). Evaluation entry point: `HydratedSyncConfig.evaluateRow` (`[svc] packages/sync-rules/src/HydratedSyncConfig.ts:202-231`); parameter-table rows go to `evaluateParameterRow` (`:233-238`) and populate parameter lookup indexes.
2. At connection time (and every checkpoint), the service runs the parameter queries / subscription filters for this JWT and request to compute the set of bucket names this connection may read (`BucketParameterState` inside `[svc] packages/service-core/src/sync/BucketChecksumState.ts:113-120`, `:154`). Limit: 1000 buckets per connection by default, error `PSYNC_S2305` (`[svc] packages/service-core/src/util/config/defaults.ts:4`, `BucketChecksumState.ts:161-189`).

**Default:** deny. Only rows that land in a bucket the connection resolves to are sent. Removing a bucket from a connection's set sends it in `removed_buckets`, and the client deletes it and re-resolves its rows (section 9).

**Footgun detection:** the compiler warns when a stream's bucket parameters come only from unauthenticated sources ("Clients can send any value for this unauthenticated parameter, so this is unsuitable for authorization", `[svc] packages/sync-rules/src/compiler/detect_dangerous_parameters.ts:15-37`); the legacy path has `accept_potentially_dangerous_queries` to silence it (`[svc] packages/sync-rules/src/from_yaml.ts:346`, `:403-404`).

**Read/write asymmetry:** total. PowerSync enforces nothing on writes. Every write permission check lives in the app backend's upload endpoint (or, with Supabase, in Postgres RLS — the demo treats SQLSTATE `42501` "insufficient privilege, typically a row-level security violation" as fatal, `[js] demos/react-supabase-todolist/src/library/powersync/SupabaseConnector.ts:26-27`).

**Reusable building blocks:** CTEs (`with:`) per stream or globally (`[svc] packages/sync-rules/src/from_yaml.ts:118-136`, test `[svc] packages/sync-rules/test/src/compiler/cte.test.ts:7-45`), subqueries (`IN (SELECT ...)`), table-valued functions (legacy `TableValuedFunctionSqlParameterQuery.ts`). No named rule functions.

## 5. Reads and lookups

**Query API:** raw SQL against local SQLite. No query builder in core; Drizzle/Kysely/TanStack adapters exist as separate packages (`[js] packages/drizzle-driver`, `kysely-driver`, `tanstack-react-query`).

```ts
await db.getAll<T>(sql, params);  await db.getOptional<T>(sql, params);  await db.get<T>(sql, params);
```
(`[js] packages/shared-internals/src/client/BasePowerSyncDatabase.ts:615-628`). Lookup by id or unique key is just `WHERE id = ?` on the view; secondary indexes are declared in the schema and become expression indexes (section 2). Joins, ordering and pagination are SQL. All reads are local; there is no "query the server" path.

**Live queries:**

- `db.watch(sql, params, { onResult })` or `for await (const r of db.watch(sql, params))` (`BasePowerSyncDatabase.ts:670-692`).
- `db.query({ sql, parameters, mapper }).watch()` / `.differentialWatch()` (`BasePowerSyncDatabase.ts:691-711`, `[js] packages/common/src/client/Query.ts:71-114`).
- `db.onChange({ tables })` for raw table-change events (`BasePowerSyncDatabase.ts:797-858`).
- React: `useQuery(sql, params, options)`, `useSuspenseQuery`, `useStatus`, `useSyncStream` (`[js] packages/react/src/index.ts`).

**How changes reach a subscriber:** table-level invalidation, not row-level. The core installs SQLite update hooks (`SELECT powersync_update_hooks('install')`, `[js] packages/web/src/db/adapters/wa-sqlite/RawSqliteConnection.ts:77`) and the adapter reads the changed-table list after each transaction (`powersync_update_hooks('get')`, `[js] packages/web/src/db/adapters/wa-sqlite/DatabaseServer.ts:139`). The watched query's tables are resolved by running `EXPLAIN` on the SQL and mapping `OpenRead` root pages back to table names, stripping the `ps_data__` prefix (`BasePowerSyncDatabase.ts:778-795`). Any change to an involved table re-runs the whole query, throttled to 30 ms by default (`[js] packages/shared-internals/src/client/watched/WatchedQuery.ts:6`, `BasePowerSyncDatabase.ts:815-858`).

**First delivery:** the query runs once on subscribe (watch) — the `triggerImmediate` option exists for `onChange` (`BasePowerSyncDatabase.ts:841-843`). There is no "wait until synced" by default; you combine with `waitForFirstSync()` or per-stream `subscription.waitForFirstSync()` (section 9).

**Diffing and identity preservation:** `differentialWatch` keys rows by `id` (or JSON) and compares by `JSON.stringify`, emitting `{ added, removed, updated, unchanged, all }` and preserving object references for unchanged rows (`[js] packages/common/src/client/watched/processors/DifferentialQueryProcessor.ts:18-55`; implementation `[js] packages/shared-internals/src/client/watched/DifferentialQueryProcessor.ts:49-55`, `:79-131`). Plain `watch` can take a `comparator` to suppress identical emissions (`[js] packages/common/src/client/watched/processors/comparators.ts:30-63`).

**Partial replication:** yes, by buckets. A client holds exactly the union of buckets the service resolved for it. With sync streams the client chooses which parameterised streams to hold:

```ts
const sub = await db.syncStream('todos', { list: listId }).subscribe({ ttl: 3600, priority: 1 });
await sub.waitForFirstSync();
sub.unsubscribe();
```
(`[js] packages/common/src/client/sync/sync-streams.ts:65-120`; implementation `[js] packages/shared-internals/src/client/ConnectionManager.ts:315-365`). Subscriptions are persisted in `ps_stream_subscriptions` with a TTL (default 1 day, `[core] crates/core/src/sync/subscriptions.rs:29`, `:92-124`) so a stream keeps syncing for `ttl` after the last unsubscribe, across restarts. `auto_subscribe: true` streams are included unless `includeDefaultStreams: false` (`[js] packages/common/src/client/sync/options.ts:33-38`). React `useQuery(..., { streams: [...] })` subscribes for the lifetime of the hook (`[js] packages/react/src/hooks/watched/watch-types.ts:4-23`).

## 6. Writes

**API:** plain SQL `INSERT` / `UPDATE` / `DELETE` against the views, through `db.execute`, `db.writeTransaction(tx => ...)`, `db.writeLock` (`[js] packages/shared-internals/src/client/BasePowerSyncDatabase.ts:601-668`). Return value is the SQLite result (`QueryResult` with `rowsAffected`, `insertId`); there is no mutation handle and no server acknowledgement in the return value.

**Optimistic application:** immediate and unconditional. The view's `INSTEAD OF` triggers (`[core] crates/core/src/views.rs:61-224`) do two things in the same SQLite transaction:

1. Write the real row into `ps_data__<table>` (`INSERT INTO ... SELECT NEW.id, json_object(...)` at `:142-145`; `UPDATE ... SET data = ...` at `:192-197`; `DELETE ... WHERE id = OLD.id` at `:76-79`).
2. Insert into the `powersync_crud` virtual table (`:82-89`, `:149-165`, `:205-221`), whose `xUpdate` (`[core] crates/core/src/crud_vtab.rs:94-188`):
   - appends `{op, id, type, data, old?, metadata?}` JSON to `ps_crud(id AUTOINCREMENT, tx_id, data)` (`:145-178`; ops are `PUT` / `PATCH` / `DELETE`, `[core] crates/core/src/utils/sql_buffer.rs:325-327`). `PATCH` carries only changed columns via `powersync_diff(old, new)` (`views.rs:211-215`).
   - inserts `(row_type, row_id)` into **`ps_updated_rows`** (`crud_vtab.rs:180-185`, `:261-264`) — this is the rollback hook (section 7).
   - on the first write of each transaction, sets `ps_kv.target_checkpoint_request_id = MAX_OP_ID` and deletes `last_seen_/last_applied_checkpoint_request_id` (`crud_vtab.rs:266-281`) — this closes the download gate (section 7).
   - is skipped entirely while the core is applying downloaded data (`is_in_sync_local`, `:101-108`), so downloads never echo into the upload queue.

**Transactions and batching:** the vtab's `xBegin` allocates a transaction id from `ps_tx` (`crud_vtab.rs:191-225`); every crud row in that SQLite transaction shares `tx_id`. `xRollback` just forgets it because `ps_tx` rolls back with the transaction (`:357-362`). Uploads can be consumed per transaction (`getNextCrudTransaction`, recursive CTE grouping by `tx_id`, `[js] packages/shared-internals/src/client/BasePowerSyncDatabase.ts:550-597`) or as a flat batch (`getCrudBatch(limit = 100)`, `:527-548`).

**Table flags that change write behaviour:** `localOnly` — no crud, no gate (`views.rs:81`, `:147`); `insertOnly` — no update/delete triggers, and inserts go to `powersync_crud_` (the "manual" vtab) which does **not** touch `ps_updated_rows` or the gate, so "insert-only writes shouldn't prevent us from receiving new data" (`views.rs:61-64`, `:135-140`, `crud_vtab.rs:113-124`); `ignoreEmptyUpdates` drops `PATCH` with `{}` (`crud_vtab.rs:136-142`); `trackPrevious` fills `old` (`[js] packages/common/src/client/sync/bucket/CrudEntry.ts:47-51`); `trackMetadata` adds a writable `_metadata` column carried in the crud entry (`views.rs:30-33`, `CrudEntry.ts:62-68`).

**ID generation:** client side (`uuid()` in SQL or any text id).

## 7. Backend ingest, rejection and rollback

### 7.1 How the server receives a write

**It does not.** The PowerSync Service has no write endpoint for application data. Its routes are `/sync/stream`, `/write-checkpoint.json`, `/write-checkpoint2.json`, `/sync/checkpoint-request`, admin/sync-rules/probe routes (`[svc] packages/service-core/src/routes/endpoints/*.ts`, list from `grep path:` — `checkpointing.ts:52,89,113`, `sync-stream.ts:24`, `admin.ts:23-226`, `sync-rules.ts:35-152`, `probes.ts`). Writes go from the client to **the app's own backend** through user code:

```ts
export interface PowerSyncBackendConnector {
  fetchCredentials: () => Promise<PowerSyncCredentials | null>;
  /** ... Any thrown errors will result in a retry after the configured wait period (default: 5 seconds). */
  uploadData: (database: CommonPowerSyncDatabase) => Promise<void>;
  postCheckpointRequest?(clientId: string, requestId: string): Promise<string>;
}
```
(`[js] packages/common/src/client/connection/PowerSyncBackendConnector.ts:7-40`)

Transport, endpoint and frame are whatever the app chooses: the Supabase demo calls PostgREST per entry (`upsert` for `PUT`, `update().eq('id')` for `PATCH`, `delete().eq('id')` for `DELETE`, `[js] demos/react-supabase-todolist/src/library/powersync/SupabaseConnector.ts:117-139`); the Next.js demo POSTs `{ batch: [{op, table, id, data}] }` to `/api/data` with a bearer token (`[js] demos/example-nextjs/src/library/powersync/connector.ts:18-45`). The wire shape the SDK offers is `CrudEntry.toJSON()` = `{ op_id, op, type, id, tx_id, data, old, metadata }` (`[js] packages/shared-internals/src/client/sync/bucket/CrudEntry.ts:84-95`).

### 7.2 The upload loop and validation order (client side)

There is no server-side validation pipeline to describe; the "validation order" that exists is the client's upload loop (`[js] packages/shared-internals/src/client/sync/stream/AbstractStreamingSyncImplementation.ts:245-327`):

```ts
while (!signal.aborted) {
  try {
    const nextCrudItem = await this.options.adapter.nextCrudItem();      // SELECT * FROM ps_crud ORDER BY id LIMIT 1
    if (nextCrudItem) {
      if (nextCrudItem.clientId == checkedCrudItem?.clientId) {
        // warn: "Potentially previously uploaded CRUD entries are still present..."
        throw new Error('Delaying due to previously encountered CRUD item.');
      }
      checkedCrudItem = nextCrudItem;
      await this.options.uploadCrud(signal);                              // -> connector.uploadData(db)
      this.updateJsSyncState({ uploadError: undefined });
    } else {
      // queue empty: obtain a write checkpoint and set the local target
      const neededUpdate = await this.options.adapter.updateLocalTarget(() =>
        options.checkpointMode === 'legacy' ? this.getLegacyWriteCheckpoint()
                                            : this.requestNextCheckpointFromService(signal));
      if (neededUpdate) this.notifyCompletedUploads?.();                  // -> powersync_control('completed_upload')
      break;
    }
  } catch (ex) {
    checkedCrudItem = undefined;
    this.updateJsSyncState({ uploading: false, uploadError: ex as Error });
    await this.delayRetry(signal, options.retryDelayMs);                  // default 5000 ms, +/-10% jitter
    if (!this.isConnected) break;
  }
}
```

Order of events per pass:

1. Acquire the `crud` lock (`navigator.locks` key `streaming-sync-crud-<db>` on web, `[js] packages/web/src/db/sync/WebStreamingSyncImplementation.ts:26-32`).
2. Peek the head of `ps_crud`.
3. Call `uploadData`. The app's code reads `getNextCrudTransaction()` / `getCrudBatch()`, sends it, and calls `.complete()` on success.
4. If `uploadData` returned without removing the head item, the next pass sees the same `clientId`, logs a warning and throws, which delays the loop (`:276-286`).
5. When `ps_crud` is empty, request a write checkpoint (7.6) and notify the core.

The loop starts on `connect()` independently of the download stream (`:337-345`), is re-triggered on every write to `ps_crud` (`[js] packages/shared-internals/src/client/sync/bucket/SqliteBucketStorage.ts:35-41`, `AbstractStreamingSyncImplementation.ts:442-444`), throttled to `crudUploadThrottleMs` = 1000 ms (`:247-251`, defaults `[js] packages/shared-internals/src/client/sync/options.ts:21-22`), and re-triggered when the first sync line arrives so that offline writes flush on reconnect (`:890-900`). Node tests confirm it uploads even when the sync stream cannot connect (`[js] packages/node/tests/sync.test.ts:935-953`).

### 7.3 Can it reject? What triggers a rejection?

PowerSync itself never rejects a write. Rejection is entirely the app backend's decision (constraint violation, RLS, business rule, auth), surfaced to the SDK only as "`uploadData` threw" or "`uploadData` called `complete()` without the backend applying it". The SDK has exactly two outcomes per pass:

| `uploadData` does | Effect on `ps_crud` | Effect on loop |
|---|---|---|
| calls `tx.complete()` / `batch.complete()` then returns | rows `id <= last.clientId` deleted (`[js] packages/shared-internals/src/client/sync/bucket/SqliteBucketStorage.ts:161-173`) | continues with next head |
| throws | unchanged | `uploadError` set, sleep `retryDelayMs`, retry same head |
| returns without `complete()` | unchanged | warning + throw on next pass (`AbstractStreamingSyncImplementation.ts:276-286`) |

So "reject" in PowerSync terms is a convention in app code: **discard = call `complete()` anyway**. The canonical connector:

```ts
const FATAL_RESPONSE_CODES = [
  new RegExp('^22...$'),  // Class 22 — Data Exception
  new RegExp('^23...$'),  // Class 23 — Integrity Constraint Violation
  new RegExp('^42501$')   // INSUFFICIENT PRIVILEGE - typically a row-level security violation
];
...
} catch (ex: any) {
  if (typeof ex.code == 'string' && FATAL_RESPONSE_CODES.some((regex) => regex.test(ex.code))) {
    /** Instead of blocking the queue with these errors, discard the (rest of the) transaction. ... */
    console.error('Data upload error - discarding:', lastOp, ex);
    await transaction.complete();
  } else {
    // Error may be retryable ... Throwing an error here causes this call to be retried after a delay.
    throw ex;
  }
}
```
(`[js] demos/react-supabase-todolist/src/library/powersync/SupabaseConnector.ts:18-28`, `:142-160`; identical policy with a regex on the message in `[js] demos/example-nextjs/src/library/powersync/connector.ts:46-62` and in the Neon/Better Auth demo `[js] demos/react-neon-tanstack-query-notes/src/lib/powersync.ts:121-176`.) Note "discard the (rest of the) transaction": if entry 3 of 5 fails fatally, entries 1-2 already applied on the backend stay applied — partial application of a client transaction is the default unless the backend processes the whole transaction atomically ("If transactional consistency is important, use database functions or edge functions", `SupabaseConnector.ts:115-116`).

### 7.4 What the author sees

Nothing per mutation. The `execute()` promise resolved at local commit time. The only signals are global:

- `SyncStatus.uploadError` / `uploading` (`[js] packages/common/src/db/crud/SyncStatus.ts:60-73`), set from the loop (`AbstractStreamingSyncImplementation.ts:274`, `:290`, `:310`).
- `getUploadQueueStats()` → count/size of `ps_crud` (`[js] packages/shared-internals/src/client/BasePowerSyncDatabase.ts:512-525`).
- `CheckpointRequest.waitForSync()` rethrows any `uploadError`/`downloadError` that occurs before the checkpoint applies (`[js] packages/shared-internals/src/client/sync/CheckpointRequestImpl.ts:33-48`).
- Watched queries re-emit when the rollback lands (7.5), which is the only place a discarded write becomes visible to the UI — as the row silently changing back or disappearing.

There is no error type, no rejection reason, no mutation id returned to the author. If the app wants the user to see "your edit was rejected", it must record that itself (e.g. into a `localOnly` table) inside `uploadData` before calling `complete()`.

### 7.5 How the client rolls back optimistic state

There is no inverse operation and no undo log. Rollback is a **recompute of each locally touched row from the server op log, after the server has acknowledged the uploads**. Three pieces:

**(a) Every local write marks the row.** `INSERT OR IGNORE INTO ps_updated_rows(row_type, row_id)` (`[core] crates/core/src/crud_vtab.rs:180-185`, `:261-264`).

**(b) The download gate.** Downloaded checkpoints are written into `ps_oplog`/`ps_buckets` as they arrive, but are only *published* into `ps_data__*` when `can_apply_sync_changes` is true (`[core] crates/core/src/sync/sync_local.rs:61-91`):

```sql
SELECT 1 FROM ps_kv AS target
LEFT JOIN ps_kv AS seen ON seen.key = 'last_seen_checkpoint_request_id'
WHERE target.key = 'target_checkpoint_request_id'
  AND CAST(target.value AS INTEGER) > COALESCE(CAST(seen.value AS INTEGER), 0)
-- and also
SELECT 1 FROM ps_crud LIMIT 1
```

If either query returns a row, `apply()` returns 0 → `SyncLocalResult::PendingLocalChanges` (`sync_local.rs:93-98`, `[core] crates/core/src/sync/storage_adapter.rs:309-311`). The core logs "Could not apply checkpoint due to local data. Will retry at completed upload or next checkpoint." and remembers the checkpoint as `validated_but_not_applied` (`[core] crates/core/src/sync/streaming_sync.rs:235-244`, `:398-402`). Exception: a partial checkpoint for priority 0 skips the gate (`BucketPriority::may_publish_with_outstanding_uploads`, `[core] crates/core/src/sync/bucket_priority.rs:12-14`; `sync_local.rs:65-68`) — priority-0 server data can overwrite rows with pending local writes.

**(c) The full apply re-resolves every marked row.** When the gate opens, the full-sync query unions rows touched by new ops with every row in `ps_updated_rows`, and for each takes the data of the highest-`op_id` op across all buckets — or `NULL` if no bucket has a `PUT` for it (`[core] crates/core/src/sync/sync_local.rs:199-219`):

```sql
WITH updated_rows AS (
    SELECT b.row_type, b.row_id FROM ps_buckets AS buckets
        CROSS JOIN ps_oplog AS b ON b.bucket = buckets.id AND (b.op_id > buckets.last_applied_op)
    UNION ALL SELECT row_type, row_id FROM ps_updated_rows
)
SELECT b.row_type, b.row_id,
  (SELECT iif(max(r.op_id), r.data, null) FROM ps_oplog r
    WHERE r.row_type = b.row_type AND r.row_id = b.row_id) as data
FROM updated_rows b GROUP BY b.row_type, b.row_id;
```

Non-null data → `PUT` (replace the local row with the server's version); null → delete the local row (`sync_local.rs:109-181`). Then `DELETE FROM ps_updated_rows` (`:298-302`). Partial (priority) applies do **not** union `ps_updated_rows` (`:222-258`) and do not clear it.

Consequences, all from the same mechanism:

- Rejected (discarded) **insert**: no op exists for that id → row deleted. Test: a local `'local write'` row disappears and only `'from server'` remains after `checkpoint_complete` (`[js] packages/node/tests/sync.test.ts:903-933`); core test `'write checkpoint before upload complete'` — the local row `'local'` is gone, only `row-0` remains (`[core] dart/test/sync_test.dart:1301-1332`).
- Rejected **update**: row replaced by the server's last `PUT` → reverted.
- Rejected **delete**: server still has a `PUT` → row reappears.
- Accepted write that the sync rules don't route back to this user: also deleted — indistinguishable from a rejection.
- A second local write while the first upload is in flight keeps the gate closed: "Could not apply pending checkpoint even after completed upload", both local rows stay (`[core] dart/test/sync_test.dart:1388-1422`).

Rollback granularity is the whole row, and it happens once, at the next fully applied checkpoint after the queue drains and the write checkpoint is seen — not when the backend says no.

### 7.6 Write checkpoints, end to end

The gate's `target` must be satisfied by a checkpoint whose `write_checkpoint` is at least the target. Two client modes (`[js] packages/common/src/client/sync/options.ts:84-112`; default `'legacy'`, `[js] packages/shared-internals/src/client/sync/options.ts:23`):

**Legacy (`checkpointMode: 'legacy'`, default):**

1. Local write sets `target = MAX_OP_ID` (`[core] crates/core/src/crud_vtab.rs:266-281`).
2. `complete()` with no argument deletes the uploaded `ps_crud` rows and sets `target = MAX_OP_ID` again (`[js] packages/shared-internals/src/client/sync/bucket/SqliteBucketStorage.ts:161-173`).
3. Queue empty → `updateLocalTarget(cb)` (`SqliteBucketStorage.ts:60-108`): read-tx confirms `target == MAX_OP_ID` and records `sqlite_sequence.seq` for `ps_crud`; calls `GET /write-checkpoint2.json?client_id=<id>` (`[js] packages/shared-internals/src/client/sync/stream/AbstractStreamingSyncImplementation.ts:236-243`); write-tx aborts if `ps_crud` is non-empty or `seq` moved (a write raced the request), else sets `target = <write_checkpoint>`.
4. Service handler (`[svc] packages/service-core/src/routes/endpoints/checkpointing.ts:88-110`): authorize JWT → `createWriteCheckpoint({ userId: sub, clientId })` → batcher (`[svc] packages/service-core/src/util/write-checkpoint-batcher.ts:38-122`) → `createReplicationHead`: read the source head (`SELECT pg_current_wal_lsn()`, `[svc] modules/module-postgres/src/api/PostgresRouteAPIAdapter.ts:237-246`), upsert `write_checkpoints(user_id='<sub>/<client_id>', lsns={'1': head}, write_checkpoint = write_checkpoint + 1)` (`[svc] modules/module-postgres-storage/src/storage/checkpoints/PostgresWriteCheckpointAPI.ts:53-97`), then emit `pg_logical_emit_message(FALSE, 'powersync', 'ping')` so replication moves past `head` even on an idle database (`PostgresRouteAPIAdapter.ts:248-262`, `[svc] modules/module-postgres/src/replication/WalStream.ts:95-105`). Returns `{ write_checkpoint: "<n>" }`.
5. Replication commits a checkpoint at an LSN ≥ head. Each connection's `watchCheckpointChanges` looks up the latest write checkpoint for `<sub>/<client_id>` whose `lsns->>'1' <= checkpoint.lsn` (`[svc] modules/module-postgres-storage/src/storage/PostgresSyncRulesStorage.ts:713-752`, `checkpoints/PostgresWriteCheckpointAPI.ts:238-258`; Mongo uses `processed_at_lsn`, `[svc] modules/module-mongodb-storage/src/storage/implementation/MongoWriteCheckpointAPI.ts:273-283`).
6. `BucketChecksumState.buildNextCheckpointLine` emits a `checkpoint_diff` whenever the write checkpoint changed, **even if no bucket changed** (`[svc] packages/service-core/src/sync/BucketChecksumState.ts:260-270`, `:319-326`), with `write_checkpoint: "<n>"`.
7. Core: on a full `checkpoint_complete`, `sync_local` persists `last_seen_checkpoint_request_id = write_checkpoint` *before* the gate check (`[core] crates/core/src/sync/storage_adapter.rs:267-269`), so the gate opens, the apply runs and rollback (7.5) happens; then `last_applied_checkpoint_request_id` is stored and `DidCompleteSync { applied_checkpoint_request_id }` is emitted (`[core] crates/core/src/sync/streaming_sync.rs:245-263`, `:832-853`). If the checkpoint had already been validated while the upload was in flight, the `completed_upload` event re-tries it only if its `write_checkpoint >= target` (`streaming_sync.rs:496-539`).

Why it is correct: the backend committed the writes before `uploadData` returned; the write checkpoint is pinned to a source LSN read *after* that; the client applies nothing until it holds a checkpoint taken at or after that LSN. So the applied state always includes the effects (or the absence) of everything uploaded — no flicker of the pre-upload server state.

**Requests (`checkpointMode: 'requests'`, alpha, service ≥ 1.24.0):** the client chooses the id.

1. On each sync iteration start the core includes `checkpoint_request: { client_id, checkpoint_request_id: max(last_requested, concrete_target, 1) }` in `EstablishSyncStream` (`[core] crates/core/src/sync/streaming_sync.rs:793-801`, `storage_adapter.rs:565-573`). JS posts it and seeds the counter with the server's answer (`AbstractStreamingSyncImplementation.ts:845-861`, `:704-707`).
2. After uploads, `next_checkpoint_request_id` increments `ps_kv.last_requested_checkpoint_request_id` (refused until seeded, `[core] crates/core/src/sync/interface.rs:298-310`, `storage_adapter.rs:529-547`) and JS sends `POST /sync/checkpoint-request {client_id, checkpoint_request_id}` — or calls `connector.postCheckpointRequest(clientId, requestId)` if implemented, for backends that process uploads asynchronously and must create the checkpoint themselves after processing (`AbstractStreamingSyncImplementation.ts:200-234`; interface doc `PowerSyncBackendConnector.ts:29-39`).
3. Service validates `1 <= id <= 2^63-1` (`[svc] packages/service-core/src/routes/endpoints/checkpointing.ts:8-45`) and storage applies it **monotonically**: greater ids replace id and LSN, equal ids refresh `checkpoint_requested_at`, stale ids return the stored value (`[svc] modules/module-postgres-storage/src/storage/checkpoints/PostgresWriteCheckpointAPI.ts:99-190`; dedup within a batch keeps the max, `[svc] packages/service-core/src/storage/WriteCheckpointAPI.ts:125-168`). The response is the stored id, so a stale retry learns the newer value (`checkpointing.ts:137-143`). `shouldAdvance` re-emits the source marker for still-pending checkpoints so a retry after a failed marker cannot strand the client (`WriteCheckpointAPI.ts:87-123`).
4. A background loop re-posts the current id every `max(retryDelay, 10 s)` until `internal_last_applied_checkpoint_request_id >= id` (`AbstractStreamingSyncImplementation.ts:653-702`).
5. `db.requestCheckpoint()` exposes this to apps as a read-your-writes fence: `const cp = await db.requestCheckpoint(); await cp.waitForSync();` (`[js] packages/shared-internals/src/client/BasePowerSyncDatabase.ts:474-488`, `CheckpointRequestImpl.ts:10-53`).

A **custom** write-checkpoint storage mode also exists (`WriteCheckpointMode.CUSTOM`, raw `user_id → checkpoint` rows supplied per replication stream, `[svc] packages/service-core/src/storage/WriteCheckpointAPI.ts:3-15`, `BucketStorageBatch.ts:182`), but nothing in the open-source modules switches to it outside tests (`[svc] packages/service-core-tests/src/tests/register-data-storage-checkpoint-tests.ts:222-237`); its producer is **UNVERIFIED**.

Observed oddity: `complete(writeCheckpoint)` with an explicit checkpoint only stores it as the target **if `ps_crud` is still non-empty** after the delete; when the queue is now empty the supplied value is ignored and the loop fetches a service write checkpoint instead (`[js] packages/shared-internals/src/client/sync/bucket/SqliteBucketStorage.ts:161-172`). Intent **UNVERIFIED** (shallow clone, no history).

### 7.7 What happens to the queue after a rejection

- **Throw → blocks and retries forever.** Strict FIFO on `ps_crud.id`; the head item is retried every `retryDelayMs` (5000 ms ±10%, fixed, not exponential, `AbstractStreamingSyncImplementation.ts:940-968`) while connected. If the sync stream is disconnected the inner loop breaks after one delay (`:312-315`) and resumes on the next local write or the next first sync line. Head-of-line blocking applies to every later write, and the download gate stays closed meanwhile (7.5b), so the client also stops showing new server data (except priority 0). There is no max-attempts, no dead-letter queue.
- **`complete()` on a rejected item → advances.** The rows are deleted forever; the local effect is rolled back at the next applied checkpoint (7.5).
- **Return without `complete()` → stalls with a warning**, same as a throw.

### 7.8 Idempotency and dedup

None for application writes. `CrudEntry.clientId` (`ps_crud.id`, autoincrement per device) and `transactionId` are exposed (`[js] packages/common/src/client/sync/bucket/CrudEntry.ts:29-60`) but PowerSync never sends them anywhere. Delivery to the backend is at-least-once: if the backend commits and the response is lost, `uploadData` throws and the same entries are resent. The demos lean on idempotent shapes — `PUT` mapped to `upsert` (`SupabaseConnector.ts:122-124`) — and a backend wanting exactly-once must dedupe on `(client_id, op_id)` itself (`client_id` via `db.getClientId()`, `BasePowerSyncDatabase.ts:597-599`). The only idempotent ids PowerSync manages are **checkpoint request ids** (7.6).

### 7.9 Writes made directly to the backend database

First-class, and in fact the only kind there is: the service replicates the source database's change stream, so a row changed by a cron job, admin SQL, another service or another client's upload flows the same way — `WalStream` turns `INSERT`/`UPDATE`/`DELETE` into `batch.save({tag: INSERT|UPDATE|DELETE})` (`[svc] modules/module-postgres/src/replication/WalStream.ts:961-1000`), the row is re-evaluated into buckets, new ops get the next `op_id` and a SHA-256-derived checksum (`[svc] packages/service-core/src/util/utils.ts:50-62`, `[svc] modules/module-postgres-storage/src/storage/batch/PostgresPersistedBatch.ts:101-141`), and clients receive them in the next checkpoint. Bypassing PowerSync is not possible for reads; for writes it is the norm.

## 8. Conflict resolution and merge

**Server re-execution by the app backend, then whole-row LWW toward the client.**

- Between clients: whatever the backend does when it applies `PUT`/`PATCH`/`DELETE` (typically last write to the database wins, at column granularity for `PATCH` since only changed columns are sent — `powersync_diff`, `[core] crates/core/src/views.rs:211-215`). PowerSync has no opinion and no hooks.
- Server → client: the server's version of a row replaces the local version entirely when the gate opens (section 7.5c). Local pending writes are protected only by the gate (never overwritten while `ps_crud` is non-empty or the write checkpoint is unseen), except for priority-0 buckets.
- Across buckets on one client: the same row id can arrive in several buckets; the client takes the data from the op with the greatest `op_id` (`sync_local.rs:211-217`). Within a bucket, a newer `PUT`/`REMOVE` for the same `(object_type, object_id, subkey)` key supersedes (deletes) the older oplog entry (`[core] crates/core/src/sync/operations.rs:33-41`, `:70-98`).

**Counters, lists, text:** no CRDT types. The Yjs demo stores CRDT updates as insert-only rows (`document_updates.update_b64`) and applies them with `Y.applyUpdateV2` on the client, putting the stream at `priority: 0` so remote updates apply even with local changes pending (`[js] demos/yjs-react-supabase-text-collab/sync-config.yaml`, `src/library/powersync/PowerSyncYjsProvider.ts:79`). Counters would need the backend to apply increments, not `PATCH` absolute values.

## 9. Sync protocol

**Request** — `POST /sync/stream` JSON body (`[svc] packages/service-core/src/util/protocol-types.ts:59-99`):

```ts
{ buckets?: {name, after}[], only?: string[], include_checksum?, raw_data?, parameters?, app_metadata?,
  client_id?, streams?: { include_defaults?, subscriptions: {stream, parameters, override_priority}[] } }
```

The core builds it (`[core] crates/core/src/sync/streaming_sync.rs:803-815`): `buckets` = every local bucket with `after = last_op` (resume cursor, `[core] crates/core/src/sync/storage_adapter.rs:84-103`), `raw_data: true`, `binary_data: true`.

**Response** — newline-delimited JSON (`application/x-ndjson`) or concatenated BSON (`application/vnd.powersync.bson-stream`) chosen by `Accept` (`[svc] packages/service-core/src/routes/endpoints/sync-stream.ts:19-39`), optionally compressed. Line types (`[core] crates/core/src/sync/line.rs:66-111`, `[svc] packages/service-core/src/util/protocol-types.ts:103-146`):

| Line | Meaning |
|---|---|
| `{"checkpoint": {last_op_id, write_checkpoint?, buckets: [{bucket, checksum, count, priority, subscriptions}], streams: [{name, is_default, errors}]}}` | full target state |
| `{"checkpoint_diff": {last_op_id, write_checkpoint?, updated_buckets, removed_buckets}}` | delta to the previous target |
| `{"data": {bucket, data: [{op_id, op: PUT/REMOVE/MOVE/CLEAR, object_type, object_id, subkey, data, checksum}], has_more, after, next_after}}` | ops for one bucket |
| `{"partial_checkpoint_complete": {last_op_id, priority}}` | all buckets with priority ≤ p are at the target |
| `{"checkpoint_complete": {last_op_id}}` | all buckets at the target |
| `{"token_expires_in": n}` | keepalive and expiry hint |

**Server loop** (`[svc] packages/service-core/src/sync/sync.ts:101-368`): watch storage checkpoints for this user (`:127-131`); for each, build a checkpoint line (skipped if nothing changed for this connection, `BucketChecksumState.ts:260-270`); send it; stream bucket data in priority order from each bucket's `after` (`sync.ts:235-322`, `:484-491`); after ≥ 1000 ops sent, concurrently watch for a newer checkpoint and abandon the current one if one arrives (`:248-277`); end each priority group with `partial_checkpoint_complete`, the last with `checkpoint_complete` (`:556-574`).

**Cursors and versions:** a single global, monotonically increasing `op_id` per sync config (Postgres storage: `nextval('op_id_sequence')`, `PostgresPersistedBatch.ts:123`, `:326`). Checkpoint = an `op_id`. Per-bucket cursor = last `op_id` received.

**Client apply** (core): on `checkpoint`/`checkpoint_diff`, delete local buckets not in the target (`[core] crates/core/src/sync/streaming_sync.rs:181-213`); on `data`, insert ops into `ps_oplog` and maintain per-bucket `add_checksum`/`op_checksum` (`[core] crates/core/src/sync/operations.rs:16-206`); on `checkpoint_complete`, validate checksums and apply (`streaming_sync.rs:214-265`).

**Checksums:** each op's checksum is the first 4 bytes (LE) of SHA-256 of `put.<type>.<id>.<data>` or `delete.<key>` (`[svc] packages/service-core/src/util/utils.ts:50-62`); a bucket checksum is the wrapping 32-bit sum (`:105-107`; core `Checksum` uses wrapping add, `[core] crates/core/src/sync/checksum.rs:14`, `:47-60`). Sums are order-independent and survive compaction because `MOVE`/`CLEAR` keep the summed checksum of what they replace. Client validation: `add_checksum + op_checksum == expected` per bucket (`[core] crates/core/src/sync/checkpoint.rs:49-91`).

**Checksum failure:** the mismatched buckets are deleted (their oplog removed, their rows queued for re-resolution in `ps_updated_rows`), a warning is logged, and the iteration is closed (`[core] crates/core/src/sync/storage_adapter.rs:244-253`, `streaming_sync.rs:225-234`). The JS loop reconnects after `retryDelayMs`; the new request no longer lists those buckets, so they re-download from 0. Test: `[core] dart/test/sync_test.dart:1447-1496` ("Should delete bucket with checksum mismatch"). There is a `TODO: better back-off` at `streaming_sync.rs:226-228`.

**Initial catch-up vs live:** same stream. A new client sends no buckets and gets everything from `after=0`; reconnecting clients resume per bucket. There is no separate snapshot API. `is_empty` (bucket `last_applied_op == 0`) lets the client skip persisting `REMOVE`s during initial sync (`operations.rs:27-31`).

**Gaps and resumption:** none possible within a bucket — ops are fetched by `op_id > after` and `has_more`/`next_after` paginate (`[svc] packages/service-core/src/util/protocol-types.ts:205-220`). Interrupted downloads resume at the stored `last_op`. Progress (`count_at_last`, `count_since_last`) survives restarts (`storage_adapter.rs:288-306`).

**Compaction and GC (server):** an offline CLI `powersync compact` (`[svc] packages/service-core/src/entry/commands/compact-action.ts:11-60`) rewrites bucket history (`[svc] docs/storage/compacting-operations.md`, implementation `[svc] modules/module-mongodb-storage/src/storage/implementation/v1/MongoCompactorV1.ts:470-645`):
- **MOVE**: any `PUT`/`REMOVE` superseded by a later op on the same row key becomes `{op: 'MOVE', target_op}` with data stripped, same `op_id` and checksum (`MongoCompactorV1.ts:470-500`).
- **CLEAR**: the longest prefix of non-`PUT` ops is replaced by one `CLEAR` whose checksum is their sum (`:529-645`).
- Clients handle `MOVE` by just adding its checksum and `CLEAR` by dropping all oplog entries of that bucket, re-resolving their rows and resetting the bucket's checksums to the `CLEAR`'s (`[core] crates/core/src/sync/operations.rs:150-181`).
- Consistency: if a data chunk contains an op whose `target_op` is beyond the checkpoint being served, the server withholds `checkpoint_complete` ("Checkpoint invalidated by a CLEAR or MOVE op") and immediately moves to a newer checkpoint (`[svc] packages/service-core/src/sync/sync.ts:502-508`, `:549-555`); a checksum computed across a compaction-split chunk throws `CheckpointChecksumInvalidatedError` and the candidate checkpoint is skipped (`sync.ts:153-171`).
- Old checkpoint-request rows are also pruned by the compactor (`MongoCompactor.ts:89-115`).

**Client GC:** buckets absent from a checkpoint are deleted (above); expired stream subscriptions are deleted (`storage_adapter.rs:378-384`); `ps_updated_rows` is truncated on each full apply.

**Partial-sync protocol:** sync streams in the request (`streams.subscriptions`), bucket-to-stream association in checkpoints (`subscriptions: [{default: i} | {sub: i}]`, `[core] crates/core/src/sync/line.rs:249-298`), per-subscription errors (`StreamDescription.errors`). Changing subscriptions while connected closes the iteration and reconnects with the new request (`[core] crates/core/src/sync/streaming_sync.rs:454-469`). **Priorities** 0-3 (0 highest, fallback 3, `[core] crates/core/src/sync/bucket_priority.rs:11-21`) are streamed in order with partial completes, letting high-priority data show before the rest finishes.

## 10. Storage

**Client:** SQLite everywhere. On the web, `wa-sqlite` with VFS choices `IDBBatchAtomicVFS` (default), `OPFSCoopSyncVFS`, `AccessHandlePoolVFS`, `OPFSWriteAheadVFS`, `InMemoryVFS` (`[js] packages/web/src/db/adapters/wa-sqlite/vfs.ts:7-29`; default `[js] packages/web/src/db/adapters/resolveAndValidateOptions.ts:20-39`); OPFS VFSes require a dedicated worker (`vfs.ts:31-33`). SQLCipher-style encryption via `encryptionKey` loads the `mc-wa-sqlite` build (`vfs.ts:45-63`). Node uses `better-sqlite3` or `node:sqlite` in a worker (`[js] packages/node/src/db/options.ts:16-45`).

Internal tables (`[core] crates/core/src/migrations.rs:107-131`, `:215`, `:372`, `:408`): `ps_oplog` (per-bucket op log: **log**), `ps_buckets` (cursor and checksums per bucket), `ps_data__<t>` / `ps_data_local__<t>` (**state**), `ps_untyped`, `ps_crud` (upload queue), `ps_tx`, `ps_updated_rows`, `ps_kv` (client id, checkpoint request ids, gate), `ps_stream_subscriptions`, `ps_sync_state` (per-priority last sync time). The client keeps both the log (needed for rollback re-resolution and checksums) and the materialised state.

**Server:** bucket storage in MongoDB or Postgres. Postgres `bucket_data(group_id, bucket_name, op_id, op, source_table, source_key, table_name, row_id, checksum, data, target_op)` (`[svc] modules/module-postgres-storage/src/types/models/BucketData.ts`), `current_data` (latest evaluated version of each source row, `[svc] modules/module-postgres-storage/src/storage/current-data-store.ts`), `write_checkpoints(user_id, lsns, write_checkpoint, checkpoint_requested_at)` and `custom_write_checkpoints` (`[svc] modules/module-postgres-storage/src/types/models/WriteCheckpoint.ts:6-20`), parameter lookup indexes, sync rule state. Persisted: the op log per bucket (log, compacted) plus enough current-row state to compute the next ops. The source database remains the system of record.

## 11. Offline and durability

- **Offline writes:** fully supported; they commit locally and queue in `ps_crud` (section 6). They survive restarts because the queue is a SQLite table.
- **Offline reads:** all reads are local. Offline sync status (last synced per priority, subscribed streams) is resolved from the database at startup (`SELECT powersync_offline_sync_status()`, `[js] packages/shared-internals/src/client/BasePowerSyncDatabase.ts:394-404`; `[core] crates/core/src/sync/storage_adapter.rs:105-143`).
- **Restart recovery:** bucket cursors, partial downloads, the gate state, the pending-checkpoint target and subscriptions are all in SQLite. `powersync_control` transitions are split into a non-mutating "prepare" and an infallible "apply" so retried calls after `SQLITE_BUSY` (e.g. wa-sqlite VFS retries) are idempotent (`[core] crates/core/src/sync/streaming_sync.rs:1018-1049`).
- **Multi-tab (web):** default on desktop browsers except Safari (`resolveAndValidateOptions.ts:27-31`). A `SharedWorker` owns the single sync connection (`SharedWebStreamingSyncImplementation`, `[js] packages/web/src/db/PowerSyncDatabase.ts:166-183`); connector calls (`fetchCredentials`, `uploadCrud`, `postCheckpointRequest`) are proxied to the **last non-closing tab** and fail with "Tab closed while handling ..." if that tab goes away mid-call (`[js] packages/web/src/worker/sync/SharedSyncImplementation.ts:171-181`, `:380-421`, `:433-465`). Connect/disconnect are serialized by `navigator.locks` (`lock-<dbname>`, `PowerSyncDatabase.ts:146-151`), and the sync and crud loops each take `streaming-sync-<sync|crud>-<db>` locks (`[js] packages/web/src/db/sync/WebStreamingSyncImplementation.ts:26-32`). Table-change notifications are pushed from the DB worker to every tab (`[js] packages/web/src/db/adapters/wa-sqlite/DatabaseServer.ts:34-37`).
- **Clearing:** `disconnectAndClear({ clearLocal, soft })` calls `powersync_clear(flags)` (`BasePowerSyncDatabase.ts:454-468`). Pending `ps_crud` entries are lost by a clear; whether `soft` preserves them is **UNVERIFIED**.

## 12. Transports

- **HTTP streaming** (default, `[js] packages/shared-internals/src/client/BasePowerSyncDatabase.ts:219-221`): `POST /sync/stream`, `Accept: application/vnd.powersync.bson-stream;q=0.9, application/x-ndjson;q=0.8`, `cache: 'no-store'` (`[js] packages/shared-internals/src/client/sync/stream/AbstractRemote.ts:304-320`). Server sets `X-Accel-Buffering: no` for nginx (`[svc] packages/service-core/src/routes/endpoints/sync-stream.ts:141-151`).
- **WebSocket + RSocket** (`SyncStreamConnectionMethod.WEB_SOCKET`, used by bare React Native): RSocket `requestStream` with keepalive 20 s / lifetime 90 s and request-N back-pressure with high/low water marks 10/5 (`[js] packages/shared-internals/src/client/sync/stream/WebSocketSupport.ts:11-26`, `:143-200`); server side `@powersync/service-rsocket-router` (`[svc] packages/rsocket-router/src/router/ReactiveSocketRouter.ts:35`), token in setup metadata (`[svc] packages/service-core/src/routes/configure-rsocket.ts:26-56`). `FetchStrategy.Buffered` vs `Sequential` controls request-N batching (`[js] packages/common/src/client/sync/options.ts:70-82`).
- **Upload transport:** app-defined (section 7.1).
- **Write checkpoints:** plain `GET`/`POST` JSON (section 7.6).
- **P2P (BLE, WebRTC, LAN):** none.
- **Reconnect/backoff:** fixed `retryDelayMs` (5000 ms) with ±10% jitter (`AbstractStreamingSyncImplementation.ts:524-527`, `:940-968`); immediate restart when the core closes with `hide_disconnect` (token refresh, subscription change, `:521`, `:906-908`); immediate retry after a connection-swap error (`:497-503`); a pending `requestCheckpoint()` cuts the retry delay short (`:970-973`, `[js] packages/shared-internals/src/client/sync/stream/CheckpointState.ts:20`, `:48-50`).

## 13. Presence, ephemeral state and blobs/files

- **Presence / ephemeral:** n/a — no channel for non-persisted state; everything goes through the source database.
- **Blobs/files:** an attachments helper, not a protocol feature. `AttachmentQueue` in `@powersync/common` (alpha) tracks files in a local `attachments` table with states `QUEUED_UPLOAD`, `QUEUED_DOWNLOAD`, `QUEUED_DELETE`, `SYNCED`, `ARCHIVED` (`[js] packages/common/src/attachments/Schema.ts:56-62`), watches app tables for referenced attachment ids, and moves bytes through user-supplied `LocalStorageAdapter` and `RemoteStorageAdapter { uploadFile, downloadFile, deleteFile }` (`[js] packages/common/src/attachments/RemoteStorageAdapter.ts:10-29`, `LocalStorageAdapter.ts:21-97`), with an `AttachmentErrorHandler` returning `true` to retry (`AttachmentErrorHandler.ts:10-33`). Public methods: `startSync`, `stopSync`, `saveFile`, `deleteFile`, `expireCache`, `clearQueue`, `verifyAttachments` (`AttachmentQueue.ts:257-595`). Web ships `IndexDBFileSystemStorageAdapter` (`[js] packages/web/src/attachments/IndexDBFileSystemAdapter.ts:7`). The older `@powersync/attachments` 3.0.0 package has `AbstractAttachmentQueue` (`[js] packages/attachments/src/AbstractAttachmentQueue.ts:52`). Blob storage itself (S3, Supabase Storage) is the app's.

## 14. Errors, observability and devtools

- **Service error codes:** `PSYNC_Sxxxx` enum (`[svc] packages/service-errors/src/codes.ts`), e.g. `S2101` bad key/alg, `S2104` token lifetime, `S2105` audience, `S2106` missing token, `S2204` JWKS fetch, `S2302` no sync config, `S2305` too many buckets (`codes.ts:418-509`). Auth errors carry `configurationDetails` (`[svc] packages/service-core/src/auth/KeyStore.ts:90-104`).
- **Service logs and metrics:** structured logs per checkpoint (`checkpoint_complete`, `checkpoint_invalidated` with reason, `checkpoint_interrupted`, timing spans, `[svc] packages/service-core/src/sync/sync.ts:314-354`), stream close reason (`sync-stream.ts:111-168`), OpenTelemetry metrics (`[svc] packages/service-core/src/metrics/open-telemetry/`), SDK connect/disconnect events (`sync-stream.ts:48-55`, `:91`, `:159-162`). Admin diagnostics at `/api/admin/v1/diagnostics` (`[svc] packages/service-core/src/routes/endpoints/admin.ts:53`).
- **Client:** `SyncStatus` (`connected`, `connecting`, `downloading`, `uploading`, `downloadError`, `uploadError`, `lastSyncedAt`, `hasSynced`, `priorityStatusEntries`, `downloadProgress`, `syncStreams`, `forStream()`, `[js] packages/common/src/db/crud/SyncStatus.ts:36-169`). The core forwards its decisions as `LogLine` instructions, all logged by the SDK (`[js] packages/shared-internals/src/client/sync/stream/AbstractStreamingSyncImplementation.ts:770-792`); every `powersync_control` call is trace-logged with its response (`:756-759`). The core has an optional diagnostics collector (`[core] crates/core/src/sync/diagnostics.rs`). `PowerSyncLogger` / `createConsoleLogger` (`[js] packages/common/src/utils/Logger.ts`). Shared-worker logs broadcast to tabs (`[js] packages/web/src/worker/sync/BroadcastLogger.ts`).
- **Inspectors:** a hosted "Sync Diagnostics Client" is referenced in demo READMEs (`[js] demos/react-neon-tanstack-query-notes/README.md:144`); not in these repos, **UNVERIFIED**.

## 15. Testing

- **Service:** `@powersync/service-core-tests` packages reusable conformance suites that each storage module registers: `register-sync-tests`, `register-data-storage-checkpoint-tests`, `register-compacting-tests`, `register-bucket-validation-tests`, ... (`[svc] packages/service-core-tests/src/tests/`), plus helpers `validateBucket`, `validateCompactedBucket`, `reduceBucket` (`[svc] packages/service-core-tests/src/test-utils/bucket-validation.ts:14-102`), `putOp`/`removeOp` (`stream_utils.ts:4-21`), `testCheckpoint`, `deploySyncRules`, `requestParameters` (`general-utils.ts:18-216`). Token stream timing is injectable (`tokenStreamOptions`, `[svc] packages/service-core/src/sync/sync.ts:36`, fractional `exp` supported in tests, `sync/util.ts:58-60`).
- **Client:** no published test server or fakes. The SDK's own tests use an in-repo mock sync service that pushes raw lines (`syncService.pushLine({ checkpoint: ... })`, `[js] packages/node/tests/sync.test.ts:913-930`; web `[js] packages/web/tests/utils/MockSyncService*.ts`, `MockStreamOpenFactory.ts:20-129`), excluded from the npm `files` (`web` publishes `!lib/tests`). The core has a Dart harness that drives `powersync_control` directly (`[core] dart/test/sync_test.dart`) — the best executable spec of client semantics.
- **Time control:** none exposed; `retryDelayMs` and `crudUploadThrottleMs` are the knobs tests use (`sync.test.ts:944`).

## 16. Public API catalog

Signatures as declared. Client packages re-export `@powersync/common` (`[js] packages/web/src/index.ts:1`, `packages/node/src/index.ts:2`).

### Client — `@powersync/common` 2.3.1 (`[js] packages/common/src/index.ts`)

| Package | Export | Signature | Purpose |
|---|---|---|---|
| common | `CommonPowerSyncDatabase` / `AbstractPowerSyncDatabase` | `interface CommonPowerSyncDatabase extends BaseObserverInterface<PowerSyncDBListener>, SqlExecutor, DBGetUtils`; `type AbstractPowerSyncDatabase = CommonPowerSyncDatabase` | the database handle type |
| common | `.connect` | `connect(connector: PowerSyncBackendConnector, options?: SyncOptions): Promise<void>` | start sync and uploads |
| common | `.disconnect` | `disconnect(): Promise<void>` | stop |
| common | `.disconnectAndClear` | `disconnectAndClear(options?: DisconnectAndClearOptions): Promise<void>` | stop and wipe |
| common | `.syncStream` | `syncStream(name: string, params?: Record<string, any>): SyncStream` | handle to a sync stream |
| common | `.requestCheckpoint` | `requestCheckpoint(): Promise<CheckpointRequest>` | read-your-writes fence (alpha) |
| common | `.getCrudBatch` | `getCrudBatch(limit?: number): Promise<CrudBatch \| null>` | next N queued writes |
| common | `.getNextCrudTransaction` | `getNextCrudTransaction(): Promise<CrudTransaction \| null>` | next queued transaction |
| common | `.getCrudTransactions` | `getCrudTransactions(): AsyncIterable<CrudTransaction, null>` | iterate transactions |
| common | `.getUploadQueueStats` | `getUploadQueueStats(includeSize?: boolean): Promise<UploadQueueStats>` | queue size |
| common | `.getClientId` | `getClientId(): Promise<string>` | device id |
| common | `.execute` / `.executeRaw` / `.executeBatch` | `execute<T>(sql, params?)`, `executeRaw(sql, params?)`, `executeBatch(sql, params?: any[][])` | SQL writes |
| common | `.getAll` / `.getOptional` / `.get` | `getAll<T>(sql, params?): Promise<T[]>` etc. | SQL reads |
| common | `.readLock` / `.writeLock` | `readLock<T>(cb: (db: LockContext) => Promise<T>): Promise<T>` | locks |
| common | `.readTransaction` / `.writeTransaction` | `writeTransaction<T>(cb: (tx: Transaction) => Promise<T>, lockTimeout?: number): Promise<T>` | transactions |
| common | `.watch` | `watch(sql, params?, options?): AsyncIterable<QueryResult>`; `watch(sql, params?, handler?: WatchHandler, options?): void` | live query |
| common | `.query` / `.customQuery` | `query<RowType>(query: ArrayQueryDefinition<RowType>): Query<RowType>`; `customQuery<RowType>(query: WatchCompatibleQuery<RowType[]>): Query<RowType>` | query builder with `.watch()` / `.differentialWatch()` |
| common | `.onChange` | `onChange(options?: SQLOnChangeOptions): AsyncIterable<WatchOnChangeEvent>`; `onChange(handler?, options?): () => void` | table change events |
| common | `.resolveTables` | `resolveTables(sql, params?, options?): Promise<string[]>` | tables a query reads |
| common | `.waitForReady` / `.waitForFirstSync` / `.waitForStatus` | `waitForFirstSync(request?: AbortSignal \| { signal?; priority?: number }): Promise<void>` | readiness |
| common | `.updateSchema` / `.init` / `.close` | `updateSchema(schema: Schema): Promise<void>`; `close(options?: PowerSyncCloseOptions)` | lifecycle |
| common | `.triggers` | `readonly triggers: TriggerManager` | experimental diff triggers |
| common | `PowerSyncBackendConnector` | `{ fetchCredentials(): Promise<PowerSyncCredentials \| null>; uploadData(db): Promise<void>; postCheckpointRequest?(clientId, requestId): Promise<string> }` | app-supplied auth + upload |
| common | `PowerSyncCredentials` | `{ endpoint: string; token: string; expiresAt?: Date }` | credentials |
| common | `CrudBatch` | `class CrudBatch(crud: CrudEntry[], haveMore: boolean, complete: (writeCheckpoint?: string) => Promise<void>)` | upload batch |
| common | `CrudTransaction` | `class CrudTransaction extends CrudBatch(crud, complete, transactionId?: number)` | upload transaction |
| common | `CrudEntry`, `UpdateType`, `OpId` | `interface CrudEntry { clientId; id; op: UpdateType; opData?; previousValues?; table; transactionId?; metadata? }`; `enum UpdateType { PUT, PATCH, DELETE }` | queued write |
| common | `CheckpointRequest` | `{ readonly hasSynced: boolean; waitForSync(options?): Promise<void> }` | fence handle |
| common | `SyncOptions`, `SyncStreamConnectionMethod`, `FetchStrategy`, `CheckpointMode`, `CheckpointRequestsOptions` | see `[js] packages/common/src/client/sync/options.ts:8-112` | connect options |
| common | `SyncStream`, `SyncStreamSubscription`, `SyncStreamDescription`, `SyncSubscriptionDescription`, `SyncStreamSubscribeOptions` | `subscribe(options?: { ttl?; priority?: 0\|1\|2\|3 }): Promise<SyncStreamSubscription>`; `unsubscribeAll()`; `waitForFirstSync(abort?)`; `unsubscribe()` | stream subscriptions |
| common | `SyncStatus`, `SyncDataFlowStatus`, `SyncPriorityStatus`, `SyncStreamStatus`, `SyncProgress`, `ProgressWithOperations`, `UploadQueueStats` | status types | status |
| common | `Schema`, `Table`, `ResolvedTable`, `Column`, `column`, `ColumnType`, `Index`, `IndexedColumn`, `RawTable`, `RawTableType`, `PendingStatement`, `TableOptions`, `RowType`, ... | `new Schema(tables)`, `new Table(columns, options?)`, `column.text/integer/real` | schema |
| common | `DBAdapter`, `LockContext`, `Transaction`, `SqlExecutor`, `DBGetUtils`, `QueryResult`, `SqliteValue`, `SQLOpenFactory`, `SQLOpenOptions`, `DatabaseSource` | adapter interfaces | pluggable SQLite |
| common | `Query`, `ArrayQueryDefinition`, `WatchedQuery`, `WatchCompatibleQuery`, `GetAllQuery`, `ArrayComparator`, `FalsyComparator`, `DifferentialWatchedQuery*`, `WatchedQueryDifferential`, `compilableQueryWatch`, `CompilableQuery` | watched-query machinery | live queries |
| common | `TriggerManager`, `DiffTriggerOperation`, `TriggerDiffRecord`, `sanitizeSQL`, `sanitizeUUID` | trigger helpers | diff triggers |
| common | `AttachmentQueue`, `AttachmentState`, `AttachmentTable`, `LocalStorageAdapter`, `RemoteStorageAdapter`, `AttachmentErrorHandler`, `AttachmentTransportAdapter`, ... | see section 13 | attachments (alpha) |
| common | `BaseObserver`, `createConsoleLogger`, `LogLevels`, `PowerSyncLogger`, `Mutex` (type) | utilities | misc |

### Client — `@powersync/web` 2.4.2 (`[js] packages/web/src/index.ts`)

| Package | Export | Signature | Purpose |
|---|---|---|---|
| web | `PowerSyncDatabase` | `const PowerSyncDatabase: PowerSyncDatabaseConstructor<WebPowerSyncDatabaseOptions>`; `interface PowerSyncDatabase extends CommonPowerSyncDatabase` (`PowerSyncDatabase.ts:209-210`) | browser database |
| web | `WebPowerSyncDatabaseOptions`, `WebSpecificOptions`, `WebSyncOptions` | `{ schema, database: WebSQLOpenOptions \| DBAdapter \| SQLOpenFactory, sync?: { worker?, logLevel? }, broadcastLogs? }` | options |
| web | `WebSQLOpenOptions`, `WebSpecificOpenOptions`, `TemporaryStorageOption` | `{ dbFilename, enableMultiTabs, useWebWorker, ssrMode, vfs, encryptionKey, cacheSizeKb, additionalReaders, ... }` | open options |
| web | `WASQLiteOpenFactory` | `class WASQLiteOpenFactory implements SQLOpenFactory` | wa-sqlite factory |
| web | `WASQLiteVFS` | `enum { IDBBatchAtomicVFS, OPFSCoopSyncVFS, AccessHandlePoolVFS, OPFSWriteAheadVFS, InMemoryVfs }` | VFS choice |
| web | `WebRemote` | `class WebRemote extends AbstractRemote` | HTTP transport |
| web | `WebStreamingSyncImplementation`, `SharedWebStreamingSyncImplementation` | classes | sync loops (tab / shared worker) |
| web | `WebDBAdapter`, `WebDBAdapterConfiguration` | interfaces | adapter |
| web | `IndexDBFileSystemStorageAdapter` | `class implements LocalStorageAdapter` | attachment storage |

### Client — `@powersync/node` 1.1.1 (`[js] packages/node/src/index.ts`)

| Package | Export | Signature | Purpose |
|---|---|---|---|
| node | `PowerSyncDatabase` | `const PowerSyncDatabase: PowerSyncDatabaseConstructor<NodePowerSyncDatabaseOptions>` | Node database |
| node | `NodeSQLOpenOptions`, `BetterSqlite3Options`, `NodeSqliteOptions`, `NodeDatabaseImplementation`, `WorkerOpener` | option types | open options |
| node | `NodeFileSystemAdapter`, `NodeUploadRequest`, `NodeDownloadRequest`, `NodeFileSystemTransportAdapterOptions`, `NodeRemoteOptions` | attachment/transport types | attachments, remote |

### Client — `@powersync/react` 2.0.2 (`[js] packages/react/src/index.ts`)

| Package | Export | Signature | Purpose |
|---|---|---|---|
| react | `PowerSyncContext`, `usePowerSync` | `React.createContext<AbstractPowerSyncDatabase \| null>`; `() => db` | provider |
| react | `useQuery` | `useQuery<RowType>(query: string \| CompilableQuery<RowType>, parameters?: any[], options?: AdditionalOptions \| DifferentialHookOptions<RowType>)` | live query hook |
| react | `useSuspenseQuery`, `SuspenseQueryResult` | same shape, suspends | suspense query |
| react | `useWatchedQuerySubscription`, `useWatchedQuerySuspenseSubscription` | `(query: WatchedQuery) => state` | subscribe to a shared watched query |
| react | `useStatus` | `useStatus(): SyncStatus` | status hook |
| react | `useSyncStream`, `useAllSyncStreamsHaveSynced`, `UseSyncStreamOptions` | `useSyncStream(options): SyncStreamStatus \| null`; `useAllSyncStreamsHaveSynced(db, streams): boolean` | stream hooks |
| react | `AdditionalOptions`, `QuerySyncStreamOptions` | `{ streams?: QuerySyncStreamOptions[]; runQueryOnce?; throttleMs?; tables? }` | hook options |

### Client — `@powersync/attachments` 3.0.0 (`[js] packages/attachments/src/index.ts`)

| Package | Export | Signature | Purpose |
|---|---|---|---|
| attachments | `AbstractAttachmentQueue` | `abstract class AbstractAttachmentQueue<T extends AttachmentQueueOptions>` | legacy attachment queue |
| attachments | `AttachmentQueueOptions`, `DEFAULT_ATTACHMENT_QUEUE_OPTIONS` | options | config |
| attachments | `AttachmentTable`, `AttachmentRecord`, `AttachmentState`, `ATTACHMENT_TABLE`, `AttachmentTableOptions` | schema | attachments table |
| attachments | `StorageAdapter`, `EncodingType` | `interface StorageAdapter` | storage |

### Client — core extension SQL surface (`[core]`)

| Package | Export | Signature | Purpose |
|---|---|---|---|
| core | `powersync_control` | `powersync_control(op TEXT, payload)` with ops `start`, `stop`, `line_text`, `line_binary`, `connection`, `refreshed_token`, `completed_upload`, `update_subscriptions`, `subscriptions`, `seed_/next_/current_/target_checkpoint_request_id` (`crates/core/src/sync/interface.rs:276-375`) | the sync client state machine |
| core | `powersync_replace_schema`, `powersync_clear`, `powersync_client_id`, `powersync_rs_version`, `powersync_offline_sync_status`, `powersync_update_hooks`, `powersync_diff`, `uuid`, `gen_random_uuid` | scalar functions | schema, lifecycle, helpers |
| core | `powersync_crud`, `powersync_crud_` | virtual tables `(op, id, type, data, old_values, metadata, options HIDDEN)` / `(data, options HIDDEN)` (`crates/core/src/crud_vtab.rs:27-37`) | record writes into `ps_crud` |

### Server — `@powersync/service-core` 1.27.0 (`[svc] packages/service-core/src/index.ts`, namespaces `api`, `auth`, `entry`, `framework`, `metrics`, `migrations`, `modules`, `replication`, `routes`, `storage`, `sync`, `system`, `utils`, `streams`)

| Package | Export | Signature | Purpose |
|---|---|---|---|
| service-core | `routes.endpoints.syncStreamed` | `routeDefinition({ path: '/sync/stream', method: POST, authorize: authUser, validator: StreamingSyncRequest })` | HTTP sync |
| service-core | `routes.endpoints.syncStreamReactive` | `SocketRouteGenerator` on `/sync/stream` | RSocket sync |
| service-core | `routes.endpoints.writeCheckpoint`, `writeCheckpoint2`, `checkpointRequest` | `GET /write-checkpoint.json`, `GET /write-checkpoint2.json`, `POST /sync/checkpoint-request` | write checkpoints |
| service-core | `routes.auth.authUser` / `authorizeUser` / `generateContext` / `getTokenFromHeader` | `authorizeUser(context, authHeader?): Promise<AuthorizationResponse>` | JWT auth hook |
| service-core | `KeyStore` | `verifyJwt(token, { defaultAudiences: string[]; maxAge: string }): Promise<JwtPayload>` | JWT verification |
| service-core | `RemoteJWKSCollector`, `CachedKeyCollector`, `CompoundKeyCollector`, `StaticKeyCollector`, `StaticSupabaseKeyCollector`, `KeySpec`, `KeyCollector`, `JwtPayload`, `LeakyBucket`, `SUPABASE_KEY_OPTIONS` | key sources | auth |
| service-core | `sync.streamResponse` | `streamResponse(options: SyncStreamParameters): AsyncIterable<StreamingSyncLine \| string \| null>` | sync loop |
| service-core | `BucketChecksumState` | `buildNextCheckpointLine(next: StorageCheckpointUpdate, tracer?): Promise<CheckpointLine \| null>` | per-connection checkpoint diffing |
| service-core | `tokenStream`, `SyncContext`, `RequestTracker`, `ndjson`, `bsonLines` | helpers | sync plumbing |
| service-core | `createWriteCheckpoint`, `checkpointUserId`, `WriteCheckpointBatcher` | `createWriteCheckpoint({ userId, clientId, checkpointRequestId?, batcher })` | write checkpoints |
| service-core | `WriteCheckpointMode`, `WriteCheckpointAPI`, `ManagedWriteCheckpointOptions`, `CreateManagedWriteCheckpointsResult`, `uniqueManagedWriteCheckpoints` | storage contract | write checkpoints |
| service-core | `SyncRulesBucketStorage`, `BucketStorageFactory`, `BucketStorageBatch`, `StorageCheckpointUpdate`, `CheckpointChecksumInvalidatedError`, ... | storage contract | pluggable storage |
| service-core | `api.RouteAPI` | `createReplicationHead<T>(cb: ReplicationHeadCallback<T>): Promise<T>`, `getReplicationHead()` ... | per-source API |
| service-core | `replication.*`, `modules.*`, `entry.*` (`compact`, `migrate`, `start`, `teardown`) | module system and CLI | process |
| service-core | `hashData`, `hashDelete`, `addChecksums`, `checksumsDiff`, `internalToExternalOpId` | checksum utils | protocol |
| service-core | `StreamingSyncRequest`, `StreamingSyncLine`, `Checkpoint`, `OplogEntry`, `BucketChecksum`, ... | protocol codecs/types (`util/protocol-types.ts`) | wire format |

### Server — `@powersync/service-sync-rules` 0.43.0 (`[svc] packages/sync-rules/src/index.ts`)

| Package | Export | Signature | Purpose |
|---|---|---|---|
| sync-rules | `SqlSyncRules.fromYaml` | `static fromYaml(yaml: string, options: SyncRulesOptions): SyncConfigWithErrors` (`SqlSyncRules.ts:76`) | parse YAML |
| sync-rules | `SyncConfig`, `SyncConfigWithErrors`, `HydratedSyncConfig` | `evaluateRow(options): EvaluatedRow[]`, `evaluateParameterRow(...)`, `getBucketParameterQuerier(...)` | evaluation |
| sync-rules | `REQUEST_FUNCTIONS`, `request_jwt`, `generateUserIdFunction`, `parameterFunctions` | `SqlParameterFunction` | `request.*` / `auth.*` functions |
| sync-rules | compiler exports (`compiler/compiler.js`), `PrecompiledSyncConfig`, `serializeSyncPlan`, `javaScriptExpressionEngine`, `sqliteExpressionEngine` | sync streams compiler | edition 3 |
| sync-rules | `BucketSource`, `BucketDescription`, `BucketParameterQuerier`, `ResolvedBucket`, `BucketPriority`, `TablePattern`, `StaticSchema`, `CompatibilityContext`, `CompatibilityEdition`, schema generators, SQL function tables, types | building blocks | rules engine |

### Server — other packages

| Package | Export | Signature | Purpose |
|---|---|---|---|
| service-rsocket-router | `ReactiveSocketRouter` | `class ReactiveSocketRouter<C>(options?: ReactiveSocketRouterOptions<C>)` | RSocket over WebSocket server |
| service-types | config codecs (`configFile`), `metric_types`, `event_types`, `internal_routes` | `client_auth: { jwks_uri, jwks, supabase, supabase_jwt_secret, audience, jwks_reject_ip_ranges, block_local_jwks }` (`[svc] packages/types/src/config/PowerSyncConfig.ts:315-352`) | config schema |
| service-core-tests | `register.*`, `test_utils.*` | test suites and helpers (section 15) | storage conformance |

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

### Steal

1. **Rollback by re-resolution, not by inverse ops (section 7.5).** Mark every locally touched row (`ps_updated_rows`); when the authority has acknowledged the uploads, recompute each marked row from the authoritative log (latest op across buckets, or delete if none). This makes "discard", "server rewrote it" and "you lost access" one code path with no per-mutation undo bookkeeping. For syncmesh it maps directly onto "rebase pending optimistic events on the authority's accepted log".
2. **The apply gate (section 7.5b).** Never publish authority state while local writes are unacknowledged; keep downloading into the log, publish only when the queue is empty *and* a fence covering the uploads has been seen. This kills flicker (old server value briefly replacing the optimistic one). Persist the gate in the database (`ps_kv`), not memory.
3. **Fence ids that the client allocates and the authority stores monotonically with `max()` (section 7.6, requests mode).** Retries are free, stale requests learn the newer value, and the fence survives reconnects and user switches. Also steal `shouldAdvance`: re-force the replication marker for any fence still pending so a lost marker can't strand a waiter.
4. **Additive 32-bit bucket checksums with compaction-preserving MOVE/CLEAR (section 9).** Order-independent integrity per partition, cheap incremental verification, and the recovery story is "drop the partition and re-pull from 0". Directly usable for peer-to-peer partition reconciliation.
5. **Server withholds "complete" when a checkpoint is invalidated by compaction (section 9).** Better than shipping the invalidation to the client.
6. **Prepare/apply split for the client state machine (section 11).** Make control calls idempotent under storage retries by computing transitions without mutating memory, writing to disk, then applying infallibly.
7. **`token_expires_in` keepalives (section 3).** Server-driven expiry hints let the client prefetch credentials and reconnect cleanly; worth copying for any long-lived peer or relay session.
8. **Read authorization as SQL over replicated data plus an "unauthenticated parameter" lint (section 4).** Default deny, with a compiler warning for partitions selectable purely by client input.
9. **Priorities with partial completes, and a priority-0 escape hatch for append-only data (sections 8, 9).** Lets CRDT-ish append-only streams flow past the write gate.

### Avoid

1. **Rejection as app convention (sections 7.3-7.4).** No structured reject, no reason, no per-mutation outcome; "discard" is calling `complete()` on a failed item and the user learns of it only when the row silently reverts. syncmesh's model (reject = throw before `mesh.tx`, surfaced as a value) is strictly better; keep it.
2. **Head-of-line blocking forever on throw (section 7.7).** One poison write stops all uploads *and* (through the gate) all downloads except priority 0, with a fixed 5 s retry and no dead-letter. If syncmesh gates downloads on uploads, it needs a terminal "rejected" state per event so the queue can advance with a recorded outcome.
3. **No mutation ids / dedup (section 7.8).** At-least-once delivery pushed onto every backend. syncmesh events already carry ids; the authority should dedupe on them.
4. **Partial application of a client transaction (section 7.3).** The demos discard "the rest of the transaction" after earlier entries were applied. Batch acceptance must be atomic at the authority.
5. **Whole-row LWW toward the client (section 8).** The client throws away its version of a row wholesale; no field merge, no counters. Fine for a sidecar, wrong for P2P where peers must merge each other's edits before the authority speaks.
6. **Ambiguous disappearance (section 7.5).** A rejected insert and an accepted insert that sync rules don't route back look identical (row deleted). Distinguish "rejected" from "not visible to you".
7. **Star-only, authority-is-a-different-system topology (section 1).** The authority (backend DB) and the distributor (PowerSync) are separate, joined by a WAL-position fence. With no WAL in a P2P mesh this coupling does not transfer; the fence must be an authority-issued sequence over events.
8. **The `complete(writeCheckpoint)` quirk (section 7.6).** A supplied checkpoint is ignored precisely when the queue is empty; don't copy without understanding.

### Open questions

1. **What is the fence in a mesh (section 7.6)?** PowerSync's write checkpoint is "replicated LSN ≥ head read after commit". For syncmesh: is it the authority's accepted-event sequence number, and can a peer relaying the authority's log carry the fence to another peer that has not talked to the authority?
2. **Gate scope (section 7.5b).** PowerSync gates *all* downloads on *any* pending write. Should syncmesh gate per row/partition instead, so a pending write on one document doesn't freeze unrelated peer updates?
3. **Peer-originated state under the gate (sections 7.5, 8).** If a peer's unacknowledged event arrives over BLE, is it "server state" (applied) or "someone else's optimistic state" (kept separate until the authority confirms)? PowerSync has no third category.
4. **Checksums across peers (section 9).** Do peers exchange partition checksums to detect divergence before reaching the authority, and how does CLEAR-style compaction interact with a peer that holds an older prefix?
5. **Rejection notice delivery (section 7.4).** Who tells the originating device that its event was rejected when the rejection reaches it via a relay peer rather than the authority?
6. **Subscription TTLs (section 5).** Is a TTL'd, persisted interest set (PowerSync's stream subscriptions) the right model for which partitions a device carries for peers, and who pays storage for partitions held only to relay?
