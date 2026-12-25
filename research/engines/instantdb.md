# InstantDB — engine dossier

- **Engine:** InstantDB (server: Clojure on JVM + Postgres/Aurora; client: TypeScript `@instantdb/*`)
- **Repo:** https://github.com/instantdb/instant
- **Commit:** `b97a1164fdc51f13498df68c3188801576c7b27d` (2026-09-28)
- **Clone root:** `/tmp/instant-research-20261005` — every `path:line` below is relative to it.
- **Version of the main package:** `@instantdb/core` `package.json` says `"version": "0.0.0"`
  (`client/packages/core/package.json:3`). The version comes from `@instantdb/version`, which is
  also `0.0.0` in-tree (`client/packages/version/package.json`, `client/packages/core/src/version.ts:1`).
  The real number is stamped at publish time, so the published version is **UNVERIFIED** from source.
  The source mentions releases after "v1.0.39" (`client/packages/core/src/Reactor.js:1119-1121`).

Short names used below: **Reactor** = `client/packages/core/src/Reactor.js`, **session** =
`server/src/instant/reactive/session.clj`, **ptx** = `server/src/instant/db/permissioned_transaction.clj`.
The full path is given the first time each file is cited.

---

## 1. Topology and roles

- **Star, with a server authority.** Clients never talk to each other. Each client opens one
  WebSocket (or SSE plus POST) to `wss://api.instantdb.com/runtime/session?app_id=…`
  (`client/packages/core/src/Reactor.js:63-66, 85-106`). Postgres is the source of truth. Every
  write goes through `permissioned-tx/transact!` inside a Postgres transaction
  (`server/src/instant/db/permissioned_transaction.clj:638-748`).
- **Server processes and roles:**
  - **Session or receive workers.** Each JVM handles its own sockets. Incoming frames go into a
    grouped queue keyed per session and op (`server/src/instant/reactive/session.clj:1246-1249,
    1464-1511, 1559-1572`). `handle-event` dispatches on `:op` (session:975-1026).
  - **Reactive store.** Each process keeps an in-memory DataScript DB per app. It holds sessions,
    InstaQL subscriptions, datalog queries and their invalidation *topics*
    (`server/src/instant/reactive/store.clj:63-156`).
  - **Invalidator singleton.** One machine holds a Postgres logical replication slot
    (`wal2json`, format v2: `server/src/instant/jdbc/wal.clj:186, 364-374`). It packs each WAL
    record and fans it out over gRPC to every other machine
    (`server/src/instant/reactive/invalidator.clj:490-500, 502-556`). It also saves history to S3
    and notifies webhooks (invalidator.clj:393, 504-523).
  - **Invalidation workers.** Every machine runs these on the WAL records it receives. They compute
    topics, mark stale queries in the local store, and enqueue `:refresh` for the affected
    sessions (invalidator.clj:213-259, 274-301).
  - **Ephemeral/presence.** Rooms live in a Hazelcast cluster map shared across machines
    (`server/src/instant/reactive/ephemeral.clj:139, 289-292`).
  - **HTTP APIs.** These cover the admin REST API (`/admin/query`, `/admin/transact`:
    `server/src/instant/admin/routes.clj:152, 277`), the runtime auth routes
    (`server/src/instant/runtime/routes.clj:769`) and storage (`server/src/instant/storage/routes.clj:72`).
- **Client process:** one `Reactor` per `(appId, config)` per JS realm. It is cached in a global
  store (`client/packages/core/src/index.ts:984-1031`). Tabs share nothing except IndexedDB and a
  `BroadcastChannel('@instantdb')` that only carries auth changes (Reactor:339-356).
- **BYOP mode:** an app with `connection_string` is introspected as a real Postgres schema
  (`session:144-152`), and invalidation runs on table-level WAL changes
  (`server/src/instant/reactive/topics.clj:265-325`). This mode is partial: the code has many
  `TODO(byop)` and `(XXX)` wildcard notes.

## 2. Data model and schema

**Storage model: EAV triples over a dynamic attribute catalog.**

- Postgres tables (`server/resources/migrations/01_bootstrap.up.sql:72-166`):
  - `attrs(id, app_id, value_type 'ref'|'blob', cardinality 'one'|'many', is_unique, is_indexed,
    forward_ident, reverse_ident)`
  - `idents(id, app_id, attr_id, etype, label)`, unique on `(app_id, etype, label)`
  - `triples(app_id, entity_id uuid, attr_id, value jsonb, value_md5, ea, eav, av, ave, vae)`
- Each triple carries boolean flags that choose which partial index it joins:
  - `ea_index`: unique per `(app, e, a)`. This is how cardinality-one is enforced.
  - `eav_index` (unique), `av_index` (unique, for `unique()` attrs), `ave_index`, `vae_index` (refs).
  - Constraints require ref values to be UUIDs and indexed values to be ≤1024 bytes (01_bootstrap:148-166).
- Later migrations add the `checked_data_type` enum (string/number/boolean/date) on both attrs and
  triples (`server/resources/migrations/36_checked_data_type.up.sql:1-7`), plus `created_at`,
  `pg_size` and others.
- The client attr shape is declared at `client/packages/core/src/attrTypes.ts:13-29`. It includes
  `forward-identity [id etype label]`, `reverse-identity`, `unique?`, `index?`, `required?`,
  `on-delete`/`on-delete-reverse: 'cascade'`, `checked-data-type` and `catalog: 'system'|'user'`.
- The client store mirrors the triple model: `eav`, `aev` and `vae` nested `Map`s
  (`client/packages/core/src/store.ts:17-23`). Each triple is `[e, a, v, createdAt]` (store.ts:7).

**Schema declaration (TS, optional).** The `i` builder is at `client/packages/core/src/schema.ts:182-194`:

```ts
const schema = i.schema({
  entities: {
    goals: i.entity({ title: i.string().indexed(), done: i.boolean().optional() }),
    todos: i.entity({ text: i.string().unique() }),
  },
  links: {
    goalTodos: {
      forward: { on: 'goals', has: 'many', label: 'todos' },
      reverse: { on: 'todos', has: 'one', label: 'goal', onDelete: 'cascade' },
    },
  },
});
```

- Types: `string`, `number`, `boolean`, `date`, `json`, `any` (schema.ts:182-194).
- Modifiers: `.optional()`, `.clientRequired()`, `.unique()`, `.indexed()`
  (`client/packages/core/src/schemaTypes.ts:29-59`). Link `has` is `one|many` and `onDelete` is
  `'cascade'` (schemaTypes.ts:163-173).

**Ids.** The client generates UUIDv4 with `id()` (`client/packages/core/src/utils/id.ts:24-26`).
The server requires every entity id to be a UUID or a lookup ref
(`server/src/instant/db/transaction.clj:183-202`). A lookup `lookup('email', x)` is encoded as
`lookup__email__"x"` (`client/packages/core/src/instatx.ts:204-215`). The server resolves it through
the `av` index (transaction.clj:229-258). The `id` attribute itself is stored as a triple
`[e, <etype.id attr>, e]`. Every create or update sends it first, "so that we don't clobber updates
on the lookup field" (`client/packages/core/src/instaml.ts:270-271`).

**Relationships.** A link is one `ref` attr with a forward and a reverse ident. One triple per edge
is indexed in `vae` for reverse traversal. Cardinality-one links use the `ea` unique index. Cascades
are expanded on the server before the write (transaction.clj:393, `expand-delete-entity-cascade`)
and mirrored in the client store (store.ts:525-599).

**Schema evolution: the schema is data, created on demand.**

