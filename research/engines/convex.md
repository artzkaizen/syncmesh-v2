# Convex: engine dossier

Built from source. Every claim cites `prefix:path:line`. Paths are relative to the clone roots below.

| Prefix | Repo | Commit | Clone path |
|---|---|---|---|
| `backend:` | https://github.com/get-convex/convex-backend (Rust backend, sync worker, DB, system UDFs) | `588c89b23f669e9ab158848d1ecd53707dac09b8` | `/tmp/convex-backend-20261005` |
| `js:` | https://github.com/get-convex/convex-js (the `convex` npm package) | `dcfed02bcecfb54578a57ad2704f77534a3a0530` | `/tmp/convex-js-20261005` |
| `helpers:` | https://github.com/get-convex/convex-helpers | `4e07d44928c5b3c8d24891438d5def0ba9411da1` | `/tmp/convex-helpers-20261005` |
| `ba:` | https://github.com/get-convex/better-auth (`@convex-dev/better-auth` component) | `2f9fcf6c3966bb27d38b2b83e80a1e914ab2a3ee` | `/tmp/convex-better-auth-20261005` |
| `praxly:` | a real app (local, not public) | `6e65d1e6a0411bc040f7f0d42828b7df0ee67f38` | `/Users/jeffersonchukwuka/Developer/praxly-lms` |

**Package versions**
- Main package `convex`: **1.46.0** (`js:package.json:4`, `js:src/index.ts:1`).
- `convex-helpers`: 0.1.126 (`helpers:packages/convex-helpers/package.json:3`).
- `@convex-dev/better-auth`: 0.12.5 (`ba:package.json:9`).
- praxly pins `convex ^1.27.0`, `better-auth 1.3.27` and `@convex-dev/better-auth ^0.9.1` in its workspace catalog (`praxly:package.json:11-13`). So praxly runs an older Better Auth component than the clone.

**What Convex is, in brief.** Clients call named server functions, never the database directly.
- **Queries** are read-only, deterministic and reactive.
- **Mutations** are serializable OCC transactions that the server re-runs when they conflict.
- **Actions** are non-transactional side effects.

The client keeps a WebSocket "query set" open. The server tracks each query's read set (index key intervals) and re-runs a query when the write log overlaps that read set. It pushes a `Transition` that moves the client's whole query set from one `StateVersion` to the next, so every query in it reflects the same database timestamp.

---

## 1. Topology and roles

- **Star, client/server, single authority.** One deployment, the Rust backend, owns the database. Clients talk only to that deployment, and no client talks to another. The WebSocket URL is built as `${wsProtocol}://${origin}/api/${version}/sync` (`js:src/browser/sync/client.ts:339`). The backend serves it at `/api/sync` (`backend:crates/local_backend/src/router.rs:402`).
- **The server is authoritative for everything.**
  - Server code generates ids (§2).
  - The committer assigns commit timestamps (`backend:crates/database/src/committer.rs:911`).
  - Mutations run on the server inside a transaction (`backend:crates/application/src/application_function_runner/mod.rs:942-1148`).
  - The client only ever *predicts*, through optimistic updates (§6).
- **Server processes and components.**
  - HTTP and WebSocket front end: axum router (`backend:crates/local_backend/src/router.rs:384-431`).
  - One **SyncWorker per WebSocket** (`backend:crates/local_backend/src/subs/mod.rs:244-261`, `backend:crates/sync/src/worker.rs:244-282`). It owns the session's query set, identity, mutation queue and action futures.
  - The **Application / function runner** handles validation and the OCC retry loop (`backend:crates/application/src/application_function_runner/mod.rs:891-1149`). It runs JS in **V8 isolates** (`backend:crates/isolate`).
  - The **Database**: an in-memory snapshot manager, a single **Committer** task (`backend:crates/database/src/committer.rs:358`), an in-memory **write log** (`backend:crates/database/src/write_log.rs:561-566`) and **subscription managers** (`backend:crates/database/src/subscription.rs:358-380`).
  - **Persistence** is a pluggable SQL store: SQLite, Postgres or MySQL crates. The schema is in `backend:crates/sqlite/src/lib.rs:609-638`.
  - **Background workers**:
    - schema validation (`backend:crates/application/src/schema_worker/mod.rs:103`)
    - system table cleanup, including idempotency records (`backend:crates/application/src/system_table_cleanup/mod.rs:145-178`)
    - retention, scheduled functions, search and vector index workers.
- **Client processes.** One `BaseConvexClient` per `ConvexReactClient` or `ConvexClient`. Each holds:
  - one `WebSocketManager`
  - a `LocalSyncState` (the query set and auth)
  - a `RemoteQuerySet` (server results)
  - `OptimisticQueryResults`
  - a `RequestManager` (in-flight mutations and actions)
  - an `AuthenticationManager`

  The constructor builds them at `js:src/browser/sync/client.ts:341-385`. Nothing is shared across tabs; each tab has its own session (§11).
- **Components.** These are sandboxed sub-apps with their own tables, for example Better Auth. `defineApp().use(component)` mounts them: `praxly:packages/backend/convex/convex.config.ts:1-7`. Only admin or system identities can call component functions directly (`backend:crates/sync/src/worker.rs:581-596`, `backend:crates/udf/src/validation.rs:288-296`).

## 2. Data model and schema

- **Documents in tables.** The schema is a module-level default export:

  ```ts
  export default defineSchema({
    todos: defineTable({
      text: v.string(),
      completed: v.boolean(),
    }),
  });
  ```
  (`praxly:packages/backend/convex/schema.ts:4-9`)

  Signatures: `defineSchema(schema, options?)` (`js:src/server/schema.ts:1062-1070`). `defineTable(documentSchema)` takes either a validator or a record of validators (`js:src/server/schema.ts:675-718`).
- **Indexes.** `.index(...)`, `.searchIndex(...)` and `.vectorIndex(...)` are on `TableDefinition` (`js:src/server/schema.ts:267-523`). An index can be `staged` (`js:src/server/schema.ts:184`). Queries can only narrow by index range with `withIndex(name, q => ...)` (`js:src/server/query.ts:60-68`). `.filter` does not narrow the read set (§4, §5).
- **Types (`v.*`).** All of these are in `js:src/values/validator.ts`:
  - `v.id(table)` (151), `v.null()` (165), `v.number()` (177, float64), `v.int64()` (193), `v.commitTs()` (220), `v.boolean()` (227), `v.string()` (237), `v.bytes()` (246)
  - `v.literal()` (266), `v.array()` (285), `v.object()` (309), `v.record()` (332), `v.union()` (366)
  - `v.any()` (379), `v.optional()` (404), `v.nullable()` (426)
  - The `Value` union is exported from `js:src/values/index.ts:9-15`. Size and ordering helpers are `getConvexSize`, `getDocumentSize` and `compareValues` (`js:src/values/index.ts:50-51`).
- **`v.commitTs()` and `db.vars.commitTs` (new in this version).** A mutation can write a placeholder that becomes the transaction's commit timestamp at commit, "ordered by commit order" (`js:src/values/value.ts:89-127`, `js:src/server/database.ts:378-389`). The server resolves it after commit (`backend:crates/application/src/application_function_runner/mod.rs:1049-1056`, `backend:crates/database/src/committer.rs:925-933`). Reading the placeholder back inside the same mutation throws (`js:src/values/value.ts:102-114`).
- **Ids are generated on the server only.**
  - `TransactionIdGenerator` makes 16-byte internal ids: 14 bytes from a ChaCha12 RNG plus 2 bytes of day number (`backend:crates/database/src/transaction_id_generator.rs:20-56`).
  - The developer id is base32 of `[VInt(table_number)][16-byte internal id][fletcher16 footer ^ version]` (`backend:crates/value/src/id_v6.rs:1-10`, `:43`, `:71-89`).
  - `insert` takes `WithoutSystemFields<...>`, so the caller cannot choose `_id` (`js:src/server/database.ts:240-243`).
  - At commit, the committer checks that generated ids were never used before. It rejects recreating a deleted id with `DocumentDeleted` (`backend:crates/database/src/committer.rs:1599-1640`).
- **System fields** are `_id` and `_creationTime` (`js:src/server/system_fields.ts`, exported at `js:src/server/index.ts:157-164`).
- **Relationships** have no engine support. A field of type `v.id("table")` is a reference, and joins are written by hand in function code. convex-helpers ships `server/relationships.ts` with helpers (file listed in `helpers:packages/convex-helpers/server/`).
- **Schema evolution: server side.**
  - Schema states run Pending → Validated → Active, with Failed and Overwritten as exits (`backend:crates/common/src/bootstrap_model/schema_state.rs:7-37`).
  - On push, the **SchemaWorker walks every existing document** and checks it against the pending schema (`backend:crates/application/src/schema_worker/mod.rs:255-382`, check at `:330`).
  - While a schema is Pending, every write is also checked against it in the writing transaction. A violation marks the schema Failed (`backend:crates/application/src/schema_worker/mod.rs:239-250`).
  - After activation, every insert, patch or replace is enforced in the transaction (`backend:crates/database/src/transaction.rs:697-700`).
  - `schemaValidation: false` turns runtime checks off (`js:src/server/schema.ts:964-981`, default `true` at `:882-883`).
- **Schema evolution: client N+1 vs data N.** n/a in the usual sense. Clients hold no data replica; they only call functions by name with JSON args. A client built for different args gets `ArgumentValidationError` from the server arg validator (`backend:crates/udf/src/validation.rs:692-719`). Data migrations are user code, for example helpers' `makeMigration` (`helpers:packages/convex-helpers/server/migrations.ts:203`). **UNVERIFIED** for anything beyond that helper, such as the `@convex-dev/migrations` component, which was not cloned.

## 3. Identity and auth

- **Credential.** An OIDC or custom JWT, sent in the WebSocket `Authenticate` message. The wire form has `tokenType: "User" | "Admin" | "None"` and `baseVersion`:

  ```ts
  | { type: "Authenticate"; tokenType: "User"; value: string; baseVersion: IdentityVersion; }
  ```
  (`js:src/browser/sync/protocol.ts:180-192`; Rust side `backend:crates/convex/sync_types/src/types/json.rs:161-173`, `types/mod.rs:291-300`)

  Over HTTP the token goes in `Authorization: Bearer <jwt>`. Admin keys use `Authorization: Convex <key>` (`js:src/browser/http_client.ts:375-379`).
