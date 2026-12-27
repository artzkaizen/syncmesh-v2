# Zero — engine dossier

- **Engine:** Zero (Rocicorp)
- **Repo:** https://github.com/rocicorp/mono
- **Commit:** `89787f827fe27e451ff9f927e4096620cb8d5624` (2026-10-05)
- **Clone root:** `/tmp/zero-rocicorp-20261005` — every `path:line` below is relative to it unless absolute.
- **Main package:** `@rocicorp/zero` **1.11.0** (`packages/zero/package.json:3`). It is a facade that re-exports `zero-client`, `zero-server`, `zero-schema`, `zql`, `zero-protocol` and parts of `replicache` (`packages/zero/src/zero.ts:1-4`). The internal Replicache it embeds is `replicache` 15.2.1 (`packages/replicache/package.json:3`).
- **Usage references:** `apps/zbugs` (the Zero team's own bug tracker on current APIs). There is also a local `ztunes` at `/Users/jeffersonchukwuka/Developer/zero/ztunes`, pinned to an old `@rocicorp/zero` `0.22.2025070600` (`ztunes/package.json:17`), so read it only as a legacy example. `/Users/jeffersonchukwuka/Developer/zero/hello-zero` holds only an empty `docker/` directory.

Zero is the successor to Replicache. The client is literally a `ReplicacheImpl` (`packages/zero-client/src/client/zero.ts:711`) with a relational IVM layer on top. The push → lastMutationID → poke/rebase core is Replicache's (see `replicache.md`). Zero adds a stateful server cache (`zero-cache`) that replicates Postgres, runs the queries and sends diffs over a WebSocket.

---

## 1. Topology and roles

Star topology with three server roles and one authority, **Postgres**:

```
browser tabs (Zero client = ReplicacheImpl + ZQL IVM, IDB) ──WebSocket──► zero-cache ──logical replication── Postgres (authoritative)
                                                                   │
                                                                   └──HTTP POST /mutate, /query──► your API server ──SQL tx──► Postgres
```

- **Postgres is authoritative.** Upstream is `pg` by default; a hidden `custom` change-source type also exists (`packages/zero-cache/src/config/zero-config.ts:354-363`, `hidden: true // TODO: Unhide when ready to officially support`). The config description admits "In the future we will support other types of upstream besides PG" (`zero-config.ts:349-350`).
- **zero-cache** is a multi-process Node server (`packages/zero-cache/src/server/main.ts:68-200`):
  - a **change-streamer** (`CHANGE_STREAMER_URL`, `main.ts:131-141`). It consumes the Postgres logical replication stream (pgoutput, `services/change-source/pg/change-source.ts:70`; replication slot code in `services/change-source/pg/replication-slots.ts:36-84`) and keeps a change log in a "change db" (`zero-config.ts:766-773`);
  - a **replicator**, which writes a local **SQLite replica** (`replica.file` default `zero.db`, `zero-config.ts:109-116`; "This can be lost … zero-cache will have to re-replicate");
  - N **syncer** workers (`ZERO_NUM_SYNC_WORKERS`, `main.ts:71`, `:180-182`). Each runs a **view-syncer** (ZQL IVM pipelines over the SQLite replica), a **pusher** that forwards custom mutations to the API server, and optionally a **mutagen** for legacy CRUD mutations;
  - a **reaper** (CVR GC, `main.ts:145-151`) and an optional **mutator** worker (`main.ts:183-187`);
  - **CVR DB** (Postgres, `zero-config.ts:535-542`) holds the per-client-group "client view records".
- **Your API server** is authoritative for **write logic** and **read authorization**. It hosts `/mutate` (`handleMutateRequest`) and `/query` (`handleQueryRequest`); see zbugs `apps/zbugs/api/index.ts:152-226`.
- **Client:** one `Zero` instance per tab with its own WebSocket. Tabs in a browser profile share a Replicache **client group** (shared IndexedDB, see §11).

There is no peer-to-peer or relay mode. Clients never talk to each other.

## 2. Data model and schema

**Relational, typed tables declared in TypeScript** and mirroring Postgres tables:

```ts
// apps/zbugs/shared/schema.ts:42-56
const issue = table('issue')
  .columns({
    id: string(),
    shortID: number().optional(),
    title: string(),
    open: boolean(),
    modified: number(),
    ...
    visibility: enumeration<'internal' | 'public'>(),
  })
  .primaryKey('id');
```

- **Column types:** `string`, `number`, `boolean`, `json`, `enumeration` (`packages/zero-schema/src/builder/table-builder.ts:15-47`), plus `.optional()` (`:189`). `.from(serverName)` maps to a different upstream table or column name (`:69-79`, `:182`). `.unique(...)` only declares an existing upstream unique index: "Zero neither creates nor enforces the constraint" (`:113-124`).
- **Upstream type mapping:** `numeric` → number (`packages/zero-cache/src/types/pg-data-type.ts:18`), `timestamp`/`timestamptz` → **number** (epoch) (`:85-88`), `jsonb` → json (`:98`). `bytea` is commented out (unsupported, `:101`). Columns of unsupported types cannot sync (`services/view-syncer/client-schema.ts:85-90`).
- **Relationships:** `relationships(table, ({one, many}) => …)` with `sourceField`/`destField`/`destSchema`. Many-to-many is a two-hop `many(hop1, hop2)` through a junction table (`apps/zbugs/shared/schema.ts:149-171`).
- **IDs: the client generates them.** Zero has no id allocator. zbugs uses `nanoid()` (`apps/zbugs/src/components/emoji-panel.tsx:59`), and mutator args carry the `id` (`apps/zbugs/shared/mutators.ts:49-56`). The primary key must be backed by a non-null unique index upstream (`client-schema.ts:120-131`). A client `insert` of an existing key is a **silent no-op** on both sides: the client checks `if (!(await tx.has(key)))` (`packages/zero-client/src/client/crud-impl.ts:46`), and the server runs `ON CONFLICT (...) DO NOTHING` (`packages/zero-server/src/custom.ts:375-379`).
- **Internal client storage:** rows are Replicache KV entries keyed `e/<table>/<pk>`, with compound keys hashed (`packages/zero-client/src/client/keys.ts:10`, `:29-48`).
- **Schema evolution:**
  - The client sends its `clientSchema` on first connect (`zero.ts:1752-1767`). zero-cache checks that every client table, column and type exists in the replica with a matching type and a usable PK. Any mismatch throws `SchemaVersionNotSupported` (`client-schema.ts:16-141`).
  - The client handles that error by `disableClientGroup()` followed by `onUpdateNeeded` (default `location.reload()`) (`zero.ts:1634-1640`, `options.ts:224-235`).
  - The IDB database name and replicache `schemaVersion` embed `${PROTOCOL_VERSION}.${hash}` of the client schema (`zero.ts:656`, `:660`). A schema change therefore starts a **fresh local database**: old local data is abandoned, and pending mutations in the old client group are not carried over (`enableClientGroupForking: false`, `enableMutationRecovery: false`, `zero.ts:707-708`).
  - **A client on N+1 against a server on N** (the client has a column the server lacks) is rejected with `SchemaVersionNotSupported` and told to reload.
  - **A client on N against a server on N+1** (the server added a column) works. The client schema only has to be a subset.
  - So the rule is expand/contract: add upstream first, ship the client second, and remove from the client before dropping upstream.
  - Changing a column's type is a hard break.
  - Server migrations are plain Postgres DDL, handled by replication. Zero provides no migration tooling.

## 3. Identity and auth

- **Credential:** an opaque string `auth` (usually a JWT) plus a `userID` (`packages/zero-client/src/client/options.ts:41-69`).
- **Transport:** the token travels in the WebSocket `Sec-WebSocket-Protocol` header, together with an optional encoded `initConnection` (`zero.ts:2978-3013`, `encodeSecProtocols`). zero-cache decodes it in `packages/zero-cache/src/workers/connect-params.ts:71-87`. The header is capped at `maxHeaderLength = 1024 * 8` (`zero.ts:2938`); if it is too long, the token is sent alone (`:2996-2997`).
- **Who verifies:**
  - **Current model, opaque tokens:** zero-cache does not verify the token. It stores `{type:'opaque', raw}` (`packages/zero-cache/src/auth/auth.ts:103-112`) and forwards it as `Authorization: Bearer <raw>` on every `/mutate` and `/query` call (`packages/zero-cache/src/custom/fetch.ts:165-167`), along with an optional `X-Api-Key` (`:157-158`), cookies when `forwardCookies` is set (`:168-170`, config `zero-config.ts:275-284`), `Origin`, and allow-listed client and request headers (`zero-config.ts:285-320`). **Your API server verifies.** zbugs does `jwtVerify(authorization, JSON.parse(jwk))` (`apps/zbugs/api/index.ts:300-323`) and answers 401 on failure (`:139-145`).
  - **Legacy model, deprecated:** zero-cache verifies a JWT itself with `jwk`/`jwksUrl`/`secret` plus optional `issuer`/`audience` (`auth/jwt.ts:49-71`, config `zero-config.ts:150-195`). Everything there is marked `/** @deprecated */` (`auth.ts:13`, `jwt.ts:40,49`).
- **Binding the user to the client group:**
  - An authenticated connection must send a `userID` (`auth.ts:79-85`).
  - The token type cannot change mid-group (`auth.ts:94-101`).
  - When the API server returns a `userID` in its `MutateResponse` or `QueryResponse` (`process-mutations.ts:431-433`; `handleMutateRequest({userID: authData?.sub})` in zbugs `api/index.ts:181`), zero-cache checks that it matches the connection's claimed userID. It also **pins the client group to one user** (`services/view-syncer/connection-context-manager.ts:414-450`, "Client groups are pinned to a single userID").
- **Refresh:**
  - `zero.connection.connect({auth: newToken})` (`packages/zero-client/src/client/connection.ts:90-116`).
  - When the token changes while connected, the client sends `updateAuth` and the server bumps the connection "revision" and re-transforms queries without reconnecting (`options.ts:52-53`; `workers/syncer-ws-message-handler.ts:206-225`).
  - An HTTP 401 or 403 from `/mutate` or `/query` moves the client to the **`needs-auth`** state (`zero-client/src/client/error.ts:103-122`, `:153-158`). The run loop then pauses until the app calls `connect({auth})` (`zero.ts:2454-2468`).
  - zero-cache marks the connection failed on push auth errors (`services/mutagen/pusher.ts:539-548`).
  - Moving between logged-in and logged-out recreates the Zero instance (`options.ts:49-50`). Each userID gets its own IDB namespace (`options.ts:61-69`, `zero.ts:660`).
- **Better Auth integration**, legacy ztunes example on 0.22: Better Auth's `jwt()` plugin issues a 1-hour JWT (`ztunes/auth/auth.ts:20-35`). The token is put in a cookie and passed as `auth`. The push endpoint verifies it against Better Auth's JWKS:
  ```ts
  // /Users/jeffersonchukwuka/Developer/zero/ztunes/app/routes/api/zero/push.ts:56-61
  const set = await auth.api.getJwks();
  const jwks = jose.createLocalJWKSet(set);
  const {payload} = await jose.jwtVerify(token, jwks);
  ```
  Clerk and other providers: **UNVERIFIED** — nothing in the repo. The integration point is just "produce a bearer string and verify it in `/mutate` and `/query`".
- **Device identity:** none cryptographic. `clientID` is a random 18-character base32 string (`packages/replicache/src/persist/make-client-id.ts`), and `clientGroupID` is per browser profile and schema. Clients hold no keys.

## 4. Permissions

There are two generations.

**(a) Legacy declarative permissions — deprecated.** `definePermissions(schema, () => ({issue: {row: {select: [...], insert, update: {preMutation, postMutation}, delete}}}))` (`packages/zero-permissions/src/permissions.ts:102-108`). Rules are `(authData, eb) => Condition` written in ZQL's expression builder (`:47-54`). Building blocks are `ANYONE_CAN` and `NOBODY_CAN` (`:20-39`). Deployment uses `zero-deploy-permissions` (`packages/zero/package.json` bin).
- Reads: query rewrite. The read-authorizer ANDs the rule into the AST `where` and **defaults to deny** ("If there are no rules, we default to not allowing any rows to be selected", `packages/zero-cache/src/auth/read-authorizer.ts:69`).
- Writes: per-row `preMutation`/`postMutation` checks against the replica in the CRUD path (`services/mutagen/mutagen.ts:355-367`). A denied CRUD write **still bumps the LMID** ("Authorizer blocking a mutation is not an error but the correct result", `:390-400`) and is dropped silently.
- `insert`, `update` and `delete` rules are `@deprecated Use Mutators instead` (`permissions.ts:63-80`), and `definePermissions` is `@deprecated Use defineMutators and defineQueries` (`:100`). zbugs sets `enableLegacyMutators: false, enableLegacyQueries: false` (`apps/zbugs/shared/schema.ts:283-284`).

**(b) Current model: authorization is plain server code.**
- **Reads, through synced/custom queries.**
  - The client sends `{name, args}` for each query in `changeDesiredQueries`.
  - zero-cache POSTs them to your `/query` endpoint, which runs `handleQueryRequest`. That calls *your* query function with your server-side `ctx` and returns a ZQL **AST** (`packages/zero-server/src/queries/process-queries.ts:262-307`).
  - zero-cache then runs that AST, not the client's version.
  - Authorization is therefore **query rewrite in user code**:
    ```ts
    // apps/zbugs/shared/queries.ts:15-20
    export function applyIssuePermissions<TQuery extends IssueQuery>(q: TQuery, role: Role | undefined): TQuery {
      return role === 'crew' ? q : (q.where('visibility', 'public') as TQuery);
    }
    ```
  - The same `defineQuery` function also runs on the client with the client's `context`, which gives optimistic local results (`apps/zbugs/src/zero-init.tsx:23`).
  - zero-cache caches transforms for 5 s, keyed by auth, userID, cookies, headers, URL and query hash (`packages/zero-cache/src/custom-queries/transform-query.ts:61-80`).
  - A throwing query function becomes a per-query `{error: 'app'|'parse'}` (`process-queries.ts:271-285`) that reaches the client as a `transformError` message (`zero.ts:1455-1457`).
- **Writes, through custom mutators.** These are imperative checks inside the server mutator, for example `assertIsLoggedIn`, `assertIsCreatorOrAdmin` (`apps/zbugs/shared/auth.ts:24-60`, used at `shared/mutators.ts:98`, `:127`). Throwing rejects the write (§7).
- **Read/write asymmetry:**
  - Reads are filtered declaratively, by AST rewrite on the server.
  - Writes are validated imperatively, by re-executing the mutator on the server.
  - Writes always pass client-side, because the client runs the same mutator code with its own `ctx`. The server then decides.
- **Default:** for custom queries, whatever the function returns. There is no implicit filter, so the default is *allow what you return*. For legacy permissions, the default is deny.
- **Context variables:** `ctx` is whatever your server puts there; zbugs uses decoded JWT `{sub, role}` (`api/index.ts:177`, `:217`). Reusable rules are ordinary TS functions over `Query`.

## 5. Reads and lookups

- **Query API (ZQL)** on `Query` (`packages/zql/src/query/query.ts:312-495`):
  - `where` (`:373-410`), `whereExists` (`:412-445`), `related(name, sub => …)` for nested relations and joins (`:332-372`), `orderBy` (`:453`), `limit` (`:451`);
  - `start(row, {inclusive})` for cursor pagination (`:446`), `one()` (`:458`), `run()` (`:463`), `preload()` (`:468`), `materialize()` (`:477`).
- **Lookup by id or unique key:** `builder.user.where('id', userID).one()` (`apps/zbugs/shared/queries.ts:75-77`). A `{scalar: true}` subquery pinned on declared unique keys typechecks (`table-builder.ts:113-124`).
- **Named queries:** `defineQueries({ user: defineQuery(z.string(), ({args, ctx}) => …) })` (`apps/zbugs/shared/queries.ts:67-77`). On the client, `useQuery(queries.issueDetail({idField, id}), CACHE_NAV)` (`apps/zbugs/src/pages/issue/issue-page.tsx:88-91`).
- **Live queries:**
  - React `useQuery(query, {enabled, ttl})` returns `[data, details]` through `useSyncExternalStore` (`packages/zero-react/src/use-query.tsx:169-241`).
  - `details.type` is `'unknown' | 'cached' | 'complete' | 'error'` (`packages/zql/src/query/typed-view.ts:5`; `packages/zero-client/src/types/query-result.ts:3-11`).
  - First delivery is immediate, from local data, as `unknown`. The result becomes `complete` once the server has sent the query's rows, signalled by `gotQueriesPatch` in a poke (`packages/zero-protocol/src/poke.ts`, `pokePartBodySchema`).
  - `run({type:'complete'})` waits for the server (`zero.ts:1061-1066`).
- **How changes reach a subscriber:**
  1. A server poke is applied to Replicache (`zero.ts:890-905`).
  2. `ZeroRep.advance` → `ZeroContext.processChanges` pushes row diffs into in-memory IVM `MemorySource`s (`packages/zero-client/src/client/zero-rep.ts:113-115`).
  3. The IVM pipelines emit `Change`s, which are applied to views.
  - Granularity is per row.
  - **Identity is preserved:** `applyChange` "path-copies a new spine", and unchanged entries keep identity ("Returns new Entry on change, same Entry if unchanged", `packages/zql/src/ivm/view-apply-change.ts:126`, `:165`).
  - Updates to all views are batched into one `batchViewUpdates` call per transition (`options.ts:358-382`).
- **Partial replication:**
  - The server syncs the **union of rows needed by the client's active queries**. Queries are subscriptions with a TTL: default `5m`, max `10m`, preload default `none` (`packages/zql/src/query/ttl.ts:19-26`).
  - The CVR tracks which rows each query brought in and refcounts them (`services/view-syncer/cvr.ts`, `cvr-store.ts`).
  - The client holds those rows in IDB and in memory. On startup it loads **all** synced entity rows into the IVM sources (`zero-rep.ts:56-71`).
  - The client can run any ZQL query locally, but only over rows that some synced query brought down.
  - Queries are not de-registered while mutations are pending, so rebases still see their data (`mutation-tracker.ts:451-463`).

## 6. Writes

- **Define once, run on both sides:**
  ```ts
  // apps/zbugs/shared/mutators.ts:92-110
  export const mutators = defineMutators({
    issue: {
      create: defineMutator(createIssueArgsSchema, async ({tx, args, ctx: authData}) => {
        assertIsLoggedIn(authData);
        await tx.mutate.issue.insert({id, projectID, title, ..., creatorID: authData.sub, ...});
      }),
  ```
  `defineMutator(validator?, fn)` takes any Standard Schema validator (`packages/zql/src/mutate/mutator.ts:57-145`). The validator runs inside the wrapped `fn` (`mutator-registry.ts:292-300`), so it runs on the client (optimistic and rebase) and on the server.
- **Server overrides:** `defineMutators(base, overrides)` (`mutator-registry.ts:78-96`). zbugs replaces `created`/`modified` with server `Date.now()` and adds notifications on the server (`apps/zbugs/server/server-mutators.ts:25-80`).
- **Inside a mutator:** `tx.mutate.<table>.insert|upsert|update|delete(value)`. Reads go through `tx.run(builder.issue.where(...).one())` (`apps/zbugs/shared/mutators.ts:22`). `tx.location` is `'client'|'server'` and `tx.reason` is `'optimistic'|'rebase'|'authoritative'` (`packages/zql/src/mutate/custom.ts:21-29`, `:61-80`).
- **Calling a mutator:** `zero.mutate(mutators.issue.create(args))` (`zero.ts:806-824`). It throws synchronously if the mutator isn't registered (`:807-812`).
- **Return value:** `MutatorResult = {client: Promise<Details>, server: Promise<Details>}` (`packages/zero-client/src/client/custom.ts:68-71`).
  - Both promises **resolve** to `{type:'success'}` or `{type:'error', error:{type:'app', message, details} | {type:'zero', message}}` (`custom.ts:41-57`). They never reject, because `MutatorProxy.#normalizeResultPromise` maps rejections into values (`mutator-proxy.ts:202-210`).
- **Optimistic application:**
  - Replicache `#mutate` opens a DAG write, assigns the next per-client `mutationID`, runs the mutator against a forked IVM branch and commits a local commit (`packages/replicache/src/replicache-impl.ts:2008-2048`).
  - It then kicks the push loop (`:2061`).
  - If the mutator throws on its first local run, the commit is discarded and **nothing is queued**; the error goes to `.client` and `.server` (`:2049-2055`).
- **Transactions and batching:**
  - One mutator call is one transaction on each side.
  - `zero.mutateBatch` exists for legacy CRUD (`zero.ts:1279`, `:839-840`).
  - The client sends **one mutation per `push` message** (`zero.ts:2179-2210`). zero-cache coalesces queued pushes from the same `clientID:wsID:revision` into one HTTP batch (`pusher.ts:627-661`).
  - The server runs **one DB transaction per mutation** (`process-mutations.ts:639-670`).

## 7. Backend ingest, rejection and rollback

This is the path for custom mutators. Legacy CRUD goes through zero-cache's own "mutagen", covered at the end.

### 7.1 Transport and frames

1. Client → zero-cache: the WebSocket message `['push', {clientGroupID, mutations:[{type:'custom', id, clientID, name, args:[args], timestamp}], pushVersion:1, timestamp, requestID, traceparent?}]` (`zero.ts:2185-2210`; schema in `packages/zero-protocol/src/push.ts`, `pushBodySchema`). The client sends only mutations with `id > lastMutationIDsSent[clientID]` (`zero.ts:2167-2171`).
2. zero-cache `SyncerWsMessageHandler.handleMessage('push')` (`packages/zero-cache/src/workers/syncer-ws-message-handler.ts:85-135`):
   - `clientGroupID` must match the connection, or `fatal InvalidPush` (`:92-105`);
   - an empty push → ok (`:107-113`);
   - a custom mutation without `ZERO_MUTATE_URL` → `fatal InvalidPush` (`:118-131`);
   - otherwise `pusher.enqueuePush(...)`, answered immediately with `{type:'ok'}` (`:132-134`; `pusher.ts:103-115`).
3. `PushWorker.run` drains the queue and combines pushes per connection (`pusher.ts:339-360`). It then POSTs to the API server through `fetchFromAPIServer` (`pusher.ts:523-534`):
   - URL `ZERO_MUTATE_URL` (or the client's `mutateURL` if it matches the allow-list `URLPattern`, `custom/fetch.ts:138-152`), plus `?schema=<upstreamSchema>&appID=<id>` (`fetch.ts:191-193`);
   - headers as in §3;
   - **5xx is retried up to 4 attempts** with jittered backoff of at most 1 s (`fetch.ts:85`, `:227-234`, `:407-409`).
4. API server: your route calls `handleMutateRequest({dbProvider, handler, request|query+body, userID})` (`packages/zero-server/src/process-mutations.ts:198-457`):
   ```ts
   // apps/zbugs/api/index.ts:172-183
   const response = await handleMutateRequest({
     dbProvider,
     handler: (transact, _mutation) =>
       transact((tx, name, args) => {
         const mutator = mustGetMutator(mutators, name);
         return mutator.fn({tx, args, ctx: authData});
       }),
     query: request.query, body: request.body, userID: authData?.sub, logLevel: 'info',
   });
   ```
   `dbProvider` is a `ZQLDatabase` built by an adapter, e.g. `zeroPostgresJS(schema, sql)` (`apps/zbugs/server/db.ts:1-7`; `packages/zero-server/src/adapters/postgresjs.ts:122-132`). The older class API `new PushProcessor(db, ctx).process(mutators, request)` wraps the same function (`packages/zero-server/src/push-processor.ts:63-100`).

### 7.2 Exact validation order (`process-mutations.ts`)

1. Parse the JSON body. On failure → `PushFailed{origin:'server', reason:'parse', mutationIDs:[]}` (`:259-275`).
2. `v.parse(jsonBody, pushBodySchema)`. On failure → `PushFailed parse` (`:281-300`).
3. Parse the query params with `mutateParamsSchema` (`schema`, `appID`). On failure → `PushFailed parse` (`:302-323`).
4. `pushVersion !== 1` → `PushFailed unsupportedPushVersion` (`:325-334`).
5. For each mutation, **in order** (`:354-426`):
   - a. Internal `CLEANUP_RESULTS_MUTATION_NAME` → delete acknowledged result rows. No LMID change; errors are swallowed (`:356-378`, `:787-822`).
   - b. Call your `handler(transactProxy, m)`, wrapped by `applicationErrorWrapper`. Any non-engine throw is wrapped as `ApplicationError` (`:94-109`, `:395-397`). The handler has three phases (`:347-353`, `:385-392`):
     - **preTransaction**: your code before `transact()`;
     - **transactionPending**: inside `transact`;
     - **postCommit**: after `transact` resolves.
   - c. `transact` → `Transactor.transact` → `#transactImpl` (`:552-614`, `:631-684`). This opens a DB transaction and **first** runs `#checkAndIncrementLastMutationID` (`:644-648`), then your mutator (`:655`):
     ```sql
     -- packages/zero-server/src/zql-database.ts:69-76
     INSERT INTO <schema>.clients as current ("clientGroupID","clientID","lastMutationID")
       VALUES ($cg, $c, 1)
     ON CONFLICT ("clientGroupID","clientID")
       DO UPDATE SET "lastMutationID" = current."lastMutationID" + 1
     RETURNING "lastMutationID"
     ```
     The check is `received < lmid` → `MutationAlreadyProcessedError`, and `received > lmid` → `OutOfOrderMutation` (`process-mutations.ts:695-715`). The upsert row lock serializes concurrent pushes for the same client. The transaction runs at the adapter's default isolation: `pg.begin(...)` with no isolation level (`adapters/postgresjs.ts:43`), so Postgres's default READ COMMITTED. **UNVERIFIED** that no adapter raises it.

### 7.3 Can it reject? What triggers it?

Per-mutation outcomes (`MutationResponse.result`, `packages/zero-protocol/src/mutation.ts:118-147`):

| Trigger | What happens on the server | Result |
|---|---|---|
| Mutator (or validator, auth check, constraint violation) throws **inside** `transact` | Tx rolled back. **Retried once "without mutator"**: new tx that only bumps LMID and `writeMutationResult({error:'app', message, details})` into `<schema>.mutations` (`process-mutations.ts:600-611`, `:650-659`; `zql-database.ts:86-95`) | `{error:'app', message, details?}` — **mutation consumed, effects discarded** |
| Handler throws **before** `transact` | `persistPreTransactionFailure` → same LMID bump + error row (`:407-409`, `:616-629`) | `{error:'app'}` |
| Handler throws **after** `transact` resolved | Logged only, mutation stays committed (`:410-416`) | response says `app` error, but nothing persisted; client sees success via LMID |
| `received < lmid` (duplicate/replay) | Tx aborted (`MutationAlreadyProcessedError`, `packages/zero-cache/src/services/mutagen/error.ts`) | `{error:'alreadyProcessed'}` → client treats as **success** (`mutation-tracker.ts:365-368`) |
| `received > lmid` (gap) | `OutOfOrderMutation` propagates; **whole push stops** | `PushFailed{reason:'oooMutation', mutationIDs: unprocessed}` (`:435-456`) |
| Retry-without-mutator also fails, or the DB can't open a tx | `DatabaseTransactionError` propagates (`:590-598`, `:673-683`) | `PushFailed{reason:'database'|'internal', mutationIDs: unprocessed}` |
| HTTP non-2xx from API server (after 4 tries for 5xx) | zero-cache builds `PushFailed{origin:'zeroCache', reason:'http', status, bodyPreview}` (`fetch.ts:220-252`, `pusher.ts:603-609`) | 401/403 → connection invalidated (`pusher.ts:539-548`) |

Your code chooses the error shape by throwing `new ApplicationError(message, {details})` (`packages/zero-protocol/src/application-error.ts`). zbugs throws its own `MutationError` subclass (`apps/zbugs/shared/mutators.ts:24`).

### 7.4 What the author sees

- **The success path is never sent as a response.** zero-cache does not forward per-mutation successes; no server code sends the downstream `pushResponse` message (grep shows only the schema, `packages/zero-protocol/src/down.ts:25`). Results arrive **through replication**:
  1. The `<schema>.clients.lastMutationID` bump and any `<schema>.mutations` error row commit in the same Postgres transaction (`process-mutations.ts:639-670`).
  2. Every client gets two internal CVR queries: `lmids`, over `clients`, and `mutationResults`, over `mutations` (`packages/zero-cache/src/services/view-syncer/cvr.ts:84-85`, `:241-275`).
  3. Those rows reach the client in a poke as `lastMutationIDChanges` and `mutationsPatch` (`packages/zero-protocol/src/poke.ts`, `pokePartBodySchema`).
  4. The client stores results under `m/<clientID>/<mutationID>` (`keys.ts:25-27`). `MutationTracker` watches that prefix (`mutation-tracker.ts:85-100`):
     - `{error:'app'}` → `.server` resolves to `{type:'error', error:{type:'app', message, details}}`;
     - `alreadyProcessed` → success (`:331-388`).
  5. Any outstanding mutation with `id <= lmid` resolves as success (`lmidAdvanced`, `:277-311`, called from `zero-poke-handler.ts:229-236`).
  6. The client then sends `['ackMutationResponses', {clientID, id}]` (`mutation-tracker.ts:182-187`). zero-cache turns that into a fire-and-forget cleanup mutation to your `/mutate`, which deletes `mutations` rows `<= id` (`pusher.ts:117-166`; `zql-database.ts:97-116`).
- **A whole-push failure fails the connection.** `#fanOutResponses` calls `downstream.fail(ProtocolError(PushFailed))` for each affected client (`pusher.ts:367-433`, `:613-618`). The client receives `['error', PushFailedBody]`, disconnects, and `getErrorConnectionTransition` maps `PushFailed` → **`ConnectionStatus.Error`** (`zero-client/src/client/error.ts:210-212`). The exception is 401/403, which maps to `needs-auth` (`:103-122`).
- **Connection failure masks results.** On `Error`, `Disconnected` or `Closed`, `MutatorProxy` resolves every outstanding `.server` promise as `{type:'error', error:{type:'zero'}}`, via `rejectAllOutstandingMutations` (`mutator-proxy.ts:85-96`; `mutation-tracker.ts:139-148`). **This does not mean the mutation failed.** It stays pending, may still apply later, and the late real result is ignored ("Mutation already resolved or rejected … ignore late reject", `mutation-tracker.ts:351-357`). `.server` is therefore not a reliable verdict across disconnects.

### 7.5 Client rollback and rebase

There is no explicit "undo". The authoritative snapshot replaces the optimistic state:

1. The poke applies the server's rows as a new **sync head** snapshot on top of the last base snapshot (`packages/replicache/src/sync/pull.ts:203-302`).
2. `maybeEndPull` collects local commits with `mutationID > syncHead.lastMutationIDs[client]` (`pull.ts:356-382`) and **replays only those** with `reason:'rebase'` (`replicache-impl.ts:979-1036`).
3. A rejected mutation has `id <= lmid` (the server bumped the LMID in its error-mode transaction), so it is **not replayed**. Its optimistic effects vanish, and the server rows (without its effects) take their place. The IVM sees the diff `oldMainHead → newMainHead` (`replicache-impl.ts:1000-1003`).
4. If a mutator throws **during rebase** (for example, a precondition that is no longer true), only its local prediction is dropped. "The mutation is still pending and is still sent to the server, which decides" (`packages/replicache/src/db/rebase.ts:118-141`). Each replayed mutation runs on its own IVM fork, so a throw discards its IVM writes too (`rebase.ts:105-116`).
5. A rebase of an unknown mutator name becomes a no-op stub with `lc.error` (`rebase.ts:56-72`).

### 7.6 The queue after a rejection

- **App error:** the mutation is consumed (LMID advanced). The queue **advances**, and the next mutations proceed in the same push (`process-mutations.ts:402-425`).
- **`alreadyProcessed`:** skipped, and the queue advances.
- **`OutOfOrderMutation`, DB error, HTTP error or internal error:**
  - processing **stops** at that mutation (`:403-405`, `:435-456`); the client goes to `Error`;
  - **the run loop pauses** until the app calls `zero.connection.connect()` ("Run loop paused in error state", `zero.ts:2470-2485`);
  - pending mutations stay in IDB. On reconnect the client clears `lastMutationIDsSent` (`zero.ts:1723`, `:2047`) and re-pushes everything (`zero.ts:1909-1911`);
  - so a **permanently failing transaction blocks the client queue until a human or the app calls `connect()`**, and then it fails again. The error-mode retry exists precisely to turn "mutator threw" into a consumable app error rather than a block.
- **Offline for more than 60 s:**
  - `ConnectionManager` moves `Connecting` → **`Disconnected`** after `disconnectTimeoutMs` (default 60 s, `zero.ts:282`, `connection-manager.ts:550-565`, `ClientErrorKind.Offline`);
  - **new mutations are refused outright**: no local apply and no queueing (`MutatorProxy.wrapCustomMutator` returns the cached rejection, `mutator-proxy.ts:114-124`);
  - the run loop keeps trying to reconnect every `RUN_LOOP_INTERVAL_MS = 5000` (`zero.ts:261`, `:2291`, `:2296-2380`);
  - a hidden tab is also disconnected after 5 min (`zero.ts:276`, `:2412-2431`).
  Only `cacheURL: null` (no server) keeps local writes allowed (`mutator-proxy.ts:75-83`).
- **Rate limiting** applies only to legacy CRUD (`mutagen.ts:136-141`). A `MutationRateLimited` error does not close the connection, and the client clears `lastMutationIDsSent` to resend (`zero.ts:1606-1610`).

### 7.7 Idempotency and dedup

- Mutation ids are sequential **per clientID**, assigned locally from the commit chain (`packages/replicache/src/db/commit.ts:62-71`).
- The server enforces exactly-once by `lastMutationID` in `<schema>.clients` (DDL `packages/zero-cache/src/services/change-source/pg/schema/shard.ts:131-140`), updated in the same transaction as the effects.
- Replays (`id < lmid`) return `alreadyProcessed` → success. This makes the 4× HTTP retry and the per-tab double-sending safe: "Each tab sends all mutations for the client group … N clients can send the same mutation concurrently" (`mutation-tracker.ts:341-350`).
- Result rows live in `<schema>.mutations` with PK `(clientGroupID, clientID, mutationID)` (`shard.ts:150-159`) until acknowledged.
- A client **ahead** of the server's CVR (for example, a dev server that lost state) gets `InvalidConnectionRequestBaseCookie`. The client then **drops its local database** and fires `onClientStateNotFound` (`zero.ts:1645-1662`; server check `view-syncer.ts:3903-3923`). Pending mutations are lost in this case.

### 7.8 Writes made directly to Postgres

These are first-class. Anything written to upstream Postgres (by other services, `psql`, triggers, or the API server's post-commit work) flows through logical replication → replica → IVM → pokes like any other change. There is no special path and no client attribution. zbugs writes directly with `sql\`INSERT INTO "issueNotifications" …\`` outside mutators (`apps/zbugs/api/index.ts:287-290`).

### 7.9 Legacy CRUD path (zero-cache "mutagen", deprecated)

- zero-cache itself runs the SQL in a `SERIALIZABLE` transaction with up to 10 serialization retries (`services/mutagen/mutagen.ts:182-330`).
- It checks permissions (`:355-388`) and bumps the LMID with a `ProtocolError InvalidPush` on a gap (`:463-495`).
- Its "error mode" retry policy is explained at length in `:213-250`: any failure is retried once with only the LMID bump, and the error is returned as `MutationFailed`.
- This path cannot run with opaque auth (`syncer-ws-message-handler.ts:151-157`).

## 8. Conflict resolution and merge

- **Server re-execution plus client rebase.** The same mutator code runs again on the server against current Postgres state. Whatever it writes wins.
- Granularity: **row-level writes with column-level updates.**
  - `update` only sets the columns provided (server: `UPDATE … SET <given cols> WHERE pk`, `packages/zero-server/src/custom.ts:418-442`; client: field merge, `crud-impl.ts:81-110`).
  - Two concurrent updates to different columns of one row both survive. On the same column, the last committed write wins (LWW by commit order).
- **No CRDTs.** Counters, lists and text have no merge types. A counter is read-modify-write inside the server mutator: `tx.run(...)` then `update`, at READ COMMITTED (`postgresjs.ts:43`). Lost updates are therefore possible unless the app locks or uses SQL increments through the wrapped transaction. **UNVERIFIED** whether any helper exposes `SELECT … FOR UPDATE`.
- Mutators can tell where they run: `tx.location` / `tx.reason` (`zql/src/mutate/custom.ts:28-29`), for example `addedAt: tx.location === 'client' ? addedAt : Date.now()` (`ztunes/zero/mutators.ts:16-18`).

## 9. Sync protocol

- **Transport:** one WebSocket per client. Text frames carry JSON tuples `[type, body]`; binary frames carry poke chunks prefixed with byte `0x00` (`packages/zero-protocol/src/poke.ts:103-106`; client `zero.ts:1369-1383`).
- **Protocol version:** `PROTOCOL_VERSION = 53`, and the server accepts at least version 30 (`packages/zero-protocol/src/protocol-version.ts:63`, `:80`).
- **Upstream messages** (`packages/zero-protocol/src/up.ts`): `initConnection`, `ping`, `deleteClients`, `changeDesiredQueries`, `pull` (mutation recovery only), `updateAuth`, `push`, `closeConnection` (deprecated), `inspect`, `ackMutationResponses`.
- **Downstream messages** (`down.ts:19-31`): `connected`, `error`, `pong`, `pokeStart`, `pokePart`, `pokeEnd`, `pull`, `deleteClients`, `pushResponse` (legacy), `inspect`, `transformError`.
- **Poke structure:**
  - `pokeStart{pokeID, baseCookie, schemaVersions?, timestamp?}`;
  - parts `{lastMutationIDChanges?, desiredQueriesPatches?, gotQueriesPatch?, rowsPatch?, mutationsPatch?}`, where row ops are `put | update{id, merge, constrain} | del | clear` (`packages/zero-protocol/src/row-patch.ts`);
  - `pokeEnd{pokeID, cookie, cancel?}` (`poke.ts`).
  - Since protocol 52 the parts arrive as binary chunks whose concatenation decodes to `PokeParts` (`poke.ts:96-106`).
  - The client buffers parts and merges all pokes received in one `setTimeout(0)` tick into one Replicache poke, so intermediate states are skipped. setTimeout is used rather than rAF so background tabs still update (`packages/zero-client/src/client/zero-poke-handler.ts:51-58`, `:190-240`).
- **Cookies and versions:**
  - The CVR version is `{stateVersion: LexiVersion (replica watermark), configVersion?}` (`services/view-syncer/schema/types.ts:15-38`).
  - The client's cookie is the last `pokeEnd.cookie`, stored as the Replicache base-snapshot cookie.
  - A poke whose `baseCookie` doesn't match the local cookie throws "unexpected base cookie for poke" (`replicache-impl.ts:1349-1354`). The client clears its buffer and reconnects (`zero-poke-handler.ts:243-257`).
- **Catch-up versus live:**
  - On connect the client sends its `baseCookie` and current desired queries (`zero.ts:1726-1776`).
  - The server compares it with the CVR (`checkClientAndCVRVersions`, `view-syncer.ts:3903-3923`):
    - client behind → the server sends the diff since that version from CVR row records (`cvr-store.ts:709-761`, `catchupRowPatches`, `catchupConfigPatches`);
    - empty CVR but non-empty client → `ClientNotFound`, then reload;
    - client ahead → `InvalidConnectionRequestBaseCookie`, then drop the local DB.
  - Live mode: each replica version advance runs incremental IVM and produces pokes.
- **Compaction and GC:**
  - Queries expire by TTL after the last subscriber leaves (`ttl.ts`; `view-syncer.ts`, `expired()`).
  - Inactive CVRs are purged by `cvr-purger.ts` (`inactivityThresholdMs`, `:17-75`).
  - Client-side, clients inactive for 24 h are GC'd (`packages/replicache/src/persist/client-gc.ts:19`), as are client groups with no clients and no pending mutations (`client-group-gc.ts:43-46`).
  - `deleteClients` tells the server to drop them, and their mutation-result rows are bulk-deleted (`syncer-ws-message-handler.ts:226-238`, `pusher.ts:174-226`).
- **Partial-sync protocol:** `changeDesiredQueries{desiredQueriesPatch:[{op:'put', hash, name, args, ttl} | {op:'del'}]}`. Queries are identified by hash. The server replies with `gotQueriesPatch` once a query is hydrated.

## 10. Storage

- **Client:**
  - Replicache content-addressed DAG of commits over a B-tree, persisted to **IndexedDB** by default (`options.ts:322-335`, `kvStore: 'idb' | 'mem' | StoreProvider`).
  - It falls back to memory if IDB is missing (`zero.ts:564-572`).
  - React Native stores: `@rocicorp/zero/expo-sqlite`, `/op-sqlite`, `/sqlite` (`packages/zero/src/react-native.ts:7-32`).
  - What is persisted is **state plus the pending log**: a base snapshot (server rows, cookie, `lastMutationIDs`) and local commits on top, each holding `mutatorName`, `mutatorArgsJSON`, `mutationID` and `clientID` (`packages/replicache/src/db/commit.ts:257-266`).
  - Memory holds a "memdag" and full IVM `MemorySource`s of every synced row (`zero-rep.ts:56-71`).
  - Storage failures surface through `onStorageFailure`, and the instance continues in memory (`options.ts:263-291`).
- **Server:**
  - **Postgres upstream**: app tables plus shard tables `clients` and `mutations` (`shard.ts:131-159`).
  - **SQLite replica** per zero-cache node (`zero-config.ts:109-116`), optionally backed up with Litestream (`main.ts:163-165`).
  - **Change DB** (Postgres): a recent replication log so several view-syncers can share one slot (`zero-config.ts:766-773`).
  - **CVR DB** (Postgres): per client group, the clients, queries and row records with patch versions (`zero-config.ts:535-542`).

## 11. Offline and durability

- **Offline reads** work over local data: any ZQL query against rows synced earlier, with `resultType` `unknown`/`cached`.
- **Offline writes** have a **time limit**:
  - while `Connecting` (under `disconnectTimeoutMs`, default 60 s) mutations apply optimistically and queue in IDB;
  - once `Disconnected` (Offline, or a hidden tab after 5 min), **new mutations are rejected without local application** (`mutator-proxy.ts:74-124`, `zero.ts:282`, `:276`).
  - So Zero is **online-first with short outage tolerance**, not offline-first. The exception is `cacheURL: null`, which is local-only (`mutator-proxy.ts:75-83`).
- **Restart recovery:** pending commits persist in IDB (`replicache-impl.ts:1405-1440`, persist). On reload, `#runLoop` waits for the local replica (`zero.ts:2250-2283`), connects, and re-pushes (`zero.ts:1909-1911`).
- **Pending mutations are lost when:**
  - the schema hash changes (new IDB name, `zero.ts:656-660`);
  - the server says `ClientNotFound` or `InvalidConnectionRequestBaseCookie` (`zero.ts:1641-1662`);
  - the client group is GC'd.
  - Zero disables Replicache's mutation recovery (`enableMutationRecovery: false`, `zero.ts:708`).
- **Multi-tab:**
  - All tabs share one client group and one IDB "perdag". Each tab has its own clientID, memdag and **WebSocket**.
  - Tabs exchange state through periodic persist and refresh (`replicache-impl.ts:148-152`; `persist/refresh.ts`).
  - Active clients are tracked with `navigator.locks` plus a `BroadcastChannel` (`packages/zero-client/src/client/active-clients-manager.ts:47-60`).
  - Each tab pushes the whole group's pending mutations, and dedup is by LMID (`mutation-tracker.ts:341-350`).
  - There is no leader election and no SharedWorker. **UNVERIFIED** for anything beyond these files.

## 12. Transports

- **Client ↔ zero-cache:** WebSocket only.
  - Ping after `pingTimeoutMs` (default 5 s) of idle. Two missed intervals mean a dead socket (`options.ts:311-320`, `zero.ts:268`, `:2746`).
  - Reconnect uses a fixed 5 s interval (`RUN_LOOP_INTERVAL_MS`, `zero.ts:261`, `:2291`), widened or narrowed by server `Rebalance`/`Rehome`/`ServerOverloaded` backoff hints (`error.ts:124-134`, `zero.ts:2546-2560`).
  - Connect timeout is 10 s (`zero.ts:288`). Reconnects pause while the tab is hidden (`zero.ts:2296-2316`).
- **zero-cache ↔ API server:** HTTP POST, retried on 5xx (`fetch.ts`).
- **zero-cache ↔ Postgres:** logical replication plus SQL.
- No HTTP-only mode, no SSE, no P2P, BLE, WebRTC or LAN transport.

## 13. Presence, ephemeral state and blobs/files

- **Presence and ephemeral state: none.** A grep for presence, awareness or ephemeral in `zero-client`, `zero-cache` and `replicache` only finds `EphemeralID`, which is an internal mutation-tracking id (`mutation-tracker.ts:41-44`).
- **Blobs: none.** zbugs uploads images straight to S3 through presigned URLs created on its own server (`apps/zbugs/src/server/upload.ts:1-60`) and stores only the key or URL in a row.

## 14. Errors, observability and devtools

- **Error types:**
  - `ApplicationError` (app-thrown, with `details`) (`packages/zero-protocol/src/application-error.ts`);
  - `ProtocolError` with `ErrorKind` values `AuthInvalidated`, `ClientNotFound`, `InvalidConnectionRequest*`, `InvalidMessage`, `InvalidPush`, `PushFailed`, `MutationFailed`, `MutationRateLimited`, `Rebalance`, `Rehome`, `TransformFailed`, `Unauthorized`, `VersionNotSupported`, `SchemaVersionNotSupported`, `ServerOverloaded`, `Internal` (`error-kind-enum.ts`);
  - `ErrorReason`: `database | parse | oooMutation | unsupportedPushVersion | internal | http | timeout`;
  - `ErrorOrigin`: `client | server | zeroCache` (`error-reason-enum.ts`, `error-origin-enum.ts`);
  - `ClientError` kinds: `AbruptClose`, `CleanClose`, `ClientClosed`, `ConnectTimeout`, `Hidden`, `Internal`, `InvalidMessage`, `NoSocketOrigin`, `Offline`, `PingTimeout`, `PullTimeout`, `UnexpectedBaseCookie`, `UserDisconnect` (`client-error-kind-enum.ts`);
  - also `StorageFailureError` and `InputValidationError` (exported from `zero-client/src/mod.ts`).
- **Connection state:** `zero.connection.state.subscribe(...)` with states `initializing | connecting | connected | disconnected | needs-auth | error | closed` (`connection-status-enum.ts`). React has `useConnectionState`.
- **Inspector:** `zero.inspector` provides `metrics()`, `clients()`, `clientsWithQueries()`, `serverVersion()`, `analyzeQuery()`, `analyzeServerAST()` and `analyzeNamedQuery()` (`packages/zero-client/src/client/inspector/inspector.ts:73-145`). Per-query fields: name, args, got, ttl, rowCount, client and server ZQL, hydrate and update p50/p95 (`inspector/query.ts:21-45`).
- **CLIs:** `analyze-query`, `ast-to-zql`, `transform-query`, `zero-out` (`packages/zero/package.json` bin).
- **Telemetry:** OpenTelemetry metrics and traces in zero-cache (`getOrCreateCounter`, `pusher.ts:280-289`; `fetch.ts` API metrics `:530-536`), and W3C `traceparent` propagation from the client (`options.ts:185-207`). zero-cache HTTP debug endpoints: `statz`, `heapz`, `profz`, `plannerz` (`services/*.ts`).

## 15. Testing

- **Nothing test-specific is exported** in `@rocicorp/zero`'s `exports` (`packages/zero/package.json:34-121`).
- Usable knobs:
  - `kvStore: 'mem'` (`options.ts:335`);
  - `cacheURL: null` for local-only, where writes are allowed and no socket is opened (`zero.ts:2227-2235`, `mutator-proxy.ts:75-83`);
  - `@rocicorp/zero/zqlite`, which runs ZQL over SQLite (`packages/zqlite/src/mod.ts`);
  - `handleMutateRequest`, which takes `query` + `body` directly so it can be unit-tested without HTTP (`process-mutations.ts:162-167`).
- Internal-only helpers: `packages/zero-client/src/client/test-utils.ts`, `packages/zero-server/src/test/{schema,util}.ts`, `packages/replicache/src/test-util.ts`. There is **no fake zero-cache and no time control**. zbugs tests run against real Postgres (`apps/zbugs/vitest.config.pg-16.ts`).

## 16. Public API catalog

Type-only re-exports are grouped.

| package | export | signature (as declared) | purpose |
|---|---|---|---|
| `@rocicorp/zero` | `Zero` | `class Zero<S, MD, C> { constructor(options: ZeroOptions<S, MD, C>) }` (`zero.ts:367`, `:530`) | client instance |
| | `Zero#query` | `readonly query: ConditionalSchemaQuery<S>` | legacy builder |
| | `Zero#mutate` | `readonly mutate: ZeroMutate<S, MD, C>` = `(mr: MutateRequest) => MutatorResult` & table props (`zero.ts:358-365`, `:1258`) | run mutator |
| | `Zero#mutateBatch` | `readonly mutateBatch: BatchMutator<S>` (`:1279`) | legacy CRUD batch |
| | `Zero#run` / `preload` / `materialize` | `run(query, runOptions?): Promise<HumanReadable<TReturn>>`; `preload(query, options?)`; `materialize(query, options?): TypedView<…>` (`:1039-1138`) | one-shot / warm / live |
| | `Zero#connection` | `get connection(): Connection` → `{state: Source<ConnectionState>; connect(opts?: {auth: string}): Promise<void>}` (`connection.ts:90-116`) | connection state + reconnect/auth |
| | `Zero#inspector`, `close()`, `delete()`, `clientID`, `clientGroupID`, `userID`, `storageKey`, `context`, `online` (deprecated) | (`zero.ts:1297-1330`, `:2726`, `:2847`, `:2866`) | misc |
| | `ZeroOptions` | type (`options.ts:18-410`) | constructor options |
| | `createSchema`, `table`, `string`, `number`, `boolean`, `json`, `enumeration`, `relationships` | builder fns (`zero-schema/src/builder/*`) | schema |
| | `createBuilder` | `createBuilder(schema)` | ZQL root builder |
| | `defineMutator`, `defineMutators`, `defineMutatorWithType`, `defineMutatorsWithType`, `getMutator`, `mustGetMutator`, `isMutator*` | `defineMutator(validator?, fn: ({tx,args,ctx}) => Promise<void>)` (`zql/src/mutate/mutator.ts:57-145`) | mutators |
| | `defineQuery`, `defineQueries`, `defineQueryWithType`, `defineQueriesWithType`, `getQuery`, `mustGetQuery`, `syncedQuery`, `syncedQueryWithContext`, `withValidation` | (`zql/src/query/query-registry.ts`, `named.ts`) | named/synced queries |
| | `ApplicationError` | `new ApplicationError(message, {details?, cause?})` | app-level error with details |
| | `InputValidationError`, `StorageFailureError`, `IDBNotFoundError`, `TransactionClosedError` | classes | errors |
| | `ConnectionStatus`, `UpdateNeededReasonType` | enums | states |
| | `definePermissions`, `ANYONE_CAN`, `ANYONE_CAN_DO_ANYTHING`, `NOBODY_CAN` | deprecated (`zero-permissions/src/permissions.ts`) | legacy perms |
| | `escapeLike`, `dropAllDatabases`, `dropDatabase`, `makeIDBName`, `getDefaultPuller` | utils | |
| | `transformRequestMessageSchema`, `transformResponseMessageSchema` | valita schemas | /query wire |
| | types: `Schema`, `Row`, `Query`, `Transaction`, `ServerTransaction`, `MutatorResult`, `MutatorResultDetails`, `QueryResultDetails`, `TTL`, `AST`, … | (`zero-client/src/mod.ts`) | |
| `@rocicorp/zero/server` | `handleMutateRequest` | `({dbProvider, handler, userID, logLevel?, logSink?} & ({request} \| {query, body})) => Promise<MutateResponse>` (`process-mutations.ts:198-200`) | `/mutate` endpoint |
| | `handleQueryRequest` | `({handler: (name, args) => AnyQuery, schema, userID, logLevel?} & ({request} \| {query, body})) => Promise<QueryResponse>` (`process-queries.ts:78-152`) | `/query` endpoint |
| | `PushProcessor` | `new PushProcessor(dbProvider, context?, logLevel?, logSink?)`; `.process(mutators, request \| (query, body))` (`push-processor.ts:40-100`) | older `/mutate` API |
| | `ZQLDatabase` | `new ZQLDatabase(connection: DBConnection, schema)`; `.transaction(cb, input?)`, `.run(query)` (`zql-database.ts:31-159`) | DB provider |
| | `OutOfOrderMutation`, `isApplicationError`, `ApplicationError` | | errors |
| | `CRUDMutatorFactory`, `makeSchemaCRUD`, `executePostgresQuery`, `getMutation` (deprecated), `handleMutationRequest` (deprecated), `handleGetQueriesRequest`/`handleTransformRequest` (deprecated) | (`zero-server/src/mod.ts`) | lower level |
| `@rocicorp/zero/server/adapters/*` | `zeroPostgresJS`, `zeroNodePg`, `zeroDrizzle`, `zeroKysely`, `zeroPrisma` | e.g. `zeroPostgresJS(schema, pg: postgres.Sql \| string)` (`adapters/postgresjs.ts:122`), `zeroNodePg(schema, pg: Pool\|PoolClient\|Client\|string)` (`adapters/pg.ts:134`) | build `ZQLDatabase` |
| `@rocicorp/zero/react` | `ZeroProvider`, `useZero`, `createUseZero`, `useQuery`, `useSuspenseQuery`, `useConnectionState`, `useZeroOnline`, `ZeroContext` | `useQuery(query, options?: {enabled, ttl} \| boolean): [data, details]` (`zero-react/src/use-query.tsx:169`) | React bindings |
| `@rocicorp/zero/solid`, `/react-native`, `/expo-sqlite`, `/op-sqlite`, `/sqlite`, `/zqlite`, `/bindings`, `/pg` (deprecated alias of `/server` + postgresjs) | | (`packages/zero/package.json` exports) | platform glue |
| CLI | `zero-cache`, `zero-cache-dev`, `zero-deploy-permissions`, `zero-build-schema`, `analyze-query`, `ast-to-zql`, `transform-query`, `zero-out` | bins | server + tools |

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

**Steal**

- **The exactly-once mutation contract (§7.2, §7.7).** The per-`(clientGroupID, clientID)` `lastMutationID` is bumped in the *same* transaction as the effects, with three outcomes: `<` alreadyProcessed = success, `>` out-of-order = stop, `=` apply. It is tiny, it makes retries and multi-path delivery safe, and it carries over to a relay or P2P setting where the same mutation can arrive by several routes.
- **"Error mode" retry (§7.3).** On any mutator failure, roll back and re-run a transaction that *only* consumes the id and records `{error:'app', message, details}`. That turns a poison mutation into a consumable rejection instead of a blocked queue. Both Zero implementations (`process-mutations.ts:600-611`, `mutagen.ts:213-250`) converged on it.
- **Results delivered as replicated data (§7.4).** The rejection is a row in a `mutations` table that syncs to the author like any other data and is acked and cleaned up later. No request/response channel is needed, so it works across reconnects, other tabs and, potentially, offline relays.
- **Rebase on snapshot plus replay of pending with `id > lmid` (§7.5).** A rejected mutation disappears because the server skipped its effects. During rebase, a mutator that throws drops only its own prediction and stays queued for the authority to judge.
- **Isomorphic mutators with `tx.location`/`tx.reason` and server overrides (§6, §8).** The client predicts and the server can substitute trusted values such as timestamps and ids.
- **Server-side query transform for read auth (§4).** The client names a query plus args, and the authority returns the AST it is allowed to run.

**Avoid**

- **The refusal to write offline (§7.6, §11).** After 60 s offline, new mutations are rejected without local apply. An offline-first engine must keep accepting and queueing.
- **`.server` promise semantics (§7.4).** Outstanding promises are force-resolved as errors on disconnect, and the real result is then ignored. Report "unknown / still pending" instead of a false failure.
- **Queue blocking on infrastructure failures (§7.6).** OOO, database or HTTP errors pause the whole client in `Error` until app code calls `connect()`. Use bounded automatic retry with visibility instead.
- **Dropping the local database when the server is behind (§7.7, §9).** Pending writes are lost. A P2P system needs to re-offer them, not discard them.
- **Silent `insert` no-op on a duplicate PK (§2).** Client-generated ids need a detectable conflict.
- **Lost updates on counters at READ COMMITTED (§8).** There are no merge types.

**Open questions**

- How should the LMID be scoped when mutations from one client reach the authority through several peers out of order? Zero hard-stops on gaps (§7.3). A P2P engine needs to buffer them instead.
- Can result rows (§7.4) be acked by peers that relay them, and who cleans them up when the author never reconnects (client GC in §9 is 24 h)?
- Schema evolution (§2): Zero hard-fails `SchemaVersionNotSupported` and abandons pending writes on a schema-hash change. How do long-offline devices on an old schema submit their queue?
- Read auth by AST transform (§4) needs a live authority for each new query. What can a peer serve to another peer offline without it?