- Clients **create attrs implicitly**. `instaml.transform` calls `createMissingAttrs`, which emits
  `['add-attr', attr]` steps for any etype or label not in the local attr catalog
  (instaml.ts:543-705, 707-714). The server inserts them in the same transaction
  (transaction.clj:595-596). This is gated by the `attrs.allow.create` rule (ptx:494-501).
  `update-attr`, `delete-attr` and `restore-attr` require admin (ptx:330-346).
- The admin SDK can pass `throw-on-missing-attrs?` when a schema is supplied
  (`client/packages/admin/src/index.ts:1317-1340`, `server/src/instant/admin/routes.clj:279-281`).
- Attr deletes are soft (`soft-delete-multi!`, `deletion_marked_at`) and can be restored
  (transaction.clj:595-602; topics.clj:151-171 refresh queries when an attr is restored).
- Type, unique and required changes run as background **indexing jobs** that validate and backfill
  (`server/src/instant/db/indexing_jobs.clj:491-642`). The CLI/platform package diffs a TS schema
  against the server and emits migration steps such as `add-attr`, `update-attr`, `delete-attr`,
  `check-data-type`, `unique` and `required` (`client/packages/platform/src/migrations.ts:275-735`).
- **Client on N+1 meets data written on N.** The server sends the *full current attr list* on
  `init-ok` (session:186-191). It sends it again on `refresh-ok` whenever the attr hash changes
  (session:503-535). Any attr creation or deletion refreshes **every socket of the app**
  (invalidator.clj:45-63, 225-230). The client store is keyed by attr id, not by the TS schema, so
  unknown attrs pass through. The TS schema is only used for validation, cardinality inference and
  the link index (Reactor:434-441).
- **The reverse case.** An old client writing an attr that a newer client already created is
  reconciled by `_rewriteMutations`. It drops `add-attr` steps whose `forward-identity` already
  exists and remaps attr ids in queued `add-triple` steps (Reactor:1263-1352). It runs on every
  `refresh-ok`, `transact-ok` and reconnect flush (Reactor:742-756, 820-823, 1655-1665).

## 3. Identity and auth

- **Credential.** An opaque **refresh token** (UUID), stored in client `kv.currentUser`
  (Reactor:2186-2191). It is sent once in the `init` frame: `{op:'init', 'app-id',
  'refresh-token', versions, '__admin-token'}` (Reactor:1763-1774). It is not a JWT.
- **Verification.** It happens once per socket, in `handle-init!` (session:154-196). The token is
  hashed and looked up as a `$users` entity linked to `$userRefreshTokens.hashedToken`, so
  refresh tokens live *in the triple store* (`server/src/instant/model/app_user.clj:155-179`). The
  resulting `{app user admin?}` is stored on the session (session:174-183). There is **no
  re-verification for the life of the socket**. A revoked token stays valid until reconnect
  (inferred; no recheck path found).
- **No expiry or refresh.** No TTL appears in `server/src/instant/model/app_user_refresh_token.clj`.
  `signOut` revokes the token via HTTP (Reactor:2391-2426).
- **Sign-in methods.** All go over HTTP to `/runtime/*`: magic code, custom token
  (`signInWithToken`), guest, OAuth redirect and `signInWithIdToken` (Reactor:2348-2505). Each one
  ends in `changeCurrentUser`. That wipes every cached query result, **rejects all pending
  mutations with `type:'user-changed'`** and clears the queue. Then it closes the socket and
  broadcasts `auth` to other tabs (Reactor:2242-2265, 2312-2346).
- **Third-party IdPs (Clerk, Firebase, Google, Apple…)** come in through OIDC id tokens.
  `/runtime/oauth/id_token` looks up the app's OAuth client by `client_name`, then verifies the JWT
  against the provider's discovery doc and JWKS. Discovery and JWKS fetches are SSRF-guarded
  (`server/src/instant/runtime/routes.clj:661-714`, `server/src/instant/auth/jwt.clj:29-111`,
  `server/src/instant/auth/oauth.clj:296-350`). It then upserts an OAuth link and issues an Instant
  refresh token. Clerk example (`client/sandbox/react-nextjs/pages/play/clerk.tsx:15-22`):

  ```ts
  const { getToken } = useAuth(); // @clerk/nextjs
  getToken().then((jwt) => db.auth.signInWithIdToken({ idToken: jwt, clientName: 'clerk' }));
  ```

  Clerk's domain is derived from the publishable key (`client/packages/platform/src/clerk.ts`,
  exported as `clerkDomainFromPublishableKey`). There is **no Better Auth integration in-tree**
  (grep found none), so that is **UNVERIFIED** / n/a. A generic OIDC discovery client exists
  (oauth.clj:336-350).
- **Admin and server credentials.** The app admin token goes in `Authorization: Bearer <token>`
  with an `app-id` header (`client/packages/admin/src/index.ts:241-260`). Impersonation headers are
  `as-email` (needs the admin token), `as-token` (**any user refresh token, no admin token
  required**) and `as-guest` (admin/routes.clj:79-112). On the socket, `__admin-token` sets
  `admin? = true` and skips all permission checks (session:169-172; Reactor:1767-1773).
- **Cookie sync for SSR.** With `firstPartyPath`, the client POSTs the user to a first-party route
  daily (Reactor:2267-2310; `createInstantRouteHandler` is exported, index.ts).
- **Device identity:** none. `getLocalId(name)` is a random per-device id kept in kv
  (Reactor:1941-1959). It is not a key. The server assigns a `session-id` per socket (session:187).

## 4. Permissions

**Where and in what language.** Rules are one JSON document per app, stored in `rules(app_id, code
jsonb, version)` (`server/src/instant/model/rule.clj:30-41`). Expressions are **Google CEL**
strings. The TS type is at `client/packages/core/src/rulesTypes.ts:86-122`:

```ts
const rules = {
  $default: { allow: { $default: 'false' } },
  attrs: { allow: { create: 'false' } },
  todos: {
    bind: ['isOwner', "auth.id in data.ref('owner.id')"],
    allow: {
      view: 'isOwner',
      create: 'isOwner',
      update: "isOwner && request.modifiedFields.all(f, f in ['text','done'])",
      delete: 'isOwner',
      link: { goal: "auth.id in linkedData.ref('owner.id')" },
      unlink: { goal: 'isOwner' },
    },
    fields: { secretNotes: 'isOwner' },
  },
  $rateLimits: { signups: { limits: [{ capacity: 10, refill: { period: '1 hour' } }] } },
} satisfies InstantRules;
```

**Program lookup and defaults** (rule.clj:246-306). `get-program!` searches these paths in order:

1. `[etype allow action]`
2. `[etype allow $default]`
3. `[$default allow action]`
4. `[$default allow $default]`
5. `[etype fallback action]`

The fallback only exists for system namespaces (rule.clj:181-235):

- `$users` view/update: `auth.id == data.id || …linkedPrimaryUser`.
- `$users` create: `true`.
- `$files`: `false`.
- Other `$` namespaces: `false`.

For user namespaces with no rule, the callers substitute **`{:result true}`, so the default is
ALLOW** (ptx:389, 400, 466, 475, 545, 584; read side instaql.clj:2084-2087). `$files` storage
defaults to deny (`server/src/instant/storage/coordinator.clj:28-31`).

**Context variables** (`server/src/instant/db/cel.clj:441-488, 556-578`):

| Variable | Available for | Meaning |
|---|---|---|
| `auth` | all | current `$users` row (`AuthCelMap`, supports `auth.ref(...)`) |
| `data` | all | the entity *before* the write (create: the post-image) |
| `newData` | create, update, link, unlink | approximate post-image built by replaying tx-steps on `data` (ptx:228-264) |
| `linkedData`, `actions` | link / unlink | the other side of the edge; `actions = {data: 'update'|'create', linkedData: …}` |
| `ruleParams` | all | client-supplied params (`$$ruleParams` in queries, `.ruleParams({...})` in tx) |
| `request` | all | proto with `modifiedFields`, `time`, `ip`, `origin` (`server/src/instant/db/proto.clj:7-50`) |
| `rateLimit` | all | `rateLimit.bucket.limit(key[, tokens])` token buckets from `$rateLimits` (cel.clj:372-387, 547-554) |