- **Who verifies, and when.**
  - The SyncWorker verifies on `Authenticate`. It calls `fetch_identity` → `api.authenticate` (`backend:crates/sync/src/worker.rs:857-865`, `:916-933`), then `modify_identity`, which bumps `IdentityVersion` and requires `base_version` to match (`backend:crates/sync/src/state.rs:257-268`).
  - `Application::authenticate` loads `AuthInfo` from the deployed `auth.config.ts` and calls `validate_id_token` (`backend:crates/application/src/lib.rs:3207-3264`).
  - Validation steps:
    1. Read `iss` and `aud` unverified to pick a provider. `iss` must match; `aud` must match when `applicationID` is set (`backend:crates/authentication/src/lib.rs:161-197`).
    2. For OIDC providers, discover the provider and verify with RS256 or EdDSA, requiring issuer and audience to match (`:202-271`).
    3. For `customJwt`, fetch the JWKS, which may be a `data:` URL (`:273-289`, `:399-417`).
  - **Re-checked on every mutation and action.** `revalidate_identity` (`backend:crates/sync/src/worker.rs:671`, `:781`, `:905-914`) fails with `TokenExpired` once the JWT expires (`backend:crates/sync/src/state.rs:282-306`).
- **Identity in functions.** `ctx.auth.getUserIdentity()` returns `UserIdentity | null` (`js:src/server/authentication.ts:227-236`). `tokenIdentifier` is `"{issuer}|{subject}"` (`backend:crates/convex/sync_types/src/types/mod.rs:216-221`).
- **Provider config shapes** (`js:src/server/authentication.ts:28-70`):

  ```ts
  | { applicationID: string; domain: string; }            // OIDC
  | { type: "customJwt"; applicationID?: string; issuer: string; jwks: string; algorithm: "RS256" | "ES256"; }
  ```
- **Token refresh (client).** `AuthenticationManager` (`js:src/browser/sync/authentication_manager.ts`):
  - Default flow: send the cached token, then immediately fetch a fresh one with `forceRefreshToken: true` once the server confirms. Afterwards, refetch `refreshTokenLeewaySeconds` (default 10, `js:src/browser/sync/client.ts:307-308`) before `exp`. The delay is computed from `exp - iat`, capped at 20 days (`authentication_manager.ts:8`, `:375-455`).
  - The server confirms a token by sending a Transition whose `identity` version advanced (`:188-233`).
  - On `AuthError` the client:
    1. stops the socket, "so that mutations don't retry with bad auth" (`:259-262`)
    2. force-refetches the token
    3. re-sends `Authenticate`
    4. restarts the socket

    It gives up after `MAX_TOKEN_CONFIRMATION_ATTEMPTS = 2` (`:10`, `:263-325`).
  - Server side: an expired identity during a mutation becomes `ErrorMetadata::unauthenticated`. The socket closes with `AuthError { authUpdateAttempted: false }`. A bad `Authenticate` gives `authUpdateAttempted: true` (`backend:crates/local_backend/src/subs/mod.rs:275-292`).
  - `expectAuth` pauses the socket until the first token arrives (`js:src/browser/sync/client.ts:139`, `:527-530`).
- **Better Auth integration: how the component issues JWTs.**
  - The `convex()` Better Auth plugin configures Better Auth's `jwt` plugin with:
    - `issuer: process.env.CONVEX_SITE_URL`
    - `audience: "convex"`
    - default expiry 15 min
    - a payload of the user fields plus `sessionId` and `iat`

    (`ba:src/plugins/convex/index.ts:177-207`)
  - It exposes `GET /convex/token`, gated by session middleware. That endpoint mints a JWT and also sets a JWT cookie (`ba:src/plugins/convex/index.ts:570-635`).
  - It also exposes `/convex/jwks` and `/convex/.well-known/openid-configuration` (`:377-397`).
  - The key algorithm is EdDSA for the OIDC-style provider. With `customJwt` it must be RS256 (`ba:src/plugins/convex/index.ts:33-39`).
- **Better Auth integration: how Convex verifies them.** Two `auth.config.ts` options:
  1. `getAuthConfigProvider()` returns `{ type: "customJwt", issuer: CONVEX_SITE_URL, applicationID: "convex", algorithm: "RS256", jwks }`. `jwks` is either the `/convex/jwks` URL or a static `data:` URL (`ba:src/auth-config.ts:49-82`).
  2. praxly uses the older OIDC `domain` form instead:

     ```ts
     export default {
       providers: [
         {
           domain: process.env.CONVEX_SITE_URL,
           applicationID: "convex",
         },
       ],
     };
     ```
     (`praxly:packages/backend/convex/auth.config.ts:1-8`)

     That path makes the backend run OIDC discovery against `${CONVEX_SITE_URL}/.well-known/openid-configuration` (`backend:crates/authentication/src/lib.rs:208-209`). `registerRoutes` provides that path by redirecting to the component's discovery doc (`ba:src/client/create-client.ts:405-418`).
- **Better Auth integration: wiring in praxly.**
  - Server:

    ```ts
    export const authComponent = createClient<DataModel>(components.betterAuth);
    ...
        database: authComponent.adapter(ctx),
        ...
        plugins: [convex()],
    ```
    (`praxly:packages/backend/convex/auth.ts:10-28`). Routes are registered with `authComponent.registerRoutes(http, createAuth);` (`praxly:packages/backend/convex/http.ts:6`).
  - Client: `createAuthClient({ plugins: [convexClient()] })` (`praxly:apps/web/src/lib/auth-client.ts:4-6`), then `<ConvexBetterAuthProvider authClient={authClient} client={context.convexClient}>` (`praxly:apps/web/src/routes/__root.tsx:76-79`).
  - The provider's `fetchAccessToken` returns the cached token unless `forceRefreshToken` is set. Otherwise it calls `authClient.convex.token()` (`ba:src/react/index.tsx:129-153`), and `ConvexProviderWithAuth` hands it to `client.setAuth` (`js:src/react/ConvexAuthState.tsx:87-101`, `:194`).
- **Revocation gap.** Convex only checks the JWT signature and expiry. `authComponent.getAuthUser` / `safeGetAuthUser` additionally looks up the Better Auth **session row by `identity.sessionId` with `expiresAt > now`**, then the user by `identity.subject` (`ba:src/client/create-client.ts:144-189`). So a revoked session is only rejected in functions that call this helper. Elsewhere the JWT stays valid until `exp`, which defaults to 15 minutes.
- **Device identity and keys.** None. The only per-client id is a random session UUID from `Math.random` (`js:src/browser/sync/session.ts:1-12`), made once per client object (`js:src/browser/sync/client.ts:385`) and never persisted.

## 4. Permissions

- **No built-in permission language.** Authorization is plain code inside each query or mutation. **Default is allow:** any public function can be called by anyone who can reach the deployment. praxly's `todos.create/toggle/deleteTodo` check no auth at all (`praxly:packages/backend/convex/todos.ts:8-40`). Its `withUser` wrapper exists but is never used (`praxly:packages/backend/convex/middlware.ts:11-34`; grep found no callers).
- **What the engine does enforce: function visibility.** Only `public` vs `internal` functions (`isPublic` / `isInternal` at `js:src/server/impl/registration_impl.ts:259`, `:320`). The backend's `check_visibility_access` rejects internal functions for non-admin callers. It returns the same "Could not find public function" error as a missing function, so internal names don't leak (`backend:crates/udf/src/validation.rs:268-317`, `:353-365`, `:462-467`). System (`_system/`) paths need an admin identity (`backend:crates/application/src/application_function_runner/mod.rs:932-934`).
- **Reusable building block: RLS in convex-helpers.** It wraps `ctx.db`:

  ```ts
  type Rule<Ctx, D> = (ctx: Ctx, doc: D) => Promise<boolean>;
  export type Rules<Ctx, DataModel extends GenericDataModel> = {
    [T in TableNamesInDataModel<DataModel>]?: {
      read?: Rule<Ctx, DocumentByName<DataModel, T>>;
      modify?: Rule<Ctx, DocumentByName<DataModel, T>>;
      insert?: Rule<Ctx, WithoutSystemFields<DocumentByName<DataModel, T>>>;
    };
  };
  ```
  (`helpers:packages/convex-helpers/server/rowLevelSecurity.ts:20-28`)

  Usage, from the helper's own test:

  ```ts
  const withRLS = async (ctx: { db: DatabaseWriter; auth: Auth }) => {
    const tokenIdentifier = (await ctx.auth.getUserIdentity())?.tokenIdentifier;
    if (!tokenIdentifier) throw new Error("Unauthenticated");
    return {
      ...ctx,
      db: wrapDatabaseWriter({ tokenIdentifier }, ctx.db, {
        notes: {
          read: async ({ tokenIdentifier }, doc) => {
            const author = await ctx.db.get("users", doc.userId);
            return tokenIdentifier === author?.tokenIdentifier;
          },
        },
      }),
    };
  };
  ...
  const mutationWithRLS = customMutation(
    mutation,
    customCtx((ctx) => withRLS(ctx)),
  );
  ```
  (`helpers:packages/convex-helpers/server/rowLevelSecurity.test.ts:41-55`, `:396-399`)
- **How RLS is evaluated: per row, after the read.**
  - `get` returns `null` when the read rule fails (`rowLevelSecurity.ts:247-261`).
  - `query` is `filter(this.db.query(tableName), d => this.predicate(...))` (`:263-269`). That is a post-filter: it does **not** rewrite the index range, so the scan, the read set and the subscription invalidation still cover every row read.
  - `insert` checks the `insert` rule against the new value (`:316-329`).
  - `patch`, `replace` and `delete` call `checkAuth`, which runs the read rule and then the `modify` rule on the **existing** document only (`:342-363`). **The new value of a patch is not checked**, so a writer can move a row out of its own scope or into someone else's.
- **Defaults and composition.** `defaultPolicy` is `"allow"` unless set (`:30-37`, `:209`, `:235`). Rules run on the unwrapped db, so they don't recurse (`:73-74`). Other building blocks are `customQuery` / `customMutation` / `customCtx` (`helpers:packages/convex-helpers/server/customFunctions.ts:173`, `:265`, `:353`) and `Triggers.wrapDB` (`helpers:packages/convex-helpers/server/triggers.ts:55-67`).
- **Read/write asymmetry.** Reads are filtered silently: rows vanish or `get` returns null. Writes throw `Error("write access not allowed")` / `"insert access not allowed"`, which becomes a failed `MutationResponse` (§7).
- **Rule context.** Whatever the wrapper passes in, usually `tokenIdentifier` or a loaded user doc, plus `ctx.db` and `ctx.auth`.

## 5. Reads and lookups

- **Query API** (`js:src/server/query.ts`):
  - `ctx.db.query(table).withIndex(name, q => q.eq(...).gt(...))` (60-68)
  - `.order("asc"|"desc")` (176), `.filter(...)` (198)
  - `.collect()` (246), `.take(n)` (255), `.first()` (262), `.unique()` (282)
  - `.paginate(opts)` (227-229)
  - Lookup by id: `ctx.db.get(table, id)` or `ctx.db.get(id)` (`js:src/server/database.ts:16-46`). Lookup by unique key: `withIndex(...).unique()`.
  - Joins are hand-written loops of `db.get`.
  - Search and vector indexes exist (`js:src/server/index.ts:152`, `:237-242`).
- **Live queries: what a subscription is.** A subscription is the query function's **read set**: a map from `TabletIndexName` to `IndexReads { fields, intervals: IntervalSet }`, plus search reads (`backend:crates/database/src/reads.rs:68-100`).
  - `db.get` records a singleton interval on the `by_id` index (`backend:crates/database/src/transaction.rs:1151-1175`).
  - An index range scan records `[start of range, last returned key]`. So `take(10)` only depends on the first 10 keys' interval (`backend:crates/database/src/query/index_range.rs:215-227`).
- **How changes reach a subscriber.**
  1. The committer appends every commit's index-key writes to the in-memory write log (`backend:crates/database/src/committer.rs:1146`).
  2. Subscription managers scan the log from `processed_ts+1` to `next_ts`. They match each index-key write against an interval map of all subscribers and invalidate the overlapping ones (`backend:crates/database/src/subscription.rs:492-546`).
  3. The SyncWorker wakes on `next_invalidated_query` and schedules an update (`backend:crates/sync/src/worker.rs:458-462`).
  4. `begin_update_queries` takes `latest_timestamp`. It extends still-valid subscriptions with `extend_validity(new_ts)` and **reruns only the invalidated queries, all at the same `new_ts`** (`backend:crates/sync/src/worker.rs:999-1062`, `:1095-1153`).
- **Granularity.** Invalidation is at index-key-interval level. The re-delivered value is the **whole query result**; there are no row diffs. `QueryUpdated { value }` replaces it (`backend:crates/convex/sync_types/src/types/mod.rs:306-323`). The server hashes result plus log lines and **sends nothing if unchanged** (`backend:crates/sync/src/state.rs:454-463`).
- **First delivery.** Subscribing sends `ModifyQuerySet { baseVersion, newVersion, modifications: [Add] }` (`js:src/browser/sync/local_state.ts:111-151`). The server answers with the next `Transition` containing `QueryUpdated` or `QueryFailed` (`backend:crates/sync/src/worker.rs:968-984`). Until then `useQuery` returns `undefined` (`js:src/react/client.ts:922-927`).
- **Consistent snapshot across queries.** Each Transition carries `startVersion` and `endVersion: StateVersion { querySet, identity, ts }` (`backend:crates/convex/sync_types/src/types/mod.rs:325-354`). The client refuses a transition whose `startVersion` doesn't equal its current version (`js:src/browser/sync/remote_query_set.ts:30-40`), applies all modifications, then sets the version to `endVersion` (`:86`). Every query in one transition was evaluated at the same `ts` (`ExecuteQueryTimestamp::At(new_ts)` at `backend:crates/sync/src/worker.rs:1150`). Optimistic layers are re-applied to the whole result map at once (`js:src/browser/sync/optimistic_updates_impl.ts:172-198`).
- **Identity preservation.** None. `jsonToConvex` builds fresh objects (`js:src/browser/sync/remote_query_set.ts:50`). Changed queries are found by reference comparison on the result object (`js:src/browser/sync/optimistic_updates_impl.ts:187-195`).
- **Pagination ("reactive, gapless").**
  - `paginate({ numItems, cursor, endCursor?, maximumRowsRead? })` returns `{ page, isDone, continueCursor, splitCursor?, pageStatus? }` (`js:src/server/pagination.ts:28-110`).
  - The server stores the page's end cursor in the **query journal**, `QueryJournal { end_cursor }` (`backend:crates/common/src/query_journal.rs:22-27`). A re-execution reuses `prev_journal.end_cursor` as the end bound, so the page keeps the same range as rows change (`backend:crates/isolate/src/environment/udf/async_syscall.rs:1993-1996`, `:2052-2060`).
  - Only one paginated query is allowed per function (`:2052-2059`). Pagination is not allowed inside components (`:1998-2004`).
  - Journals and cursors are encrypted by the key broker (`:1990`, `:2040-2042`; `backend:crates/application/src/lib.rs:1330-1331`). Journals ride on `QueryUpdated.journal` and are resent on reconnect as `Add.journal` (`js:src/browser/sync/local_state.ts:155-170`, `:299-306`).
  - When a page reads too much, the server returns `pageStatus: "SplitRecommended" | "SplitRequired"` with a `splitCursor`. The React hook then replaces the page with two subscriptions, `(cursor, splitCursor]` and `(splitCursor, continueCursor]` (`js:src/react/use_paginated_query.ts:56-90`, `:328-345`).
- **Partial replication.** The client holds only the results of the queries it is subscribed to: the query set is the "shape". There is no client-side database or replica.

## 6. Writes

- **API.** The server defines mutations:

  ```ts
  export const create = mutation({
    args: {
      text: v.string(),
    },
    handler: async (ctx, args) => {
      const newTodoId = await ctx.db.insert("todos", {
        text: args.text,
        completed: false,
      });
      return await ctx.db.get(newTodoId);
    },
  });
  ```
  (`praxly:packages/backend/convex/todos.ts:8-19`)

  - Writer methods: `insert(table, value): Promise<GenericId<T>>`, `patch(table, id, value): Promise<void>`, `replace(...)`, `delete(table, id)` (`js:src/server/database.ts:240-389`).
  - The ctx also carries `auth`, `storage`, `scheduler`, `runQuery` and `runMutation` (`js:src/server/registration.ts:79-142`; runtime at `js:src/server/impl/registration_impl.ts:56-69`).
- **Client call:** `const createTodo = useMutation(api.todos.create); await createTodo({ text });` (`praxly:apps/web/src/routes/todos.tsx:30`, `:40`).
- **Optimistic application.**

  ```ts
  withOptimisticUpdate<T extends OptimisticUpdate<FunctionArgs<Mutation>>>(
    optimisticUpdate: T & (ReturnType<T> extends Promise<any> ? "Optimistic update handlers must be synchronous" : {}),
  ): ReactMutation<Mutation>;
  ```
  (`js:src/react/client.ts:93-98`)

  - The update is a **function** `(localStore, args) => void`. It uses `localStore.getQuery / getAllQueries / setQuery` (`js:src/browser/sync/optimistic_updates.ts:16-106`).
  - It runs immediately against the current query results, and the change is published as a local transition (`js:src/browser/sync/client.ts:928-971`).
  - The function is **kept and replayed** on every later server transition until the mutation is reflected (§7).
  - A query that errors reads as `undefined` inside updates (`js:src/browser/sync/optimistic_updates_impl.ts:122-136`).
  - Pagination helpers include `insertAtTop`, `optimisticallyUpdateValueInPaginatedQuery` and others (`js:src/react/use_paginated_query.ts:618`, `:680`, `:729`, `:810`).
- **Transactions.** One mutation is one serializable transaction (§7). Nested `ctx.runMutation` is available (`js:src/server/impl/registration_impl.ts:67-68`). The client never batches several mutations into one; each one is its own message and transaction.
- **Id generation.** Server only (§2). An optimistic insert cannot know the final `_id`.
- **Return value.** A `Promise<FunctionReturnType<Mutation>>`. It resolves **only after the client has received a Transition whose timestamp is at least the mutation's commit ts** (§7), so the caller sees its own writes in every query by then. Over HTTP (`ConvexHttpClient.mutation`), mutations are queued and sent one after another by default (`skipQueue` opts out; `js:src/browser/http_client.ts:412-466`).

## 7. Backend ingest, rejection and rollback

### 7.1 Transport, endpoint, frame

- **WebSocket** `GET /api/sync`, upgraded (`backend:crates/local_backend/src/router.rs:402`, `backend:crates/local_backend/src/subs/mod.rs:424-473`). Frames are JSON text. Anything else, or invalid JSON, fails with `WSMessageInvalidJson` (`backend:crates/local_backend/src/subs/mod.rs:164-196`).
- The client always sends `Connect { sessionId, connectionCount, lastCloseReason, maxObservedTimestamp, clientTs }` first after open (`js:src/browser/sync/client.ts:421-429`).
- **Mutation frame:**

  ```ts
  export type MutationRequest = {
    type: "Mutation";
    requestId: RequestId;
    udfPath: string;
    args: JSONValue[];
    componentPath?: string | undefined;
  };
  ```
  (`js:src/browser/sync/protocol.ts:152-160`)

  - It is built with `args: [convexToJson(mutationArgs)]` and `requestId` from a per-client counter starting at 0 (`js:src/browser/sync/client.ts:923-980`, `:384`).
  - Rust: `ClientMessage::Mutation { request_id: SessionRequestSeqNumber(u32), udf_path, args: SerializedArgs(RawValue), component_path }` (`backend:crates/convex/sync_types/src/types/mod.rs:185-192`). JSON tag `type`, camelCase (`backend:crates/convex/sync_types/src/types/json.rs:189-240`).
- **HTTP alternative:** `POST /api/mutation` with body `{ path, format: "convex_encoded_json", args: [..] }` (`js:src/browser/http_client.ts:366-386`). It is handled by `execute_public_mutation(..., FunctionCaller::HttpApi, None, None)`. The `None` is the idempotency identifier, so **HTTP mutations are not idempotent** (`backend:crates/local_backend/src/public_api.rs:683-692`).

### 7.2 Exact validation and execution order (WebSocket path)