Custom functions: `data.ref('path.attr')` (graph traversal returning a list: cel.clj:415-424),
`timestamp(string|int)`, `.getTime()` (cel.clj:389-414), plus CEL `bindings`, `strings` and `math`
extensions (cel.clj:441-454).

**Reusable building blocks.** Per-etype `bind` pairs, with `$default.bind` shared by everything.
They are topologically sorted, checked for cycles and inlined as nested `cel.bind(...)`
(rule.clj:96-171). There is no cross-file import.

**Evaluation model: reads.** Rules run per entity after the query, with an optional query rewrite
(`permissioned-query`, instaql.clj:2275-2307):

1. Under the `use-rule-wheres?` flag, each etype's `view` rule is partially evaluated into an
   InstaQL `where` and ANDed into the query (instaql.clj:2126-2273; cel.clj:1522-1600). If the rule
   is statically false, the where becomes `{:id <random uuid>}` (instaql.clj:2200-2201). The code
   documents which CEL shapes cannot be converted (cel.clj:736-760).
2. Run the query. For every returned `(etype, eid)`, load the full entity (batched preload,
   instaql.clj:2005-2046) and evaluate `view`. Entities proven by rule-wheres skip evaluation
   (instaql.clj:2061-2066). `fields.<attr>` programs run too (rule.clj:292-306;
   instaql.clj:2081-2098).
3. **Silently drop** join rows that contain any non-viewable triple, and their child nodes
   (instaql.clj:1944-1993). Page info can be wrong after filtering: "nb: this may be incorrect if
   rows are filtered by permissions" (instaql.clj:1971).

`data.ref(...)` lookups that are not preloaded return `MissingRefData`. They are fetched in one
batch and the programs are re-run (cel.clj:679-726, 1797-1800). Because subscriptions run through
the reactive `datalog-query-fn`, **permission dependencies become invalidation topics**: changing an
owner link re-runs the query. The `:skip-ref-cache` flag routes ref lookups through
`:skip-cache?` (cel.clj:1774), which bypasses topic recording in `datalog-query-reactive!`
(`server/src/instant/reactive/query.clj:43-45`). That is a flag-dependent staleness risk.

**Evaluation model: writes.** These are per-entity checks inside the write transaction (ptx:638-748):

- **Pre-checks** run against the DB pre-image (ptx:285-485). The update rule handles
  `add-triple`/`deep-merge-triple` on existing entities. The delete rule handles `delete-entity`.
  The `link`/`unlink` rules (per label, falling back to `link.$default`) run on both ends of a ref.
  If neither side defines link rules, a ref change needs **update on the source and view on the
  target** (ptx:376-404, 434-458). Attr update, delete and restore require `admin?` (ptx:330-346).
- **The write is applied**, then **post-create checks** run on new entities. They can read the
  just-written data through `data.ref` because they use the same transaction connection (ptx:487-615,
  727-737). Creating `$users` directly is rejected (ptx:597-600).
- `run-checks!` calls `ex/assert-permitted!` and throws on the first failure (ptx:617-636;
  `server/src/instant/util/exception.clj:291-297`). The throw unwinds
  `next-jdbc/with-transaction`, so **the whole transaction rolls back**.
- `admin?` skips every check (ptx:683-686). `admin-check?`/`admin-dry-run?` (debugTransact) record
  every result and roll back explicitly (ptx:739-748).
- System columns are protected regardless of rules (ptx:81-110).

**Read/write asymmetry.** A read filters silently and yields partial results. A write rejects the
whole transaction. A ref write must pass checks on *both* endpoints, or update plus view. A create is
checked after the write, an update or delete before it.

**Other surfaces.** Rooms, presence and broadcast have **no permission rules**. Joining only checks
that the app is readable (`app-model/assert-read-allowed!`, session:644-654). Topics only check
that the sender is in the room (session:665-670, 703-732). Storage uses `$files` rules on `path`
(coordinator.clj:19-38).

## 5. Reads and lookups

**API (InstaQL): plain nested JSON, one key per namespace or link.**

```ts
db.subscribeQuery(
  { goals: { $: { where: { 'todos.text': { $ilike: '%run%' } }, order: { title: 'asc' }, first: 10 },
             todos: {} } },
  (resp) => { if (resp.error) …; resp.data.goals; resp.pageInfo; },
  { ruleParams: { shareToken } },
);
const { isLoading, error, data } = db.useQuery({ todos: { $: { where: { id: todoId } } } });
```

- `$` keys are `where`, `order`, `limit`, `first`, `last`, `offset`, `after`/`before`
  (`Inclusive`), `fields` and `aggregate` (`client/packages/core/src/queryValidation.ts:16-29`).
  Cursor params only work at the top level (queryValidation.ts:382-399). `aggregate` only accepts
  `count` (`server/src/instant/db/instaql.clj:120, 427-436`).
- Where operators: equality, `in`/`$in`, `$not`/`$ne`, `$gt`/`$gte`/`$lt`/`$lte`, `$like`/`$ilike`
  (indexed attrs only), `$isNull`, `and`/`or`, and dotted link paths `'owner.id'`
  (queryValidation.ts:89-130, 180-270).
- **Lookup by id or unique key:** `where: {id}` or `where: {email}` on a unique attr. Writes use
  `db.tx.users[lookup('email', x)]`.
- **Joins:** nest the link label. Each nesting compiles to datalog patterns over
  `ea`/`eav`/`vae` and then to one SQL CTE (instaql.clj:1225-1300;
  `server/src/instant/db/datalog.clj:1-30, 3538`).
- **Ordering:** by an indexed, typed attr, or by triple `created_at` by default. The client
  re-sorts locally (`client/packages/core/src/instaql.ts:600-642, 704-740`).
- Other entry points: `queryOnce` (online only, 30 s timeout, Reactor:1182-1222), and
  `subscribeInfiniteQuery`/`useInfiniteQuery` for paged loading (index.ts:760-786,
  `client/packages/core/src/infiniteQuery.ts`).

**Live-query delivery: whole-result refresh.**

1. On subscribe, the client hashes the query (`weakHash(q)`), calls `cb` immediately with any
   cached result, and sends `add-query` (Reactor:1157-1180, 1096-1115).
2. The server runs `instaql-query-reactive!` (`server/src/instant/reactive/query.clj:164-218`),
   which records subscriptions and topics. It replies `add-query-ok {q, result, processed-tx-id,
   processed-isn}` (session:234-270). `result` for the default `join-rows` return type is a **set
   of triples** (query.clj:76-96).
3. The client builds a **private triple store per query** and stores it with `processedTxId`
   (Reactor:665-699).
4. Later invalidations make the server recompute every stale query for the session and send
   `refresh-ok {computations:[{instaql-query, instaql-result}], processed-tx-id, attrs?}`
   (session:468-544). It recomputes the full result and drops queries whose result hash did not
   change (`result-changed?`, query.clj:193-195). The client **replaces** that query's store,
   re-applies pending mutations and notifies (Reactor:733-813).
5. **Granularity:** a whole query result per change. No row-level diff goes over the wire.
6. **First delivery:** the cached result if one exists, then the server result. `isLoading` stays
   true until a result exists.