1. **Socket reader.** It parses the JSON into `ClientMessage` and pushes it onto an unbounded channel to the SyncWorker (`backend:crates/local_backend/src/subs/mod.rs:165-183`). The SyncWorker handles messages **one at a time** in `handle_message` (`backend:crates/sync/src/worker.rs:427-437`).
2. **Identity re-check.** `let identity = self.revalidate_identity().await?;` (`backend:crates/sync/src/worker.rs:671`). An expired JWT fails here with `ErrorMetadata::unauthenticated("TokenExpired")` (`backend:crates/sync/src/state.rs:298-303`). That kills the socket with an `AuthError` (step 7.4). The mutation is **not answered**; it stays in the client's in-flight map.
3. **Idempotency key.** `mutation_identifier = SessionRequestIdentifier { session_id, request_id }`, provided `Connect` set a session (`backend:crates/sync/src/worker.rs:672-676`).
4. **Serial queue.** The mutation future goes onto a bounded channel (`OPERATION_QUEUE_BUFFER_SIZE = 1000`) consumed by `.buffered(1)`: "Execute at most one operation at a time" (`backend:crates/sync/src/worker.rs:133-134`, `:358-359`). A full queue fails with `rate_limited("TooManyConcurrentMutations")` and kills the socket (`:758-771`). Each run is wrapped in a 60 s timeout (`:136`, `:701`).
5. **Component path.** A non-root `componentPath` requires an admin or system identity (`backend:crates/sync/src/worker.rs:720-722`, `:581-596`).
6. **API guard.** `execute_public_mutation` asserts the caller is `PublicOnly` (`backend:crates/application/src/api.rs:343-369`).
7. **`mutation_udf`.** It decides whether to redact logs and errors (`backend:crates/application/src/lib.rs:1350-1357`), then calls `retry_mutation` (`:1359-1370`).
8. **`_retry_mutation` loop** (`backend:crates/application/src/application_function_runner/mod.rs:922-1149`):
   1. A system path needs an admin identity (`:932-934`).
   2. Begin a transaction at a snapshot (`:951-954`).
   3. **Dedup:** `check_mutation_status` reads `_session_requests` by `(sessionId, requestId)`. If found, it **returns the stored result and the original commit ts without re-executing** (`:959-965`, `:2047-2077`). The read is on the index and lands in the read set, which "ensure[s] the request happens exactly once" (`backend:crates/model/src/session_requests/mod.rs:96-113`).
   4. `run_mutation_no_udf_log` first checks the deployment write-throughput limit (`mod.rs:1163`; `backend:crates/database/src/snapshot_manager.rs:767-789`, `rate_limited("TooManyWrites")`).
   5. `run_mutation_inner` → `ValidatedPathAndArgs::new_with_returns_validator` (`mod.rs:1208-1231`), in this order (`backend:crates/udf/src/validation.rs:490-730`):
      1. System-module branch: admin only (`:499-546`).
      2. `fail_while_not_running`: deployment disabled or paused → JsError (`:548-554`, `:132-160`).
      3. Resolve the export path and component (`:556-583`).
      4. `udf_version`: deployment npm version supported? (`:585-588`, `:380-413`).
      5. Module and function lookup → "Could not find public function for '…'" (`:590-599`, `:353-365`).
      6. Block `betterAuth/` paths on old SDKs (`:605-612`).
      7. Fetch the returns validator (`:614-618`).
      8. **Visibility check**: public vs internal; internal looks like "not found" to users (`:656-663`, `:268-317`).
      9. **UDF type check**: "Trying to execute X as Mutation, but it is defined as Query" (`:664-677`).
      10. Parse args (`:685-688`), **args size** (`:689-691`), then **args validator** `check_args` (`:692-696`). A failure becomes `JsError("ArgumentValidationError: …")` (`:715-719`).

      Any of these `JsError`s becomes a failed outcome **without running user code** (`mod.rs:1218-1231`).
   6. **Execute the JS handler** in V8 (`mod.rs:1234-1247`). Inside it, each write:
      - is checked against the schema (`backend:crates/database/src/transaction.rs:697-700`)
      - counts toward per-function limits `TooManyWrites` / `TooManyBytesWritten` (`backend:crates/database/src/writes.rs:291-310`), default 16,000 writes and 16 MiB (`backend:crates/common/src/knobs.rs:392-397`)
      - reads count toward `TooManyReads` (`backend:crates/database/src/reads.rs:461-474`)

      Schema errors surface as catchable JS errors. The dashboard's own UDF re-wraps them: "Rewrapping this error because it could be a schema validation error" (`backend:npm-packages/system-udfs/convex/_system/frontend/patchDocumentsFields.ts:35-38`). A JS throw is serialized, `ConvexError.data` included, by `invokeFunction` (`js:src/server/impl/registration_impl.ts:83-95`).
   7. Audit logs, then the **returns validator** is applied to the outcome (`mod.rs:1249-1267`).
   8. **Record idempotency inside the same transaction**, but only for successful outcomes (`mod.rs:1008-1011`, `:2080-2104`).
   9. If the UDF result is an error: drop the transaction (rolling back all writes) and return `MutationError { error, log_lines }` (`mod.rs:1016-1038`).
   10. **Commit** (`mod.rs:1044-1048`). The committer:
       - allocates the commit ts
       - checks OCC: does any write in `(validated_through, commit_ts]` in the write log or pending writes overlap this transaction's read set? (`backend:crates/database/src/committer.rs:905-922`, `:1025-1038`; overlap test at `backend:crates/database/src/reads.rs:166-221`)
       - checks generated ids for reuse (`committer.rs:1599-1640`)
       - writes to persistence
       - publishes to the write log
   11. Commit outcomes:
       - **A deterministic user error at commit** (`BadRequest`, `Conflict`, `PaginationLimit`, `Unauthenticated`, `Forbidden`; `backend:crates/errors/src/lib.rs:513-533`) → `MutationError` (`mod.rs:1058-1064`).
       - **OCC conflict:** back off between 100 ms and 2 s, `wait_for_write_ts(conflicting write)`, then **rerun the whole mutation in a fresh transaction**. Up to `UDF_EXECUTOR_OCC_MAX_RETRIES = 4` (`mod.rs:1066-1094`; `backend:crates/common/src/knobs.rs:315-324`).
       - **Retries exhausted, or a system error:** return `Err(e)` (`mod.rs:1096-1129`).
9. **Mapping in `mutation_udf`** (`backend:crates/application/src/lib.rs:1371-1400`):
   - `Ok(Ok)` → success with value, log lines and `ts`.
   - `Ok(Err(MutationError))` → redacted error.
   - `Err(e)` where `e.is_deterministic_user_error()` → converted into a normal failed result.
   - **Any other `Err`** (OCC exhausted, overloaded, internal) → `anyhow::bail!`.
10. **Response.** The SyncWorker builds `ServerMessage::MutationResponse { request_id, result, ts, log_lines }`. `ts` is `Some(commit_ts)` on success and `None` on failure (`backend:crates/sync/src/worker.rs:737-752`). It then **schedules a query update** (`:443-452`).

### 7.3 What rejects

| Trigger | Where | How it surfaces |
|---|---|---|
| Handler `throw new Error(...)` | user code | failed `MutationResponse`; message redacted in prod |
| `throw new ConvexError(data)` | user code (`js:src/values/errors.ts:5-14`) | failed `MutationResponse` with `errorData` (never redacted, `backend:crates/convex/sync_types/src/types/mod.rs:398-405`) |
| Arg validator mismatch, bad arg size | `backend:crates/udf/src/validation.rs:685-719` | failed response `ArgumentValidationError: …` |
| Unknown or internal function, wrong UDF type | `validation.rs:590-599`, `:656-677` | failed response "Could not find public function…" |
| Returns validator mismatch | `mod.rs:1262-1267` | failed response |
| Schema violation on write | `transaction.rs:697-700` | catchable JS error, else failed response |
| `TooManyWrites` / `TooManyBytesWritten` / `TooManyReads` (per function) | `writes.rs:291-310`, `reads.rs:461-474` | `pagination_limit`, a deterministic user error → failed response |
| RLS `throw new Error("write access not allowed")` | `helpers:…/rowLevelSecurity.ts:360-362` | failed response |
| `DocumentDeleted` id reuse, `NonexistentDocument` patch | `committer.rs:1635-1640`, `transaction.rs:681-687` | failed response |
| Deployment disabled or paused | `validation.rs:548-554` | failed response |
| Write throughput `TooManyWrites` (rate_limited) | `snapshot_manager.rs:767-789` | **retried in-loop** with backoff (`mod.rs:980-990`); then `Err` → socket close |
| OCC conflict | `committer.rs:914-922` | retried up to 4 times; then `Err` → **socket closed** with close code `Again` (`backend:crates/errors/src/lib.rs:682-689`) |
| Expired token | `state.rs:298-303` | socket closed with `AuthError`; mutation unanswered |
| `TooManyConcurrentMutations` (>1000 queued) | `worker.rs:758-771` | socket closed (`rate_limited`) |
| Deterministic error escaping the worker (`BaseVersionMismatch`, bad JSON) | `subs/mod.rs:293-297` | `FatalError`; the client **terminates for good** (`js:src/browser/sync/client.ts:504-507`) |

### 7.4 What the author sees

- **Error payload.** `ErrorPayload::Message(String)` or `ErrorData { message, data }` (`backend:crates/convex/sync_types/src/types/mod.rs:398-405`). The message is `"[Request ID: …] Server Error"`, plus the real error only when logs aren't blocked, i.e. not in prod (`backend:crates/application/src/redaction.rs:163-170`, `:108-118`).
- **Wire shape:**

  ```ts
  type MutationSuccess = { type: "MutationResponse"; requestId: RequestId; success: true; result: JSONValue; ts: TS; logLines: LogLines; };
  type MutationFailed  = { type: "MutationResponse"; requestId: RequestId; success: false; result: string; logLines: LogLines; errorData?: JSONValue; };
  ```
  (`js:src/browser/sync/protocol.ts:274-290`). `ts` is a u64 encoded as base64 little-endian (`backend:crates/convex/sync_types/src/types/json.rs:53-62`, `:610-640`).
- **On the client,** `mutation()` rejects with `ConvexError` (with `.data`) when `errorData` is present, otherwise with a plain `Error` (`js:src/browser/sync/client.ts:876-894`). Log lines are printed to the console for success and failure alike (`js:src/browser/sync/request_manager.ts:109-111`, `:126`). The promise is the only callback.
- **Socket-level failures never reject the promise.** The socket closes. If the server sent an `AuthError` first, the auth manager re-authenticates (`js:src/browser/sync/authentication_manager.ts:235-325`). Either way the client reconnects with backoff and **resends the mutation** (7.6).

### 7.5 How the client rolls back or rebases optimistic state

- **State.** `OptimisticQueryResults` keeps a list of `{ update, mutationId }` (`js:src/browser/sync/optimistic_updates_impl.ts:160-215`).
- **Every server Transition rebases.** `notifyOnQueryResultChanges` takes the fresh server results and calls `ingestQueryResultsFromServer(serverResults, completedRequestIds)` (`js:src/browser/sync/client.ts:566-616`). That:
  1. drops the updates of completed mutations
  2. resets to the server results
  3. **replays every remaining optimistic update in order** on top

  (`js:src/browser/sync/optimistic_updates_impl.ts:172-185`)
- **Success waits for a covering transition.**
  - On a successful `MutationResponse`, `RequestManager.onResponse` does *not* resolve. It marks the request `Completed` with the response `ts`: "We have to wait to resolve the request promise until after we transition past this timestamp so clients can read their own writes" (`js:src/browser/sync/request_manager.ts:156-165`).
  - On each Transition, `removeCompleted(remoteQuerySet.timestamp())` resolves and removes every `Completed` request with `ts <= transition ts` (`js:src/browser/sync/client.ts:467-476`, `js:src/browser/sync/request_manager.ts:168-191`).
  - Those ids are passed as `optimisticUpdatesToDrop` **in the same recompute**. The optimistic layer disappears in exactly the snapshot that first contains the real write, so there is no flicker.
  - The server guarantees such a transition exists: after a mutation it schedules an update (`backend:crates/sync/src/worker.rs:451`), and the update always moves to `latest_timestamp()`, which is at least the commit ts (`:1007`). An unchanged transition is still sent (`backend:crates/sync/src/state.rs:199-210`).
- **Failure drops the update immediately.** `onResponse` resolves the promise, deletes the request and returns `{requestId, result}` (`js:src/browser/sync/request_manager.ts:137-154`). The client then calls `notifyOnQueryResultChanges` with that id (`js:src/browser/sync/client.ts:478-494`), which removes the failed update and replays the rest.
- **Actions** have no optimistic updates and resolve as soon as their response arrives (`js:src/browser/sync/request_manager.ts:141-154`).

### 7.6 The client's queue after a rejection, a disconnect or a reconnect

- **No head-of-line blocking on a user error.** Each mutation is independent: a failed one resolves and is removed; the others go on. The server still runs them **serially per socket**, in arrival order (`buffered(1)`, `backend:crates/sync/src/worker.rs:359`).
- **While disconnected or paused,** `sendMessage` returns `false` (`js:src/browser/sync/web_socket_manager.ts:519-555`). The request is stored as `NotSent` (`js:src/browser/sync/request_manager.ts:46-66`). The optimistic update is applied anyway (`js:src/browser/sync/client.ts:928-971`).
- **On reconnect (`onOpen`)** the client:
  1. sends `Connect`
  2. **discards the RemoteQuerySet** (version back to `{0, 0, 0}`)
  3. re-sends `Authenticate` (baseVersion 0) and the full query set as one `ModifyQuerySet 0 → 1` with journals
  4. sends everything `requestManager.restart()` returns

  (`js:src/browser/sync/client.ts:421-445`; `js:src/browser/sync/local_state.ts:289-334`; `js:src/browser/sync/remote_query_set.ts:24`)
- **`restart()` re-sends every in-flight mutation, including ones already `Completed`.** The comment reads: "we still want to tell the backend to transition the client past the completed timestamp. This is safe since mutations are idempotent." In-flight **actions are failed** with "Connection lost while action was in flight" (`js:src/browser/sync/request_manager.ts:193-230`).
- The resend order is `Map` insertion order, which is `requestId` order. The server's `buffered(1)` keeps them in that order.
- **Server answers to a resend** come from `_session_requests`, with the original `ts` (step 8.3). The client ignores responses for requests already `Completed` or no longer tracked (`js:src/browser/sync/request_manager.ts:77-103`).
- **Messages are serialized per socket.** The worker processes `Authenticate` before later `Mutation` messages because `handle_message` is sequential (`backend:crates/sync/src/worker.rs:427-437`, `:857-865`). So the resent mutation runs under the refreshed identity.
- **A system error or OCC exhaustion retries without limit.** The worker error closes the socket (`backend:crates/local_backend/src/subs/mod.rs:269-326`). The client reconnects with backoff: 1 s doubling, capped at 16 s, ±50% jitter (`js:src/browser/sync/web_socket_manager.ts:870-883`). Then it **resends the same mutation**. Nothing counts retries per request. A "poison" mutation that always fails non-deterministically will loop as long as the page lives. The backoff counter only resets once all requests older than the restart have finished (`js:src/browser/sync/request_manager.ts:269-271`, `js:src/browser/sync/web_socket_manager.ts:470-475`).
- **Page reload loses the queue.** The queue and session id live only in memory. A `beforeunload` prompt fires while requests are `Requested` (`js:src/browser/sync/client.ts:397-415`, `js:src/browser/sync/request_manager.ts:248-255`).

### 7.7 Idempotency and dedup

- **Key:** `(sessionId, requestId)`. `sessionId` is a random UUID made once per client object (`js:src/browser/sync/client.ts:385`, `js:src/browser/sync/session.ts:1-12`). `requestId` is a u32 counter (`js:src/browser/sync/client.ts:925-926`).
- **Storage.** The system table `_session_requests` with index `by_session_id_and_request_id` (`backend:crates/model/src/session_requests/mod.rs:45-62`). Insertion is `record_session_request` (`:142-158`), **inside the mutation's own transaction**. So the result is stored iff the write commits, and two concurrent executions conflict through OCC on the index read.
- **Only successes are recorded** (`backend:crates/application/src/application_function_runner/mod.rs:2089`). A failed mutation re-sent after a lost response runs again and may succeed the second time.
- **Retention.** Rows are deleted after `MAX_SESSION_CLEANUP_DURATION_HOURS`, default 2 weeks: "after they are old enough that the client that created the mutation must be gone" (`backend:crates/application/src/system_table_cleanup/mod.rs:156-177`; `backend:crates/common/src/knobs.rs:900-911`).
- **Known gap.** A duplicate response can arrive after the client dropped the request. It is ignored (CX-1513 comment at `js:src/browser/sync/request_manager.ts:78-94`).
- **Linearizability guard.** `Connect.maxObservedTimestamp` is checked against the backend's latest ts. A client that has seen a newer ts, e.g. after a backend restore, gets an error instead of stale data (`backend:crates/sync/src/worker.rs:619-640`).
- **HTTP mutations have no idempotency** (7.1).

### 7.8 Writes made directly to the backend database, bypassing the engine

- **Dashboard edits** are ordinary system mutations, e.g. `mutationGeneric("WriteData")({ ... ctx.db.patch(...) ... })` (`backend:npm-packages/system-udfs/convex/_system/frontend/patchDocumentsFields.ts:5-38`). They go through the committer, are schema-checked, and **invalidate subscriptions** like any other write.
- **`npx convex import` (snapshot import)** writes through `database.execute_with_overloaded_and_ratelimited_retries(...)` transactions (`backend:crates/application/src/snapshot_import/mod.rs:1522-1544`). It writes into hidden tables and promotes them in `finalize_import` (`:1-25`). Appended rows go through the committer's write log, so subscribers see them. Whether swapping a hidden table into place invalidates every reader of the old table is **UNVERIFIED**, though the table mapping is itself transactional metadata.
- **Streaming import** (Airbyte, Fivetran) is served at `/api/streaming_import` (`backend:crates/local_backend/src/router.rs:390`). It commits normal transactions (`backend:crates/application/src/lib.rs:3734-3805`, `self.commit(tx, "airbyte_write_page")`), so subscriptions see it.
- **Raw SQL against the persistence store is not observed.** The write log and in-memory indexes are fed only by the committer (`backend:crates/database/src/committer.rs:1114-1146`). A row inserted with SQL into `documents`/`indexes` (`backend:crates/sqlite/src/lib.rs:609-638`) produces no invalidation and is not in the in-memory snapshot. What happens after a restart is **UNVERIFIED**.

## 8. Conflict resolution and merge

- **Server re-execution under serializable OCC.** There is no LWW and no CRDT.
  - The transaction's **read set** (index-key intervals) is checked against all writes committed after its begin ts (`backend:crates/database/src/committer.rs:1025-1038`, `backend:crates/database/src/reads.rs:166-221`).
  - On conflict the **whole mutation function reruns** on fresh data, up to 4 times (`backend:crates/application/src/application_function_runner/mod.rs:1066-1094`). The error names the table and document (`backend:crates/database/src/database.rs:2873-2954`).
  - Writes imply reads: `patch` reads the document first (`backend:crates/database/src/transaction.rs:681-687`).
- **Granularity.** Read set intervals over index keys. Concurrent writes to the same document conflict only if one transaction read what the other wrote, which includes its own pre-write read.
- **Counters, lists and text.** `patch(id, { n: doc.n + 1 })` is correct under re-execution. There are no CRDT counters, list types or text merge.
- **Client side.** Rebase by replaying optimistic update functions over each new server snapshot (§7.5). Optimistic state never merges into server state; it is discarded.
- **Determinism.** Re-execution is safe because UDFs are deterministic: a seeded RNG, no crypto RNG, and `performance.now()` frozen for queries (`backend:crates/isolate/src/environment/udf/mod.rs:275-292`).

## 9. Sync protocol

- **Format.** JSON over WebSocket. u64 values (timestamps) are base64 little-endian strings (`backend:crates/convex/sync_types/src/types/json.rs:42-62`; `js:src/browser/sync/protocol.ts:10-18`).
- **Client → server** (`backend:crates/convex/sync_types/src/types/mod.rs:171-206`; `js:src/browser/sync/protocol.ts:119-205`):
  - `Connect { sessionId, connectionCount, lastCloseReason, maxObservedTimestamp?, clientTs }`
  - `ModifyQuerySet { baseVersion, newVersion, modifications: (Add{queryId, udfPath, args, journal?, componentPath?} | Remove{queryId})[] }`
  - `Mutation` and `Action` `{ requestId, udfPath, args, componentPath? }`
  - `Authenticate { tokenType: Admin|User|None, value?, baseVersion }`
  - `Event { eventType, event }` (telemetry)
- **Server → client** (`backend:crates/convex/sync_types/src/types/mod.rs:342-387`; `js:src/browser/sync/protocol.ts:229-339`):
  - `Transition { startVersion, endVersion, modifications: (QueryUpdated{queryId, value, logLines, journal} | QueryFailed{queryId, errorMessage, logLines, errorData?, journal} | QueryRemoved{queryId})[], clientClockSkew?, serverTs? }`
  - `TransitionChunk { chunk, partNumber, totalParts, transitionId }`
  - `MutationResponse`, `ActionResponse`
  - `AuthError { error, baseVersion, authUpdateAttempted }`
  - `FatalError { error }`
  - `Ping`
- **Versions and cursors.** `StateVersion { querySet: u32, identity: u32, ts: Timestamp }`, totally ordered (`backend:crates/convex/sync_types/src/types/mod.rs:325-340`).
  - The server refuses to go backwards (`backend:crates/sync/src/state.rs:199-211`).
  - The client checks the start version on every transition (`js:src/browser/sync/remote_query_set.ts:30-40`).
  - `ModifyQuerySet` must chain `baseVersion == current`, or the server fails with `BaseVersionMismatch` (`backend:crates/sync/src/state.rs:223-243`).
  - The paginated-query journal is the only per-query cursor.