7. **Identity preservation:** none at the object level. The client re-runs local InstaQL over the
   store, builds fresh objects, and suppresses callbacks with `areObjectsDeepEqual` (Reactor:1466-1476).
8. Unsubscribe sends `remove-query` once no listeners remain (Reactor:1246-1261).

**Partial replication.** Yes: the client holds only the union of its subscribed queries' triples,
one store per query, persisted in IndexedDB. There is no full replica. An experimental admin-only
**sync table** streams a full table plus per-transaction triple deltas with a resumable `tx-id` and
`token` (`client/packages/core/src/SyncTable.ts:1-70, 520-545`; session:272-434: "start-sync is
currently supported for admins only" at session:284).

## 6. Writes

**API.** A proxy builder records ops, then `transact` (instatx.ts:172-261; index.ts:696-700):

```ts
const res = await db.transact([
  db.tx.goals[goalId].create({ title: 'Get fit' }),          // mode: create
  db.tx.goals[goalId].update({ title: 'x' }, { upsert: false }),
  db.tx.goals[goalId].merge({ meta: { tags: { a: true } } }), // deep merge of a json attr
  db.tx.goals[goalId].link({ todos: todoId }).unlink({ todos: oldId }),
  db.tx.todos[lookup('handle', 'run')].update({ done: true }),
  db.tx.goals[goalId].ruleParams({ shareToken }),
  db.tx.goals[otherId].delete(),
]); // => { status: 'synced' | 'enqueued', clientId }
```

**Expansion (InstaML).** `instaml.transform` turns ops into `tx-steps`. First come `add-attr` steps
for any missing attrs, then one step per attribute (instaml.ts:707-714):

- `add-triple [e a v {mode}]` for create and update. `update` chooses `{mode:'update'}` when the
  entity is already in any local query store, and upsert otherwise (instaml.ts:255-311).
- `deep-merge-triple`, `retract-triple` for unlink, `delete-entity [e etype]`,
  `rule-params [e etype params]` (instaml.ts:313-350).

**Optimistic application.** `pushTx` → `pushOps` (Reactor:1514-1578):

1. Validate against the schema. App read-only or disabled rejects locally (Reactor:1514-1534).
2. Put the mutation in `kv.pendingMutations: Map<eventId, {op:'transact', tx-steps, created,
   order, error?}>`. It is persisted to IndexedDB with a 100 ms save throttle (Reactor:457-499).
3. Send it, then `notifyAll()`.

The optimistic state is **never written into the base stores**. On every read, `dataForQuery`
applies, on top of each query's server store, every pending mutation that has no `tx-id` or whose
`tx-id > processedTxId` (Reactor:1404-1464). The client store gives optimistic triples a
`createdAt = Date.now()*10 + seed`, so they sort after server data, and it keeps the existing
createdAt on updates so rows don't jump (store.ts:411-489).

**Transactions and batching.** One `transact` call is one Postgres transaction. The server **groups
steps by op type** and runs the groups in first-appearance order, not step order (transaction.clj:
639-653). Consecutive transacts from one session are serialized: the group key is
`[:transact session-id]` (session:1467). With the `combine-transacts?` flag, two queued transacts
whose steps are identical cardinality-one `add-triple`s on the same `(e, a, mode)` are **coalesced**.
Only the later one runs, and both are acked with its `tx-id` (session:1405-1462, 1553-1554,
568-588).

**Return value.** A promise. It resolves `{status:'synced'}` on `transact-ok`. It resolves
`{status:'enqueued'}` **immediately** if the socket is not authenticated or the device is offline
(Reactor:1600-1611, 513-548). It rejects with `InstantAPIError` or `InstantError` (§7).

## 7. Backend ingest, rejection and rollback

**Transport and frame.** A JSON text frame on the WebSocket (`WSConnection.send` = `JSON.stringify`,
`client/packages/core/src/Connection.ts:66-118`), or SSE plus POST batches (Connection.ts:125-230;
session:1251-1261). The frame is
`{"op":"transact","client-event-id":"<uuid>","tx-steps":[["add-attr",{…}],["add-triple",e,a,v,{"mode":"update"}],…]}`
(Reactor:1555-1567, 1724-1745). Mutations are only sent after `init-ok` (`_sendMutation` checks
`STATUS.AUTHENTICATED`, Reactor:1597-1600).

**Server path, in exact order:**

1. `on-message` parses JSON and queues it as `{op, session-id}` (session:1246-1249). The grouped
   queue serializes per `[:transact session-id]` and may combine (session:1464-1554).
2. `handle-receive` runs the handler in a future with a **5 s timeout**
   (`handle-receive-timeout-ms`, per-app flag). On timeout it cancels the SQL and throws
   `operation-timeout` (session:58, 1138-1208).
3. `handle-event`: an app-level rate limit throws `rate-limited` (session:981-985). Then it
   dispatches to `handle-transact!` (session:546-588):
   1. `get-auth!` fails unless `init` has run (session:198-202).
   2. `tx/coerce!` converts strings to keywords and UUIDs (transaction.clj:147-166).
   3. `tx/validate!` checks entity ids are UUIDs or lookups, then validates the spec
      `::tx-steps` (transaction.clj:183-217, 25-69).
   4. `permissioned-tx/transact!` (ptx:638-748):
      1. A connection-pool backpressure guard throws `rate-limited` (ptx:656-670).
      2. `BEGIN` (`with-transaction`, ptx:671).
      3. `optimistic-attrs` merges the transaction's attr ops into the catalog. `preprocess-tx-steps`
         resolves delete lookups and etypes and expands cascades (transaction.clj:655-704).
      4. `prevent-system-column-updates` (ptx:81-110).
      5. `admin?` → write directly. Otherwise (ptx:688-737):
         - `coerce-value-uuids` → `validate-lookup-etypes` → `validate-value-lookup-etypes`
         - `load-entities-map` (the pre-image) → resolve lookups → `update-entities-map` (the
           post-image) → collect `rule-params`
         - **pre-checks** → `run-checks!` (throws `permission-denied`)
      6. `transact-without-tx-conn-impl!` (transaction.clj:564-637):
         - `prevent-system-catalog-updates!`
         - `app-model/assert-write-allowed!` (read-only or disabled apps)
         - `validate-mode`: a `create` on an existing entity throws "Creating entities that
           exist". An `update` on a missing one throws "Updating entities that don't exist"
           (transaction.clj:283-358).
         - `transaction-model/create!` inserts the `transactions` row first. "must be the first
           write … or else the invalidator will miss the transaction" (transaction.clj:576-578).
           It also captures `pg_current_wal_insert_lsn` and registers an ISN promise
           (`server/src/instant/db/model/transaction.clj:31-66`).
         - Then attr and triple writes grouped by op. Triple upsert conflict rules:
           `server/src/instant/db/model/triple.clj:404-431, 1178-1206`.
         - Then `validate-required!` and `validate-update-required!` (transaction.clj:618-631).
      7. Post-create checks (ptx:719-737). Then `COMMIT`.
   5. Wait up to **2.5 s** for the invalidator to deliver this transaction's ISN, falling back to
      the LSN captured at insert (session:561-580).
   6. Send `transact-ok {tx-id, isn, client-event-id}`, also to every coalesced redundant event
      (session:582-588).

**What can reject** (from the error type list, session:1046-1068):

- `validation-failed`, `param-missing`, `param-malformed`
- `record-not-found`, `record-not-unique` (av unique index), `record-foreign-key-invalid`,
  `record-check-violation` (e.g. value >1024 bytes on an indexed attr), `sql-raise`
- `permission-denied`, `permission-evaluation-failed` (a CEL runtime error, including the "You may
  have a typo" hint, exception.clj:299-320)
- `app-read-only`, `app-disabled`, `rate-limited`
- Anything else returns a 500 with "Yikes, something broke" (session:1077-1119).

**What the author sees.** The error frame is
`{op:'error', status:400|500, client-event-id, original-event, type, message, hint, trace-id}`
(session:590-620, 1055-1066). The client matches `client-event-id` to the pending mutation and
rejects the `transact` promise (Reactor:984-1006, 963-982, 513-548):

- With a server `type`: `InstantAPIError { status, body:{type,message,hint}, hint, traceId }`
  (`client/packages/core/src/utils/fetch.ts:87-115`).
- Client-side errors and timeouts: `InstantError(message, hint, traceId)`
  (`client/packages/core/src/InstantError.ts:1-28`).

Permission denial looks like
`{type:'permission-denied', message:'Permission denied: not perms-pass?', hint:{input:[etype scope], expected:'perms-pass?'}}`
(exception.clj:291-297). Global listeners: `__subscribeMutationErrors(cb)` (Reactor:2086-2092).

**Rollback.**

- **Server:** any throw inside `with-transaction` rolls back the whole Postgres transaction. No
  partial writes happen.
- **Client:** `_handleMutationError` **deletes the mutation from `pendingMutations`**, then calls
  `notifyAll()` (Reactor:963-982). Optimistic state is a read-time overlay (§6), so removing the
  entry *is* the rollback. Every later queued mutation is re-applied on top of server state at the
  next read. There is no rebase of later mutations' *intent*. They simply replay as recorded.

**Queue after a rejection: the queue advances.** The rejected entry is dropped. Others are
unaffected and were already sent; the client does not wait for an ack before sending the next. Nothing
blocks and nothing retries a server-rejected write.

**Timeouts (an important wart).** After sending, the client starts a timer of
`max(6 s, min(inFlight+1, pending+1) × 6 s)`. If no ack arrives while online, it **fails the
mutation as `timeout` and removes it** unless it already has a `tx-id` (Reactor:1603-1630,
966). The server may still commit it, so the author sees a rejection for a write that later appears
via `refresh-ok`.

**Offline errors are lost to the promise.** An `enqueued` promise has already resolved and its
deferred is deleted (Reactor:514-515, 1600-1611). A later rejection only reaches
`console.error('Mutation failed', …)` and the mutation-error subscribers (Reactor:518-524,
2086-2092, 2168-2170).

**Idempotency and dedup.**

- `client-event-id` is a UUID per mutation (Reactor:1556). The server does **not persist or dedupe
  by it**. Its only "dedup" is the `combine-transact` coalescing (session:1453-1462).
- On reconnect, the client resends every pending mutation without a `tx-id`
  (Reactor:1667-1672). If the commit landed but the ack was lost, the mutation **re-executes**.
  Value-setting `add-triple` and `delete` are naturally idempotent. A `create`-mode write fails the
  second time ("Creating entities that exist") and is then rejected and dropped client-side, even
  though its data exists. Deep-merge re-applies the same patch, which is idempotent for plain maps.
- Multi-tab: when a tab first loads `pendingMutations` from IndexedDB, it **sends any stored
  mutations that are not in its memory and have no `tx-id`** (Reactor:557-575). This can
  double-send another live tab's in-flight writes (inferred from code; no lock or leader found).

**Confirmation and cleanup.** On `transact-ok`, the mutation gets `tx-id` and `confirmed` and stays
in the queue (Reactor:815-850). It is deleted once **every** query's `processedTxId ≥ tx-id`
(Reactor:1676-1696). Once the queue holds ≥200 entries, confirmed entries older than 30 s are also
dropped (Reactor:1698-1715, 56-57).

**Writes made directly to Postgres.** The invalidator only builds a record when the WAL transaction
contains a `transactions` row for the app (`transform-wal-record`, invalidator.clj:114-147,
especially 126-128). A raw SQL write to `triples` without that row is **never invalidated**, and
subscribers stay stale until they re-query. Raw writes also bypass rules, `validate-mode` and
required checks. The admin SDK (`/admin/transact`) is the supported path, and it runs the same
`permissioned-tx/transact!` with `admin? true` (admin/routes.clj:277-330). In BYOP apps, the WAL of
user tables is the source of change and topics are built per column with wildcards
(topics.clj:265-325).

## 8. Conflict resolution and merge

- **Model:** server re-execution in arrival order. Each transaction is re-validated and
  re-permissioned against current DB state, then applied. There are no client clocks, no vector
  clocks and no CRDTs.
- **Granularity: per (entity, attribute).**
  - A cardinality-one attr is an `ea`-unique triple. Insert does
    `ON CONFLICT … DO UPDATE SET value = excluded.value`, so **last writer to reach Postgres wins**
    per field (triple.clj:404-431, 1178-1206 docstring).
  - Ref/many attrs are **sets**: inserting an existing `(e,a,v)` is a no-op, and `retract` removes
    it.
  - `merge()` on a json attr runs `jsonb_deep_merge_many` **server-side at commit time**
    (triple.clj:250-400, 337). Concurrent merges to different nested keys of the same json value
    both survive, which gives field-level merge inside JSON. `null` deletes a key
    (ptx:209-226 mirrors this for rule post-images).
- `create` vs `update` modes give a weak precondition: entity exists or does not
  (transaction.clj:283-358). There is no compare-and-set on values.
- **Counters, lists, text:** none. No increment op, no ordered list type, no text CRDT. Counters
  need read-modify-write and lose updates under concurrency (absence verified in the op spec,
  transaction.clj:25-69).
- **Client rebase:** pending mutations are re-applied verbatim over each fresh server snapshot
  (Reactor:787-799, 1454-1464). A pending `update` decides its `mode` when it is created (instaml.ts:255-263).

## 9. Sync protocol

**Messages** (client side Reactor:633-936, server side session:975-1026):

| client → server | server → client |
|---|---|
| `init {app-id, refresh-token, versions, __admin-token}` | `init-ok {session-id, auth, attrs, app-status}` |
| `add-query {q}` / `remove-query {q}` | `add-query-ok {q, result, processed-tx-id, processed-isn}`, `add-query-exists` |
| (server-internal `refresh`) | `refresh-ok {computations[], processed-tx-id, processed-isn, attrs?}` |
| `transact {tx-steps}` | `transact-ok {tx-id, isn}` |
| `join-room`, `leave-room`, `set-presence`, `client-broadcast` | `join-room-ok`, `refresh-presence`, `patch-presence {edits}`, `server-broadcast` |
| `start-sync`, `resync-table {subscription-id, tx-id, token}`, `remove-sync` | `start-sync-ok`, `sync-load-batch`, `sync-init-finish {tx-id}`, `sync-update-triples {txes}` |
| `start-stream`, `append-stream`, `subscribe-stream` | `start-stream-ok`, `stream-append`, `stream-flushed`, `append-failed` |
| — | `error {...}`, `app-status-changed` |

Server frames can be batched into a JSON array (`batch-messages` feature, session:99-124;
Reactor:1798-1804).

**Cursors and versions.**

- `tx-id` is a Postgres sequence on `transactions`.
- `processed-tx-id` and `processed-isn` are the highest WAL position the invalidator has applied
  for that app on this machine (`server/src/instant/reactive/store.clj:574-585, 1143-1161`).
- The ISN is `(slot_num, LSN)`, so it stays monotonic across database failovers
  (`server/src/instant/isn.clj:1-45`).
- The client uses `processed-tx-id` only to decide which pending mutations a result already
  includes (Reactor:1454-1464, 1676-1696).

**Invalidation pipeline** (the core of "which subscriptions refresh"):

1. **Topics on read.** Each InstaQL query becomes datalog patterns `[idx e a v]`. Before the SQL
   runs, a **coarse topic** is recorded: variables become `_`, constants become sets
   (`server/src/instant/db/datalog.clj:306-337`; query.clj:36-52;
   `record-datalog-query-start!` store.clj:910). This closes the race where a write lands while the
   query is in flight. After the SQL, the topic is **refined**: bound variables are replaced by the
   actual id sets found by earlier patterns, e.g. `[:ea #{friend-ids} _ _]` (datalog.clj:352-411;
   `record-datalog-query-finish!` store.clj:936). `$isNull` adds an `[:ea _ attr _]` topic
   (datalog.clj:383-406). Value topics can be comparators `{:$comparator {op value data-type}}`,
   `{:$not v}` and like-patterns (store.clj:1056-1110).
2. **Topics on write.** The WAL `insert`/`update`/`delete` on `triples` becomes
   `[#{index flags} #{e} #{a} #{v}]`, with old and new values on update. No-op updates produce no
   topic (topics.clj:82-133). Attr and ident changes produce `[all-idx _ #{attr} _]`
   (topics.clj:136-208).
3. **Matching.** `mark-stale-topics!` (store.clj:1445-1480) finds datalog queries whose topics
   intersect. There are three matcher versions behind flags: linear, attr-indexed and trie
   (store.clj:1182-1325). It then optionally **filters false positives**:
   - The InstaQL query is compiled to a CEL predicate (`instaql-topic`,
     `server/src/instant/db/instaql_topic.clj`; query.clj:121-129). It is evaluated on the before
     and after entity images, which a Postgres trigger emits into the WAL with
     `pg_logical_emit_message('update_ents'|'delete_ents', …)`
     (`server/resources/migrations/95_log_entities_to_wal.up.sql:96, 185`; topics.clj:216-264;
     store.clj:1394-1423).
   - A **hard-coded per-customer filter keyed on a query hash `889158316`** for an `edenItem`
     query (store.clj:1336-1386). Similarly, `skip-unchanged-result` is limited to one hard-coded
     app id (query.clj:131-162).
4. **Marking and refresh.** Matching datalog queries are retracted from the cache, their InstaQL
   queries are flagged `stale?`, and `processed-tx-id`/`isn` advance (store.clj:1130-1180). The
   invalidator then enqueues `{op :refresh, session-id}` per affected socket (invalidator.clj:246-252).
   Refreshes for one session collapse to the latest in the queue (session:1520-1525). Per-app WAL
   records are also combined, up to 500 (invalidator.clj:155-177), and can be **dropped under
   backpressure** behind a flag (invalidator.clj:261-272).
5. **Recompute.** `handle-refresh!` re-runs every stale query with full permission evaluation and
   sends only the changed ones (session:468-544).

**Initial catch-up vs live.** There is no catch-up protocol. Every (re)connect re-sends `add-query`
for every live subscription and receives the **full current result** (Reactor:1635-1674).
Persisted results are shown while this happens.

**Gaps and resumption.** Nothing to resume: the protocol is "send the current result", so a gap
cannot leave a hole, only staleness until the next refresh. The sync-table path has real resumption
(`resync-table` with `tx-id` and `token`), but the server check that the transaction is still
available is commented out ("TODO(sync-table)", session:418-429).

**Compaction and GC.**

- Server: the `wal_logs` partitions are truncated periodically
  (`server/src/instant/db/model/wal_log.clj:14-48`). WAL history in S3 is partitioned and truncated
  (`server/src/instant/model/history.clj:296-330`).
- Client: the query cache is GC'd at 1 year, 1000 entries or 1 M triples (Reactor:457-480). The
  pending-mutation cleanup is described in §7.
- `queryCacheLimit` is read but never used (Reactor:303; no other references).

**Read-replica caveat.** With the `refresh-from-replica` flag, recomputes read from a replica
(session:228-232). No wait for replica LSN ≥ processed ISN was found, so freshness under replica lag
is **UNVERIFIED**.

## 10. Storage

- **Server:** Postgres (Aurora).
  - Main tables: `triples`, `attrs`, `idents`, `transactions`, `rules`.
  - Auxiliary: `app_files_to_sweep`, `wal_logs*` (partitioned, only when entity WAL logging is on),
    `sync_subs`, indexing jobs.
  - It stores **state, not an op log**. The `transactions` table only records `(id, app_id,
    created_at)` (`server/src/instant/db/model/transaction.clj:31-56`). Change history exists only
    as WAL records, shipped to S3 for webhooks and history (`server/src/instant/model/history.clj:106-186`).
  - Presence lives in Hazelcast IMaps. Files live in S3 with metadata as `$files` triples.
- **Client:**
  - IndexedDB database per app, schema version 6, stores `kv`, `querySubs` and `syncSubs`
    (`client/packages/core/src/IndexedDBStorage.ts:10-19`).
  - `querySubs[hash] = {q, eventId, lastAccessed, result:{store: triples JSON, attrsStore,
    pageInfo, aggregate, processedTxId}}` (Reactor:129-172).
  - `kv` = `pendingMutations` (Map entries), `currentUser`, local ids and OAuth scratch.
  - Writes are lazy and throttled through `PersistedObject`
    (`client/packages/core/src/utils/PersistedObject.ts`) and flushed on `beforeunload`
    (Reactor:495-507).
  - Pluggable `StoreInterface`: `InMemoryStorage`, plus React Native packages `react-native`
    (AsyncStorage), `react-native-mmkv` and `expo-sqlite` (`client/packages/*/src`).
  - So the client persists **state per query plus a log of pending ops**.

## 11. Offline and durability

- **Offline writes:** accepted, applied optimistically, persisted in `pendingMutations`, and resent
  in `order` after re-auth (Reactor:1555-1567, 1667-1672, 201-214). The `transact` promise resolves
  `enqueued` immediately (§6, §7).
- **Offline reads:** subscriptions are served from persisted query results plus the pending
  overlay. Only queries previously subscribed on this device are available. `queryOnce` rejects
  offline (Reactor:1191-1196). A brand-new query shape has no data offline.
- **Restart recovery:** the kv `pendingMutations` key is eagerly loaded. Queries are preloaded (10
  entries), then loaded per key on demand (Reactor:457-499). Attr ids in stale mutations are
  rewritten against the server catalog on reconnect (Reactor:1655-1665).
- **Durability caveat:** the persist throttle is 100 ms with an idle callback. A crash inside that
  window loses the optimistic write.
- **Identity change** wipes the queue and rejects pending writes (Reactor:2312-2346).
- **Multi-tab:** every tab has its own socket, reactor and in-memory state. They share IndexedDB.
  The only cross-tab signal is auth (Reactor:339-356). There is no leader election and no
  cross-tab live update of optimistic state; each tab learns of another's writes via the server
  round trip. Pending mutations from another tab can be re-sent on load (§7).
- Network status comes from `WindowNetworkListener` (online/offline events), or the RN NetInfo
  wrapper (`client/packages/core/src/WindowNetworkListener.js`, Reactor:386-417).

## 12. Transports

- **WebSocket:** primary (`client/packages/core/src/Connection.ts:66-118`).
- **SSE plus HTTP POST:** fallback. If the WebSocket never received a message on the last attempt,
  the next attempt uses SSE (Reactor:1820-1826). Messages go up via POST with an `sse-token`
  (Connection.ts:125-230). The server verifies the token hash in constant time (session:1251-1261).
- **Reconnect:** linear backoff, +1 s per attempt, capped at 10 s, reset to 0 on `init-ok`
  (Reactor:1820-1845, 646). No reconnect while offline. A new socket is always created on network
  change, and the old one is closed explicitly (Reactor:1878-1938).
- **HTTP:** the admin SDK uses REST plus an SSE subscribe (`client/packages/admin/src/subscribe.ts`),
  and auth, storage and streams use REST.
- **P2P (BLE, WebRTC, LAN):** none.

## 13. Presence, ephemeral state and blobs/files

**Rooms.** `db.joinRoom(type, id)`, with React hooks `usePresence`, `usePublishTopic`,
`useTopicEffect`, `useSyncPresence` and `useTypingIndicator`
(`client/packages/react-common/src/InstantReactRoom.ts:62-318`).

- Client ops: `join-room` with initial presence, `set-presence` (whole object merged client-side),
  and `client-broadcast {topic, data}` (Reactor:2507-2742).
- The server stores room data in a Hazelcast IMap. It diffs successive room states with
  **editscript** and sends `patch-presence` edits to supporting clients
  (ephemeral.clj:301-320; session:683-701). The client applies the `+`/`r`/`-` edits with mutative
  (Reactor:2672-2697).
- Broadcasts go to local sessions directly and to remote machines via Hazelcast (session:703-732).
- Presence is not persisted, and orphaned sessions are swept (ephemeral.clj:431-481). **No
  permission rules** apply (§4).

**Files.**

- `db.storage.uploadFile(path, file)` does `PUT /storage/upload`. Alternatively, a signed-upload-URL
  flow PUTs straight to S3 (`client/packages/core/src/StorageAPI.ts:43-140`).
- Each file is a `$files` entity (`path`, `url`, size…) and is queryable and linkable like data.
  `url` is filled at read time (instaql.clj:1054-1082).
- `$files` rules gate create, view and delete, deny by default (coordinator.clj:19-38).
- A Postgres trigger queues deleted location ids for an S3 sweeper (95_log_entities_to_wal.up.sql:17-34).

**Streams.** `db.streams.createWriteStream/createReadStream` provide durable append-only byte
streams (`$streams` + `client/packages/core/src/Stream.ts`, session:757-973) for resumable LLM
output and the like.

## 14. Errors, observability and devtools

- **Error types.** The client has `InstantError {message, hint, traceId}`, `InstantAPIError
  {status, body}`, `QueryValidationError` and `TransactionValidationError` (thrown synchronously by
  `validateQuery`/`validateTransactions` unless `disableValidation`). Server error `type`s are
  listed in §7.
- **Query errors** are delivered as `cb({error})`, and the dedupe cache is cleared so the next good
  result re-notifies (Reactor:1009-1017, 1488-1495).
- **Connection and app status:** `subscribeConnectionStatus` (`connecting|opened|authenticated|
  closed|errored`, Reactor:47-53), and `subscribeAppStatus` (`active|read-only`, with `disabled`
  surfaced as errors; Reactor:899-925, 2133-2150).
- **Logging:** `verbose` or the `instantLogs` flag enables `[send]`/`[receive]` logs, with reactor
  stats for in-flight and stored mutation counts and the transport type (Reactor:310-314, 443-449).
- **Server telemetry:** OpenTelemetry-style spans everywhere (`tracer/with-span!`), including e2e
  invalidation latency tracking from transaction to refresh send
  (`server/src/instant/util/e2e_tracer.clj`; session:469-472, 520-524). `trace-id` is returned in
  error frames.
- **Devtools:** an in-page iframe devtool for the dashboard explorer, enabled on `localhost` by
  default (`client/packages/core/src/devtool.ts:15-80`; index.ts:1033-1061). The admin SDK has
  `debugQuery`/`debugTransact`, which run rules against a user without committing and return
  per-entity check results (`client/packages/admin/src/index.ts:1357-1440`; ptx:739-748 for the
  dry-run rollback). The dashboard has a CEL sandbox (message text at exception.clj:311).

## 15. Testing

- **Shipped to users:** effectively nothing purpose-built.
  - `InMemoryStorage` is exported and can replace IndexedDB (index.ts exports).
  - `createInstantRouteHandler` exists for SSR.
  - No fake server, no in-process engine, no time control.
- **Internal:**
  - Client unit tests run on `fake-indexeddb`
    (`client/packages/core/__tests__/src/utils/PersistedObject.test.ts:1`).
  - E2E tests create a throwaway **ephemeral app** on a real backend via
    `POST /dash/apps/ephemeral {title, schema, rules}`, local or prod
    (`client/packages/core/__tests__/src/utils/e2e.ts:17-60`). That endpoint is public.
  - MSW intercepts network calls (`__tests__/src/utils/msw.ts`).
  - Server tests use Clojure fixtures (`server/src/instant/fixtures.clj`,
    `server/src/instant/util/test.clj`).
  - The admin `debugQuery`/`debugTransact` double as rule-testing tools.

## 16. Public API catalog

Signatures are as declared in the source. `S` = schema type parameter.

| Package | Export | Signature | Purpose |
|---|---|---|---|
| `@instantdb/core` | `init` | `init<S, UseDates>(config: Omit<InstantConfig<S,UseDates>,'useDateObjects'> & {useDateObjects?}, Store?, NetworkListener?, versions?, EventSourceImpl?): InstantCoreDatabase<S,UseDates>` (index.ts:984-997) | Create or reuse a client |
| core | `InstantConfig` | `{appId; schema?; websocketURI?; firstPartyPath?; apiURI?; devtool?; verbose?; logger?; queryCacheLimit?; useDateObjects; disableValidation?; Store?; WritableStream?; ReadableStream?}` (index.ts:186-204) | Config |
| core | `db.transact` | `transact(chunks: TransactionChunk \| TransactionChunk[]): Promise<TransactionResult>` (index.ts:696-700); `TransactionResult = {status:'synced'\|'enqueued'; clientId}` (index.ts:210-213) | Write |
| core | `db.tx` / `tx` / `txInit` | `tx.<etype>[id \| lookup].create\|update\|merge\|link\|unlink\|delete\|ruleParams(...)` (instatx.ts:30-58, 239-261) | Op builder |
| core | `id`, `lookup` | `id(): string` (utils/id.ts:24); `lookup(attribute: string, value: any): string` (instatx.ts:204) | Ids |
| core | `db.subscribeQuery` | `subscribeQuery<Q>(query: Q, cb: (resp: InstaQLSubscriptionState) => void, opts?: InstaQLOptions): () => void` (index.ts:730-739) | Live query |
| core | `db.queryOnce` | `queryOnce<Q>(query: Q, opts?): Promise<{data, pageInfo}>` (index.ts:910) | One-shot (online) |
| core | `db.subscribeInfiniteQuery` | `subscribeInfiniteQuery<Q>(query, cb, opts?) => {unsubscribe, loadNextPage}` (index.ts:760) | Paged |
| core | `db.subscribeAuth` / `getAuth` | `(cb: (auth: AuthResult) => void): UnsubscribeFn` / `(): Promise<User\|null>` (index.ts:787-805) | Auth state |
| core | `db.auth.*` | `sendMagicCode`, `signInWithMagicCode`, `signInWithToken`, `signInAsGuest`, `createAuthorizationURL`, `signInWithIdToken({idToken, clientName, nonce?})`, `exchangeOAuthCode`, `issuerURI`, `signOut(opts?)` (index.ts:349-510) | Sign-in |
| core | `db.subscribeConnectionStatus` / `subscribeAppStatus` | `(cb) => UnsubscribeFn` (index.ts:826-850) | Status |
| core | `db.joinRoom` | `joinRoom(type, id?, opts?): RoomHandle` (index.ts:865) with `publishTopic`, `subscribeTopic`, `publishPresence`, `getPresence`, `subscribePresence`, `leaveRoom` (index.ts:238-300) | Ephemeral |
| core | `db.storage.*` | `uploadFile(path, file, opts?)`, `delete(path)`, `upload`/`put`, `getDownloadUrl(path)` (index.ts:512-600) | Files |
| core | `db.streams.*` | `createReadStream(opts)`, `createWriteStream(opts)` (index.ts:613-652) | Durable streams |
| core | `db.getLocalId` / `shutdown` / `_syncTableExperimental` | (index.ts:702, 892, 931) | Misc / experimental table sync |
| core | `i` | `{graph, schema, entity, string, number, boolean, date, json, any}` (schema.ts:182-194) | Schema DSL |
| core | `validateQuery`, `validateTransactions`, `parseSchemaFromJSON`, `weakHash`, `coerceQuery`, `coerceToDate`, `getOps` | utilities (index.ts:1079-1110) | Validation/utilities |
| core | `IndexedDBStorage`, `StoreInterface`, `WindowNetworkListener`, `SSEConnection`, `Reactor`, `InstantStream` | classes (index.ts:1079-1260) | Pluggable internals |
| core | `InstantError`, `InstantAPIError`, `QueryValidationError`, `TransactionValidationError` | classes | Errors |
| core | `InstantRules` | type (rulesTypes.ts:86) | Rules typing |
| `@instantdb/react` | `init` | returns `InstantReactWebDatabase<S>` | React client |
| react | `db.useQuery` | `useQuery<Q>(query: Q \| null, opts?): {isLoading, error, data, pageInfo}` (`client/packages/react-common/src/InstantReactAbstractDatabase.tsx:226`, `useQuery.ts:15-123`) | Hook |
| react | `db.useAuth` / `useUser` / `useConnectionStatus` / `useAppStatus` / `useLocalId` / `useInfiniteQuery` | (InstantReactAbstractDatabase.tsx:124-470) | Hooks |
| react | `db.SignedIn` / `db.SignedOut` | `React.FC<{children}>` (InstantReactAbstractDatabase.tsx:484-520) | Auth gates |
| react | `db.room(type,id)` + `db.rooms.{usePresence, usePublishTopic, useTopicEffect, useSyncPresence, useTypingIndicator}`; `Cursors` | (InstantReactRoom.ts:62-318) | Presence hooks |
| `@instantdb/admin` | `init` | `init<S>({appId, adminToken, schema?, apiURI?})` (admin/index.ts:412) | Server client |
| admin | `db.query` | `query<Q>(query: Q, opts?: {ruleParams?, fetchOpts?}): Promise<InstaQLResponse>` (admin/index.ts:1198) | REST read |
| admin | `db.subscribeQuery` | `subscribeQuery<Q>(query, cb?, opts?)` over SSE (admin/index.ts:1264-1290) | Live read |
| admin | `db.transact` | `transact(chunks): Promise<{tx-id}>` (admin/index.ts:1317) | REST write (admin, rules skipped) |
| admin | `db.asUser` | `asUser({email} \| {token} \| {guest:true}): InstantAdminDatabase` (admin/index.ts:1172) | Impersonation (rules apply) |
| admin | `db.debugQuery` / `debugTransact` | (admin/index.ts:1357, 1419) | Rule debugging |
| admin | `db.auth.*` | `generateMagicCode`, `sendMagicCode`, `verifyMagicCode`, `createToken`, `verifyToken`, `getUser`, `deleteUser`, `signOut`, `getUserFromRequest` (admin/index.ts:491-850) | User management |
| admin | `db.storage.*`, `db.rooms.getPresence`, `db.streams.*`, `Webhooks`, `WebhooksManager` | (admin/index.ts:468-1130, 1619-1650) | Files/presence/streams/webhooks |
| `@instantdb/platform` | `PlatformApi`, `OAuthHandler`, `diffSchemas`, `convertTxSteps`, `generateSchemaTypescriptFile`, `generatePermsTypescriptFile`, `validateSchema`, `clerkDomainFromPublishableKey`, `BackupsManager`… | (`client/packages/platform/src/index.ts:58-150`) | Management / migrations |
| server (wire) | WS `/runtime/session?app_id=`, SSE `/runtime/sse`, `POST /admin/query`, `POST /admin/transact`, `POST /runtime/oauth/id_token`, `PUT /storage/upload`, `POST /dash/apps/ephemeral` | (Reactor:63-106; admin/routes.clj:152,277; runtime/routes.clj:769; storage/routes.clj:72) | Endpoints |

Other framework packages (`solidjs`, `svelte`, `vue`, `react-native`, `expo-sqlite`, `mcp`, `cli`,
`python`) wrap the same core and are not catalogued per export.

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

**Steal**

1. **Coarse-before, refined-after topics** (§9). Record a pessimistic subscription *before* running
   the query, then narrow it with the bound ids afterward (query.clj:36-52; datalog.clj:306-411).
   This is a cheap, provably race-free way to know which subscriptions a write touches. In a mesh,
   the same idea decides which peers need a fan-out.
2. **Optimistic state as a read-time overlay, keyed by a server watermark** (§6, §7). Never mutate
   the confirmed store. Re-apply pending ops whose `tx-id` is missing or `> processedTxId`. Delete a
   confirmed op once every view has passed its `tx-id` (Reactor:1404-1464, 1676-1696). Rollback is
   then just "delete the entry". This fits a device that receives authority confirmations out of
   order.
3. **Permission dependencies as invalidation topics** (§4). `data.ref` lookups run through the same
   reactive datalog path, so a rule's inputs invalidate the query. Also worth taking:
   **create-checks after the write, inside the same DB transaction**, so a rule can traverse the
   new graph and the transaction still rolls back on failure (ptx:719-748).
4. **CEL partial evaluation into query filters** (cel.clj:1522-1600; instaql.clj:2155-2273). Rules
   push down into the query where possible, and the per-row post-filter is the fallback.
5. **Server-side JSON deep-merge at commit** (§8). It gives field-level merge without a CRDT for
   nested settings blobs.
6. **ISN = (slot_num, LSN)** (isn.clj:1-45): a monotonic authority clock that survives a database
   migration.

**Avoid**

1. **Timeout ⇒ reject and drop** (§7, Reactor:1603-1630). A write the server may still commit is
   reported as failed. An authority mesh must keep the op until it hears an explicit verdict.
2. **`enqueued` promises that cannot carry a later rejection** (§6, §7). The author loses the error
   for exactly the offline writes that most need it.
3. **No server-side idempotency key** (§7). Resend after a lost ack re-executes, and `create` mode
   then fails spuriously. A mesh that relays the same op along many paths needs dedup by op id at
   the authority.
4. **Whole-result refresh per query** (§5, §9). Full results do not scale to BLE or mesh bandwidth.
   Send triple or row deltas against a cursor, as the experimental sync-table does.
5. **Default-allow rules and unpermissioned rooms** (§4, §13).
6. **Hard-coded per-customer query hashes and app ids in the hot path** (store.clj:1336-1386;
   query.clj:131-162), plus many behavior-changing flags. Optimizations should be expressed in the
   model, not keyed to tenants.
7. **Per-tab sockets with blind resend of stored mutations** (§11). Elect a leader per device.
8. **Op-type grouping that reorders steps inside a transaction** (transaction.clj:639-653). Users
   expect step order.

**Open questions**

1. Replica-lag safety of `refresh-from-replica` (§9). No LSN wait was found.
2. A revoked refresh token stays valid for the socket's lifetime (§3). Is this acceptable for us?
3. Can `combine-transact` coalescing (§6) drop a write whose permissions differ from the surviving
   one? The coalescing only compares step shape and ignores `rule-params`.
4. How should time-dependent rules (`request.time`) invalidate? No time topic exists, so a
   `view` rule that expires does not push a refresh (§4, §9).
5. What is the exact published version for this commit (header)?