- **Catch-up vs live.** There is no separate catch-up phase. The first transition after `ModifyQuerySet` *is* the catch-up: full results at the latest ts. After that, only invalidated queries rerun.
- **Gaps and resumption.** **None.** Every new socket starts a new SyncWorker at `StateVersion::initial()`. The client resets its RemoteQuerySet and re-adds every query, so **every query reruns on each reconnect** (§7.6). A reconnect rate limiter can delay idle sockets after recoverable subscription failures (`backend:crates/sync/src/worker.rs:513-575`).
- **Backpressure.** At most `SYNC_MAX_SEND_TRANSITION_COUNT = 2` transitions are buffered; extra updates are coalesced (`backend:crates/sync/src/worker.rs:497-508`, `backend:crates/common/src/knobs.rs:1287-1288`). Transitions over 5 MB are chunked for clients ≥ 1.28.0 (`backend:crates/local_backend/src/subs/mod.rs:353-422`) and reassembled in order (`js:src/browser/sync/web_socket_manager.ts:300-345`).
- **Compaction and GC.**
  - The write log keeps 30–300 s, with a 50 MB soft cap (`backend:crates/common/src/knobs.rs:861-876`).
  - A subscription older than the log becomes `OutOfRetention` and its query is simply rerun (`backend:crates/database/src/write_log.rs:600-638`; retried at `backend:crates/sync/src/worker.rs:1035-1047`).
  - Old index entries are deleted after `INDEX_RETENTION_DELAY = 4 min` and old document revisions after `DOCUMENT_RETENTION_DELAY = 14 days` (`backend:crates/common/src/knobs.rs:682-710`).
  - `_session_requests` rows are deleted after 2 weeks (§7.7).
- **Partial sync.** The query set is the subscription. The server holds a read set per query; the client holds only results.

## 10. Storage

- **Client: in memory only.** The published client holds `Map`s:
  - RemoteQuerySet (`js:src/browser/sync/remote_query_set.ts:20-28`)
  - OptimisticQueryResults (`js:src/browser/sync/optimistic_updates_impl.ts:160-167`)
  - in-flight requests (`js:src/browser/sync/request_manager.ts:27-44`)

  A grep for `indexedDB|localStorage|sessionStorage|BroadcastChannel|SharedWorker|navigator.locks` under `js:src/browser` and `js:src/react` found **nothing**.
- **Experimental offline store in the backend monorepo.** `backend:npm-packages/local-store` (private, version `0.0.0`) is not part of the `convex` package.
  - Its `LocalPersistence` interface is `persistMutation` / `persistPages`, and the only implementation is `NoopLocalPersistence` (`backend:npm-packages/local-store/browser/localPersistence.ts:4-48`).
  - It uses Dexie for a multi-tab leader election, with a `pages` store keyed `[table+index+serializedLowerBound]` (`backend:npm-packages/local-store/browser/worker/election.ts:230-234`).
  - It detects "reflected" mutations through a stub query (`backend:npm-packages/local-store/server/resolvers.ts:131-139`).

  This shows the direction Convex is exploring; it does not ship.
- **Server.** Persistence is a revision log:
  - `documents(id, ts, table_id, json_value, deleted, prev_ts)`, PK `(ts, table_id, id)`
  - `indexes(index_id, ts, key, deleted, table_id, document_id)`, PK `(index_id, key, ts)`

  (`backend:crates/sqlite/src/lib.rs:609-638`)

  Both are **logs with MVCC timestamps**, trimmed by retention (§9). On top sit an in-memory snapshot manager and index cache, and the in-memory write log used for OCC and subscriptions (`backend:crates/database/src/write_log.rs:561-566`).

## 11. Offline and durability

- **Offline reads.** Queries already subscribed keep their last results; reconnect does not clear `OptimisticQueryResults` until the next transition (`js:src/browser/sync/client.ts:431-436`). New subscriptions stay `undefined` until online. Nothing survives a reload.
- **Offline writes.** Allowed in memory. The mutation is `NotSent`, its optimistic update is applied, and it is sent on reconnect (§7.6). It is lost on reload, tab close or crash. The only guard is the `beforeunload` warning (`js:src/browser/sync/client.ts:397-415`).
- **Restart recovery.** None on the client. Server commits are durable once the write batcher acknowledges them: "The batcher acking the write is the commit point" (`backend:crates/database/src/committer.rs:1040-1047`).
- **Multi-tab.** Each tab is an independent session with its own socket and queue. Optimistic state is not shared (no cross-tab primitives, §10).

## 12. Transports

- **WebSocket** (primary): `wss://<deployment>/api/<npm version>/sync` (`js:src/browser/sync/client.ts:324-339`).
  - The server sends a `Ping` after 15 s of silence (`backend:crates/sync/src/worker.rs:242`, `:480`) and drops a client after 120 s without inbound traffic (`backend:crates/local_backend/src/subs/mod.rs:97`, `:209-215`).
  - The client reconnects after 60 s without server messages (`js:src/browser/sync/web_socket_manager.ts:235-239`, `:557-569`).
- **HTTP**:
  - `POST /api/query`, `/api/query_at_ts`, `/api/query_ts`, `/api/mutation`, `/api/action` (`js:src/browser/http_client.ts:257`, `:322-323`, `:381`, `:505`)
  - HTTP actions under `/http/` (`backend:crates/local_backend/src/router.rs:417`)
  - file upload at `/api/storage/upload?token=…` (`backend:crates/file_storage/src/core.rs:97-107`; route `backend:crates/local_backend/src/router.rs:445-449`)
- **Reconnect and backoff** (`js:src/browser/sync/web_socket_manager.ts:114-149`, `:571-597`, `:870-883`):
  - Initial delay: 100 ms after a client-side close, 1 s for unknown server errors, 1 s or 3 s for named server errors.
  - Doubles per retry, capped at 16 s, ±50% jitter.
  - Resets once everything from before the restart has finished.
  - The browser `online` event triggers an immediate reconnect (`:265-286`).
  - Close codes `1000`, `1001` and `4040` are not treated as errors (`:11-19`, `:484-501`).
- **P2P, SSE, BLE, WebRTC:** none.

## 13. Presence, ephemeral state and blobs/files

- **Presence.** Not in the engine. The backend repo has a `shared-cursors` demo app (`backend:npm-packages/shared-cursors`), and a cron doc example mentions `api.presence.clear` (`js:src/server/cron.ts:312`). A presence *component* (`@convex-dev/presence`) is **UNVERIFIED**; it was not cloned. Ephemeral state otherwise goes in ordinary tables.
- **Files.** `ctx.storage` (`js:src/server/storage.ts`):
  - `getUrl(id)` (91), `getMetadata(id)` (120), `generateUploadUrl(): Promise<string>` (170), `delete(id)` (183), `store(blob)` in actions (203), `get(id): Promise<Blob | null>` (235)
  - Metadata lives in the `_storage` system table (`FileStorageId = GenericId<"_storage"> | StorageId`, `:20`).
  - Upload URLs carry a signed token from the key broker (`backend:crates/file_storage/src/core.rs:97-107`).

## 14. Errors, observability and devtools

- **Error types.**
  - `ConvexError<TData>` with `.data` (`js:src/values/errors.ts:5-14`).
  - Client wrapping: `ConvexError` when `errorData` is present, else `Error` with a "hybrid" stack trace (`js:src/browser/sync/client.ts:876-894`).
  - Server `ErrorMetadata` codes decide whether an error is retried or deterministic (`backend:crates/errors/src/lib.rs:513-533`), and which WebSocket close code is used (`:676-708`).
  - Prod redaction: `[Request ID: …] Server Error` (`backend:crates/application/src/redaction.rs:163-170`).
- **Log lines.** `console.log` output inside functions travels back in `logLines` on `QueryUpdated`, `QueryFailed`, `MutationResponse` and `ActionResponse`, and is printed in the browser console (`js:src/browser/sync/remote_query_set.ts:43-48`, `js:src/browser/sync/request_manager.ts:109-111`).
- **Connection telemetry.** `ConnectionState { hasInflightRequests, isWebSocketConnected, timeOfOldestInflightRequest, hasEverConnected, connectionCount, connectionRetries, inflightMutations, inflightActions }` (`js:src/browser/sync/client.ts:163-191`) and `useConvexConnectionState()` (`js:src/react/client.ts:1196`). `onServerDisconnectError` (experimental, `js:src/browser/sync/client.ts:111`). `reportDebugInfoToConvex` sends client marks as `Event` messages (`:1080-1093`).
- **Server.** Function logs and OCC logs with the conflicting table, document and write source (`backend:crates/application/src/application_function_runner/mod.rs:1080-1112`; `backend:crates/database/src/database.rs:2900-2920`). Optional read-set backtraces with `READ_SET_CAPTURE_BACKTRACES` (`backend:crates/database/src/reads.rs:62-66`). Audit logs (`mod.rs:1249-1256`). A dashboard (`backend:npm-packages/dashboard*`).

## 15. Testing

- **`convex-test`** is a separate in-process mock of the backend, not cloned. It is referenced as a devDependency (`helpers:package.json:56` → `"convex-test": "0.0.54"`; `ba:package.json:125`) and used like `const t = convexTest(schema, modules); await t.run(async (ctx) => …)` (`helpers:packages/convex-helpers/server/rowLevelSecurity.test.ts:1`, `:59-60`). Its fake timers and scheduler control are **UNVERIFIED**.
- **`ConvexTestingHelper`** in convex-helpers drives a **real local backend** through `ConvexClient` with the default local admin key. `withIdentity(identity)` uses `setAdminAuth` to act as a user (`helpers:packages/convex-helpers/testing.ts:26-75`).
- **convex-js internal helpers.** `withInMemoryWebSocket`, `encodeServerMessage`, `UpdateQueue` (`js:src/browser/sync/client_node_test_helpers.ts:19-127`). They are internal and not exported.
- **Backend.** SyncWorker unit tests (`backend:crates/sync/src/worker_tests.rs`). Isolate and database tests use a test runtime with pause points (`pause_client.wait("retry_mutation_loop_start")`, `backend:crates/application/src/application_function_runner/mod.rs:955-956`).

## 16. Public API catalog

Signatures are quoted as declared. Generics are trimmed where marked "…". Line numbers point at the declaration.

### `convex/browser` (`js:src/browser/index.ts:19-47`)

| Package | Export | Signature | Purpose |
|---|---|---|---|
| convex/browser | `BaseConvexClient` | `constructor(address: string, onTransition: (updatedQueries: QueryToken[]) => void, options?: BaseConvexClientOptions)` (`js:src/browser/sync/client.ts:293-297`) | low-level sync client |
| | `.subscribe` | `subscribe(name: string, args?: Record<string, Value>, options?: SubscribeOptions): { queryToken: QueryToken; unsubscribe: () => void }` (`:709-713`) | add a query to the query set |
| | `.mutation` | `async mutation(name: string, args?: Record<string, Value>, options?: MutationOptions): Promise<any>` (`:876-880`) | run a mutation |
| | `.action` | `async action(name: string, args?: Record<string, Value>): Promise<any>` (`:997`) | run an action |
| | `.setAuth` | `setAuth(fetchToken: AuthTokenFetcher, onChange: (isAuthenticated: boolean) => void, onRefreshChange?: (isRefreshing: boolean) => void)` (`:668-672`) | install a token fetcher |
| | `.clearAuth` / `.hasAuth` / `.getCurrentAuthClaims` | (`:690`, `:680`, `:642-644`) | auth state |
| | `.localQueryResult` / `.queryJournal` / `.connectionState` / `.subscribeToConnectionState` / `.addOnTransitionHandler` / `.close` | (`:742`, `:795`, `:810`, `:856`, `:633`, `:1044`) | inspection and lifecycle |
| | `BaseConvexClientOptions` (type) | `{ unsavedChangesWarning?, webSocketConstructor?, verbose?, logger?, reportDebugInfoToConvex?, onServerDisconnectError?, skipConvexDeploymentUrlCheck?, authRefreshTokenLeewaySeconds?, expectAuth?, initialAuthTokenReuse? }` (`:60-156`) | options |
| | `MutationOptions` (type) | `{ optimisticUpdate?: OptimisticUpdate<any> \| undefined }` (`:219-227`) | per-call options |
| | `SubscribeOptions`, `ConnectionState`, `AuthTokenFetcher`, `BaseConvexClientInterface` (types) | (`:198-212`, `:163-191`; `js:src/browser/sync/authentication_manager.ts:25-27`; `client.ts:1135`) | |
| | `AuthTokenFetcher` | `(args: { forceRefreshToken: boolean }) => Promise<string \| null \| undefined>` (`js:src/browser/sync/authentication_manager.ts:25-27`) | token callback |
| | `ConvexClient` | `constructor(address: string, options: ConvexClientOptions = {})` (`js:src/browser/simple_client.ts:122`) | simple non-React client |
| | `.onUpdate` | `onUpdate<Query …>(query: Query, args: FunctionArgs<Query>, callback: (result: FunctionReturnType<Query>) => unknown, onError?: (e: Error) => unknown): Unsubscribe<FunctionReturnType<Query>>` (`:188-198`) | subscribe |
| | `.mutation` | `async mutation<Mutation …>(mutation: Mutation, args: FunctionArgs<Mutation>, options?: MutationOptions): Promise<Awaited<FunctionReturnType<Mutation>>>` (`:499-507`) | |
| | `.action` / `.query` / `.setAuth` / `.close` / `.connectionState` | (`:520`, `:540`, `:404`, `:377`, `:576`) | |
| | `ConvexClientOptions` (type) | `BaseConvexClientOptions & {…}` (`:39`) | |
| | `ConvexHttpClient` | `constructor(address: string, options?: { skipConvexDeploymentUrlCheck?, logger?, auth?, fetch?, … })` (`js:src/browser/http_client.ts:100-106`) | stateless HTTP client |
| | `.mutation` | `async mutation<Mutation …>(mutation: Mutation, ...args: ArgsAndOptions<Mutation, HttpMutationOptions>): Promise<FunctionReturnType<Mutation>>` (`:453-460`) | HTTP mutation, queued by default |
| | `.query` / `.action` / `.setAuth` | (`:277`, `:480`, `:161`) | |
| | `HttpMutationOptions` (type) | `{ skipQueue: boolean }` (`:41-48`) | |
| | `OptimisticUpdate` (type) | `(localQueryStore: OptimisticLocalStore, args: Args) => void` (`js:src/browser/sync/optimistic_updates.ts:103-106`) | |
| | `OptimisticLocalStore` (type) | `getQuery`, `getAllQueries`, `setQuery` (`:16-87`) | |
| | `QueryToken`, `PaginatedQueryToken`, `QueryJournal`, `UserIdentityAttributes`, `FunctionResult`, `PaginationStatus` (types) | (`js:src/browser/index.ts:29-44`) | |
| | `convexQueryOptions` | `convexQueryOptions<Query …>(options: QueryOptions<Query>): QueryOptions<Query>` (`js:src/browser/query_options.ts:49-53`) | typed query descriptor |

### `convex/react` (`js:src/react/index.ts:66-100`)

| Package | Export | Signature | Purpose |
|---|---|---|---|
| convex/react | `ConvexReactClient` | `constructor(address: string, options?: ConvexReactClientOptions)` (`js:src/react/client.ts:346`) | React-aware client |
| | `.watchQuery` | `watchQuery<Query …>(query: Query, ...argsAndOptions: ArgsAndOptions<Query, WatchQueryOptions>): Watch<FunctionReturnType<Query>>` (`:497-504`) | |
| | `.mutation` | `mutation<Mutation …>(mutation: Mutation, ...argsAndOptions: ArgsAndOptions<Mutation, MutationOptions<FunctionArgs<Mutation>>>): Promise<FunctionReturnType<Mutation>>` (`:660-670`) | |
| | `.action` / `.query` / `.prewarmQuery` / `.setAuth` / `.clearAuth` / `.close` | (`:685-692`, `:709-716`, `:577-581`, `:440-444`, `:464`, `:779`) | |
| | `ConvexProvider` | `React.FC<{ client: ConvexReactClient; children?: React.ReactNode; }>` (`:842-845`) | context provider |
| | `useConvex` | `useConvex(): ConvexReactClient` (`:828`) | |
| | `useQuery` | `useQuery<Query …>(query: Query, ...args: OptionalRestArgsOrSkip<Query>): FunctionReturnType<Query> \| undefined` (`:922-927`) | live query |
| | `useQuery_experimental` | overloads (`:988-1000`) | object-form useQuery |
| | `useMutation` | `useMutation<Mutation …>(mutation: Mutation): ReactMutation<Mutation>` (`:1084-1088`) | |
| | `ReactMutation` (type) | `(...args: OptionalRestArgs<Mutation>): Promise<FunctionReturnType<Mutation>>; withOptimisticUpdate(...)` (`:59-99`) | |
| | `useAction` | `useAction<Action …>(action: Action): ReactAction<Action>` (`:1155-1159`) | |
| | `useConvexConnectionState` | `useConvexConnectionState(): ConnectionState` (`:1196`) | |
| | `usePaginatedQuery` | `usePaginatedQuery<Query extends PaginatedQueryReference>(query: Query, args: PaginatedQueryArgs<Query> \| "skip", options: { initialNumItems: number }): UsePaginatedQueryReturnType<Query>` (`js:src/react/use_paginated_query.ts:162-166`) | reactive pagination |
| | `usePaginatedQuery_experimental` | overloads (`js:src/react/use_paginated_query2.ts:137-173`) | |
| | `optimisticallyUpdateValueInPaginatedQuery`, `insertAtTop`, `insertAtBottomIfLoaded`, `insertAtPosition`, `resetPaginationId` | (`js:src/react/use_paginated_query.ts:618`, `:680`, `:729`, `:810`, `:485`) | optimistic helpers |
| | `useQueries` | `useQueries(queries: RequestForQueriesCompat): Record<string, any \| undefined \| Error>` (`js:src/react/use_queries.ts:62-64`) | many queries |
| | `usePreloadedQuery` | `usePreloadedQuery<Query …>(preloadedQuery: Preloaded<Query>): FunctionReturnType<Query>` (`js:src/react/hydration.tsx:42-44`) | SSR hydration |
| | `ConvexProviderWithAuth` | `({ children, client, useAuth }: { …; useAuth: () => { isLoading: boolean; isAuthenticated: boolean; fetchAccessToken: (args: { forceRefreshToken: boolean; }) => Promise<string \| null>; }; })` (`js:src/react/ConvexAuthState.tsx:87-101`) | auth bridge |
| | `useConvexAuth` | `useConvexAuth(): { isLoading: boolean; isAuthenticated: boolean; isRefreshing: boolean; }` (`:54-58`) | |
| | `Authenticated` / `Unauthenticated` / `AuthLoading` / `AuthRefreshing` | `({ children }: { children: ReactNode })` (`js:src/react/auth_helpers.tsx:10`, `:23`, `:37`, `:56`) | gates |
| | `convexQueryOptions`, `QueryOptions` | (`js:src/react/index.ts:99-100`) | |
| | `useSubscription` (internal) | (`js:src/react/index.ts:78-79`) | |

### `convex/server` (`js:src/server/index.ts`)

| Package | Export | Signature | Purpose |
|---|---|---|---|
| convex/server | `queryGeneric`, `mutationGeneric`, `actionGeneric`, `internalQueryGeneric`, `internalMutationGeneric`, `internalActionGeneric` | `export const mutationGeneric: MutationBuilder<any, "public">` (`js:src/server/impl/registration_impl.ts:243`; others at `:305`, `:408`, `:583`) | function builders (codegen re-exports them as `query` / `mutation` / …, `praxly:packages/backend/convex/_generated/server.d.ts:32-96`) |
| | `MutationBuilder` (type) | `{ <ArgsValidator, ReturnsValidator, …>(mutation: { args?: ArgsValidator; returns?: ReturnsValidator; handler: (ctx: GenericMutationCtx<DataModel>, ...args: OneOrZeroArgs) => ReturnValue } \| …) }` (`js:src/server/registration.ts:773-834`) | |
| | `GenericMutationCtx` / `GenericQueryCtx` / `GenericActionCtx` (types) | `{ db; auth; storage; scheduler; runQuery; runMutation; … }` (`js:src/server/registration.ts:79-142`) | |
| | `httpActionGeneric` | `(func: (ctx: GenericActionCtx<GenericDataModel>, request: Request) => Promise<Response>) => PublicHttpAction` (`js:src/server/impl/registration_impl.ts:741-744`) | HTTP endpoints |
| | `httpRouter` / `HttpRouter` | `export const httpRouter = () => new HttpRouter();` (`js:src/server/router.ts:47`); `route = (spec: RouteSpec) =>` (`:161`) | |
| | `defineSchema` | `defineSchema<Schema extends GenericSchema, StrictTableNameTypes extends boolean = true>(schema: Schema, options?: DefineSchemaOptions<StrictTableNameTypes>): SchemaDefinition<Schema, StrictTableNameTypes>` (`js:src/server/schema.ts:1062-1068`) | |
| | `defineTable` | `defineTable<DocumentSchema extends Record<string, GenericValidator>>(documentSchema: DocumentSchema): TableDefinition<VObject<…>>` (`:703-707`) | |
| | `docValidator` | (`js:src/server/index.ts:235`) | |
| | `GenericDatabaseReader` / `GenericDatabaseWriter` (types) | `get`, `query`, `normalizeId`, `insert`, `patch`, `replace`, `delete`, `vars.commitTs` (`js:src/server/database.ts:16-389`) | |
| | `insert` | `insert<TableName …>(table: TableName, value: WithoutSystemFields<DocumentByName<DataModel, TableName>>): Promise<GenericId<TableName>>` (`:240-243`) | |
| | `patch` | `patch<TableName …>(table: TableName, id: GenericId<NonUnion<TableName>>, value: PatchValue<DocumentByName<DataModel, TableName>>): Promise<void>` (`:271-275`) | |
| | `Query` / `OrderedQuery` / `QueryInitializer` (types) | `withIndex`, `order`, `filter`, `paginate`, `collect`, `take`, `first`, `unique` (`js:src/server/query.ts:60-282`) | |
| | `paginationOptsValidator`, `paginationResultValidator`, `PaginationResult`, `PaginationOptions`, `Cursor` | (`js:src/server/pagination.ts:21-192`) | |
| | `Auth` / `UserIdentity` / `AuthConfig` / `AuthProvider` (types) | `getUserIdentity(): Promise<UserIdentity \| null>` (`js:src/server/authentication.ts:227-236`) | |
| | `StorageReader` / `StorageWriter` / `StorageActionWriter` (types) | `generateUploadUrl(): Promise<string>` etc. (`js:src/server/storage.ts:77-245`) | |
| | `Scheduler` (type) | `runAfter(delayMs: number, functionReference: FuncRef, ...args): Promise<Id<"_scheduled_functions">>`; `runAt(timestamp: number \| Date, …)`; `cancel(id)` (`js:src/server/scheduler.ts:102-162`) | |
| | `cronJobs` | `export const cronJobs = () => new Crons();` (`js:src/server/cron.ts:198`) | |
| | `defineApp` / `defineComponent` / `componentsGeneric` / `createFunctionHandle` | `defineApp<Env …>(options?: { httpPrefix?: string; env?: Env; }): AppDefinition<Env>` (`js:src/server/components/index.ts:737-740`); `defineComponent(name: string, …)` (`:674-678`) | components |
| | `anyApi`, `getFunctionName`, `makeFunctionReference`, `filterApi` | (`js:src/server/index.ts:172-177`) | function references |
| | `log`, `getServiceToken`, `getServiceUrl` | (`:219`, `:106-110`) | |
| | data-model and registration types | `GenericDataModel`, `DocumentByName`, `FunctionReference`, `FunctionArgs`, `RegisteredMutation`, … (`:62-191`, `:222-234`) | |

### `convex/values` (`js:src/values/index.ts:9-51`)

| Package | Export | Signature | Purpose |
|---|---|---|---|
| convex/values | `v` | `v.id, v.null, v.number, v.int64, v.commitTs, v.boolean, v.string, v.bytes, v.literal, v.array, v.object, v.record, v.union, v.any, v.optional, v.nullable` (`js:src/values/validator.ts:151-426`) | validators |
| | `asObjectValidator`, `Infer` | (`js:src/values/index.ts:16`, `:48`) | |
| | `ConvexError` | `class ConvexError<TData extends Value> extends Error { data: TData; constructor(data: TData) }` (`js:src/values/errors.ts:5-14`) | typed app errors |
| | `convexToJson` / `jsonToConvex` | `convexToJson(value: Value): JSONValue` (`js:src/values/value.ts:488`); `jsonToConvex(value: JSONValue): Value` (`:233`) | wire codec |
| | `CommitTsPlaceholder` | class (`js:src/values/value.ts:98-118`) | commit-ts placeholder |
| | `compareValues`, `getConvexSize`, `getDocumentSize`, `Base64` | (`js:src/values/compare.ts:4`, `js:src/values/size.ts:40`, `:159`; `js:src/values/index.ts:46-47`) | |
| | `GenericId` (`Id`), `JSONValue`, `Value`, `NumericValue`, validator types `V*` | (`js:src/values/index.ts:10-45`) | |

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

**Steal**

- **§7.5 / §6: Resolve a write only when an authoritative snapshot covers it.** The mutation promise and the removal of its optimistic layer happen in the same recompute, once a transition with `ts >= commitTs` arrives (`js:src/browser/sync/request_manager.ts:156-191`, `js:src/browser/sync/client.ts:467-476`). In syncmesh, an outbox event is "settled" only when the device's authority cursor passes the event's accept ts. The optimistic overlay is dropped in that same step, so there is no flicker.
- **§7.5: Optimistic changes as replayable functions, not patches.** Keep the pending list and re-apply it in order over each new authoritative snapshot (`js:src/browser/sync/optimistic_updates_impl.ts:172-185`). This fits a peer world: when a peer delivers new accepted events, recompute the base and replay local pending ones.
- **§7.7: Idempotency recorded in the same transaction as the write.** `(sessionId, requestId)` goes into `_session_requests` inside the commit, the dedup read joins the OCC read set, and a duplicate gets the cached result with the original ts (`backend:crates/application/src/application_function_runner/mod.rs:959-1011`, `backend:crates/model/src/session_requests/mod.rs:96-158`). For syncmesh: an oRPC handler records `(deviceId, eventSeq) → outcome` in the same `mesh.tx` that applies the event. Relays and peers can then re-deliver freely.
- **§7.2 / §7.3: Two-class rejection.** Deterministic user errors become a value in the response (`ConvexError.data` is never redacted). Transient or system errors become a connection-level retry (`backend:crates/application/src/lib.rs:1371-1400`, `backend:crates/errors/src/lib.rs:513-533`). syncmesh: reject means throw before `mesh.tx` with structured data that is final; overload or conflict means retry.
- **§9: A versioned state triple checked on every frame.** `StateVersion { querySet, identity, ts }` with start/end checks (`js:src/browser/sync/remote_query_set.ts:30-40`), and identity changes versioned through the same channel (`backend:crates/sync/src/state.rs:257-268`). Cheap, catches protocol drift, and gives one consistent timestamp across all subscriptions.
- **§7.7: `maxObservedTimestamp` linearizability guard.** The server refuses a client that has seen a newer ts than it has (`backend:crates/sync/src/worker.rs:619-640`). In syncmesh, a device presents its highest authority cursor on connect, so a restored or rolled-back authority is detected instead of silently diverging.
- **§5 / §8: Read sets as index-key intervals,** used both for OCC and for invalidation, plus result-hash dedup so unchanged results aren't resent (`backend:crates/database/src/reads.rs:68-221`, `backend:crates/sync/src/state.rs:454-463`). Useful if the authority ever pushes query results rather than events.
- **§2: Commit-order timestamp as a writable placeholder** (`db.vars.commitTs` / `v.commitTs()`, `js:src/values/value.ts:89-127`). This is a clean way for an authority to stamp "accepted order" into rows during the same transaction.
- **§3: Pause sends during re-auth.** The socket is stopped while a new token is fetched, "so that mutations don't retry with bad auth" (`js:src/browser/sync/authentication_manager.ts:259-325`).

**Avoid**

- **§11 / §7.6 / §7.7: In-memory session and queue.** The session id is `Math.random` and never persisted (`js:src/browser/sync/session.ts:1-12`). A reload loses pending writes, and the 2-week idempotency window (`backend:crates/common/src/knobs.rs:904-911`) can't help because the key dies with the tab. syncmesh needs a durable outbox and a stable, keyed device identity.
- **§2 / §6: Server-only ids** (`backend:crates/database/src/transaction_id_generator.rs:20-56`, `js:src/server/database.ts:240-243`). Offline or peer-created rows need ids generated on the client (UUIDv7, for example) that the authority accepts.
- **§7.6: Unbounded retry of non-deterministic failures.** OCC exhaustion or an internal error closes the socket. The same mutation is resent forever with up to 16 s backoff and no per-request cap (`backend:crates/application/src/lib.rs:1399`, `backend:crates/local_backend/src/subs/mod.rs:269-326`, `js:src/browser/sync/request_manager.ts:193-230`). Failures are also not recorded, so a resend after a lost failure response re-executes (`mod.rs:2089`). syncmesh should record rejections too and give each event a terminal state.
- **§9: No resumption.** Every reconnect reruns every query from version 0 (`js:src/browser/sync/client.ts:431-441`). That suits a stable WebSocket, not intermittent BLE or LAN links. Keep cursors and resume from them.
- **§4: Default-allow, code-only permissions, post-filter RLS.**
  - The RLS `query` is a `filter`, so the scan and the read set stay wide (`helpers:packages/convex-helpers/server/rowLevelSecurity.ts:263-269`).
  - `patch` checks only the old document, not the new value (`:342-363`).
  - praxly's real functions are completely open (`praxly:packages/backend/convex/todos.ts:8-40`).

  syncmesh rules should check both pre- and post-image on the authority, with deny by default.
- **§7.1: Non-idempotent HTTP mutations** (`backend:crates/local_backend/src/public_api.rs:690`). Every transport into the authority should carry the same idempotency key.
- **§3: JWT revocation lag.** Convex checks only signature and `exp`. Session revocation is seen only where code calls `getAuthUser` (`ba:src/client/create-client.ts:144-181`), and the default token lives 15 minutes (`ba:src/plugins/convex/index.ts:177-178`).

**Open questions**

- **§7.6 / §8:** Convex serializes one session's mutations per socket (`buffered(1)`, `backend:crates/sync/src/worker.rs:359`). syncmesh events arrive from many devices through relays and out of causal order. What ordering does the authority promise per device, and how is head-of-line blocking avoided when one event is rejected?
- **§7.5:** Replaying optimistic functions needs the client to have the *query results* the function reads. In syncmesh the device holds a full local replica. Should pending events be replayed as reducers over the local DB (closer to Replicache), rather than as query-result patches?
- **§7.7:** How long must `(deviceId, seq)` dedup records live, given that devices can be offline far longer than Convex's 2 weeks?
- **§5 / §9:** Do peers need fine-grained read-set invalidation, or are coarse buckets enough given BLE bandwidth?
- **§10 / §11:** Watch `backend:npm-packages/local-store`. It is Convex's own unshipped attempt at persisted pages keyed by `[table+index+lowerBound]` with multi-tab leader election (`backend:npm-packages/local-store/browser/worker/election.ts:230-234`). Persistence is still a no-op (`backend:npm-packages/local-store/browser/localPersistence.ts:10-48`).
