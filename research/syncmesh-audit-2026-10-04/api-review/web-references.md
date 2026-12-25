# Primary-source review of client API design

**Naming update:** comparisons below record the candidates reviewed. The selected proposal now retains `$` on SyncMesh-owned client members; see [the current naming rule](../api.md#2-recommended-client-shape). Upstream API spellings are unchanged.

Reviewed on **4 October 2026**. This is a design-evidence review, not implementation validation. Sources below were freshly fetched from their official documentation sites; snippets are transcribed excerpts with formatting normalized. No dependencies were installed, application code executed, or tests run. Temporary responses are under `/tmp/syncmesh-web-review`; the excerpts and exact links here are the durable evidence.

## Findings that change the proposal

1. **One owned client is supported; the exact SyncMesh wrapper is our decision.** Instant puts queries, writes, auth, files and rooms on one `db`. Zero separates declarations from one runtime and lets its React provider own lifecycle. Jazz's current alpha adds a session owner. These support reducing `api` / `$mesh` / `app = syncmeshReact(api)` ceremony. They do not prove that copying any one upstream shape is right for SyncMesh.
2. **Keep the application ID contract separate from engine metadata.** Drizzle can return a database/schema-generated ID. Zero and LiveStore generate example IDs with ordinary application-side `crypto.randomUUID()`. TanStack extracts keys from rows using `getKey`. None of those examples justifies encoding SyncMesh signing identity into the application's `id`. Conversely, PowerSync automatically imposes a text `id`, and Instant has its own graph entity IDs; those are counterexamples to universal arbitrary-key support, not justification for adding the same constraint here.
3. **Mutation acknowledgment is not query visibility or a business outcome.** Zero explicitly distinguishes `.client`, `.server`, and replication back to the client. Electric's TanStack adapter waits for the returned transaction ID in its stream. PowerSync distinguishes completing upload queue entries from reporting validation rejection. A pleasant common API must retain these distinctions internally and expose them when the interaction needs them.
4. **Do not claim that a successful Zero mutator returns the created row.** Its current documentation explicitly says successful mutators cannot yet return data. Drizzle's `.returning()` supports the handler-local row-return example; SyncMesh must establish its own transport, durable result and replay contracts.
5. **Documentation itself needs review.** Zero's current waiting example inserts `crypto.randomUUID()` and then reads the unrelated literal `'issue-123'`. Copying the source verbatim would reproduce the user's ID-provenance complaint. TanStack's latest quick start uses `DbClient`/`collectionOptions`, while its latest Electric collection page still starts with `createCollection`. These are useful sources with real internal inconsistencies, not unquestionable templates.
6. **Current does not mean stable.** Jazz's fetched upgrade page explicitly covers `jazz-tools@2.0.0-alpha.55` through `alpha.58`, including wire-protocol breaks. Its SQL schema/session model must be labeled v2 alpha and not mixed with historical CoValue examples. LiveStore's quick start explicitly scaffolds from `docs/stable`. The linked TanStack pages are unversioned `latest`; publication/version compatibility was not inferred from that label.
7. **The old walkthrough is broad but not complete.** Runtime configuration is hidden in `deployment.js`; documents use an undefined `change`; drafts and recovery are mostly prose; attachment downloading, cancellation/retry, link failure and cleanup are not demonstrated. Calling these sections end-to-end examples overstates what readers can trace.

### Release-channel cross-check

The npm registry metadata was separately read on 2026-10-04, without installing packages. A distribution tag is evidence of the published channel, not proof of production suitability or that every current documentation snippet compiles against it.

| Registry source | `latest` | Other relevant channel | Implication |
| --- | --- | --- | --- |
| [`jazz-tools`](https://registry.npmjs.org/jazz-tools) | `0.20.19` (2026-07-03) | `alpha: 2.0.0-alpha.58` (2026-09-30) | The fetched v2 documentation targets the alpha lineage, not the registry's latest release |
| [`@orpc/client`](https://registry.npmjs.org/@orpc/client) | `1.15.4` (2026-09-23) | `beta: 2.0.0-beta.42` (2026-10-04) | The fetched page's explicit `@beta` install matters; do not silently upgrade SyncMesh's dependency or assume v1 compatibility |
| [`@tanstack/db`](https://registry.npmjs.org/@tanstack/db) | `0.11.3` (2026-10-02) | — | Docs still need to be reconciled against the specific published API; the two latest guides show different construction shapes |
| [`@tanstack/react-db`](https://registry.npmjs.org/@tanstack/react-db) | `0.5.3` (2026-10-02) | — | Separate package version; do not conflate core and React package numbers |
| [`@livestore/livestore`](https://registry.npmjs.org/@livestore/livestore) | `0.4.0` (2026-06-02) | `dev: 0.5.0-dev.0` (2026-08-24) | Stable scaffold branch and active development channel are different evidence |
| [`@rocicorp/zero`](https://registry.npmjs.org/@rocicorp/zero) | `1.9.0` (2026-08-14) | `canary: 1.11.0-canary.23` (2026-10-02) | Current unversioned docs must not be assumed to describe only `latest` |

No package code was executed to establish cross-version compatibility; none is claimed here.

## 1. Zero: descriptors, lifecycle ownership and separate outcomes

Sources, all retrieved 2026-10-04:

- [React setup](https://zero.rocicorp.dev/docs/react)
- [Queries](https://zero.rocicorp.dev/docs/queries)
- [Mutators](https://zero.rocicorp.dev/docs/mutators)
- [Authentication](https://zero.rocicorp.dev/docs/auth)
- [Connection and offline limits](https://zero.rocicorp.dev/docs/connection)
- [Schema](https://zero.rocicorp.dev/docs/schema)

The React setup explicitly says `ZeroProvider` creates and destroys instances reactively. Its props include `userID`, `auth`, `context`, `cacheURL`, `schema`, and `mutators`. Changing a token string refreshes auth in place; adding/removing auth or changing `userID` recreates the instance. Passing an existing instance has a different ownership contract:

```tsx
// Source excerpt: in this mode the provider supplies context only.
<ZeroProvider zero={zero}>
  <App />
</ZeroProvider>
```

This is useful evidence for a single clearly owned SyncMesh client and an explicit distinction between a provider that owns a runtime and one that merely supplies it. It is not evidence that a process-global singleton is safe for SSR or multiple accounts.

The query surface distinguishes declaring a query from consuming it:

```tsx
const [posts] = useQuery(
  queries.posts.byStatus({status: 'draft'})
)
```

```ts
const results = await zero.run(
  queries.issues.byPriority('high'),
  {type: 'complete'}
)
```

`run()` without the option returns currently available client data. Query subscriptions return local data immediately and receive authoritative results asynchronously. The docs say to show a not-found result only when the query result is `complete`; empty local cache is insufficient. Conditional hooks accept `undefined` until an input exists. Framework-neutral consumers use `zero.materialize(query)`, `.data` and `.addListener(...)`.

The mutation result evidence is explicit:

```ts
const clientRes = await write.client
const serverRes = await write.server
```

These are excerpts from the waiting examples; each result can have `type === 'error'`. The source says: “The server acknowledged the mutation, but its Postgres changes may not have replicated to this client yet.” It also says: “There is not yet a way to return data from mutators in the success case.” Do not invent a returned created row for Zero.

**Source defect to avoid:** that same example constructs a random inserted ID and then queries `'issue-123'`. The waiting semantics are explained in prose, but the ID flow in the example is wrong. In our own guide a creation result or the actual generated input must supply every subsequent row ID.

Auth arguments are not credentials: query parameters are user-controlled; authoritative context comes from server-validated credentials. `userID` segregates client storage, but does not itself prove identity.

**Analogy limit:** the connection page says Zero does not support general offline writes. Writes are queued in `connecting`, then rejected in `disconnected`, `error`, and `needs-auth`; reads of synced data continue. Its default connection timeout is one minute. Copying its optimistic UX does not give SyncMesh durable indefinite offline mutation semantics or peer-to-peer admission.

## 2. LiveStore: application events, derived views and honest feature boundaries

Sources, all retrieved 2026-10-04:

- [React web quick start](https://docs.livestore.dev/getting-started/react-web/)
- [Todo workspaces example](https://docs.livestore.dev/building-with-livestore/examples/todo-workspaces/)
- [Presence](https://docs.livestore.dev/patterns/presence/)
- [File management](https://docs.livestore.dev/patterns/file-management/)

The current quick start is grounded in the `docs/stable` scaffold branch. It declares SQLite tables, typed named events, and materializers. The application table's `id` is declared as `State.SQLite.text({ primaryKey: true })`; creation supplies an application-generated value:

```ts
store.commit(
  events.todoCreated({ id: crypto.randomUUID(), text: newTodoText }),
  events.uiStateSet({ newTodoText: '' }),
)
```

This is the quick start's form example: `newTodoText` comes from its client-document UI state. It does not obtain a row primary key from replication identity. A materializer turns `v1.TodoCreated` into `tables.todos.insert({ id, text, completed: false })`. Event versioning is visible in the declaration.

The same guide builds a stable query description from a filter and consumes it through one store:

```ts
const visibleTodos$ = queryDb(
  (get) => {
    const { filter } = get(uiState$)
    return tables.todos.where({
      deletedAt: null,
      completed: filter === 'all' ? undefined : filter === 'completed',
    })
  },
  { label: 'visibleTodos' },
)

const visibleTodos = store.useQuery(visibleTodos$)
```

Boot still has real obligations: OPFS adapter, worker/shared worker, schema, store identity, and registry/provider ownership. The guide factors these into `useAppStore()` rather than asking every component to rebuild them. This supports keeping detailed runtime wiring in one inspectable module, not concealing it behind an unexplained import.

Presence docs say: “LiveStore doesn’t yet have any built-in presence functionality.” File-management docs say it has no built-in file management, recommending metadata in LiveStore and bytes elsewhere; the example is `// TODO (contribution welcome)`. Neither page supplies evidence for a complete built-in document/presence/blob API in SyncMesh.

**Analogy limit:** deterministic event materializers are not automatically row-level authorization, arbitrary side-effect handlers, or an authority-command protocol. LiveStore's example is useful for separating events, persisted state and local UI state; it is not permission to execute nondeterministic application logic during replicated replay.

## 3. Jazz v2 alpha: session ownership and explicit local results

Sources, all retrieved 2026-10-04:

- [Client setup](https://jazz.tools/docs/getting-started/client-setup)
- [Sessions](https://jazz.tools/docs/auth/sessions)
- [Defining tables](https://jazz.tools/docs/schemas/defining-tables)
- [Queries](https://jazz.tools/docs/reading/queries)
- [Writing data](https://jazz.tools/docs/writing/writing-data)
- [Upgrade from alpha.55](https://jazz.tools/docs/reference/upgrading-from-alpha-55)
- [FAQ](https://jazz.tools/docs/faq)

**Version qualification:** the upgrade page explicitly identifies `2.0.0-alpha.55`, `alpha.56` and `alpha.58`. It documents moving `s.ref(...)` to explicit UUID columns plus `s.rel(...)`, context changes, and wire compatibility. Treat the following as current v2 alpha design evidence. Do not combine it with older Jazz CoValue/group APIs or claim stable production maturity from the documentation being current.

The source's top-level setup now says “Configure one session”:

```tsx
export function LocalFirstAuthApp({ config }: { config: JazzSessionConfig }) {
  return (
    <JazzSessionProvider config={{ ...config, initial: "local-first" }}>
      <TodoApp />
    </JazzSessionProvider>
  );
}
```

The session owns account selection and client replacement. The docs distinguish `useSession()` (the open context's identity) from `useJazzSession()` (the owning lifecycle, transition state, errors and commands). SyncMesh should document equivalent ownership; it need not copy two hook names.

The write contract is unusually clear: ordinary writes return `MutationResult` immediately with `value`, `txId` and `wait(...)`. `insert`/`restore` return a local row; `upsert`/`update`/`delete` return `undefined`. `txId` is a promise for committed transaction identity and is not evidence of reaching a server. Waiting on a transaction happens at the transaction result, not every constituent write.

```ts
const session = db.getAuthState().session;
const accountId = session?.user.account;
const todos = accountId ? await db.all(app.todos.where({ owner_id: accountId })) : [];
```

This is an actual session-to-query ID path. Jazz separately stamps `$createdBy` / `$updatedBy`; application ownership columns do not replace protocol authorship. However, its UUID-oriented row model is not proof that it preserves arbitrary Drizzle primary-key shapes.

Reads distinguish one-shot `db.all(query)`, subscriptions `db.subscribe(query, listener)`, and framework hooks. React `useAll` exposes `{ data, isLoading, error }`. Its single-result documentation separates `undefined` while loading from `null` when no readable row matches. Relations are explicit named traversals; the docs warn a declared relation does not prove the target exists, is synchronized, or is readable.

**Analogy limit:** Jazz's global acceptance/permission decisions rely on its authority. A peer mesh cannot claim the same remote tier without naming who is authoritative. The alpha upgrade docs also demonstrate why compatibility, migration and stale clients must be part of the API guide, not a footnote.

## 4. Instant: cohesive product features, with product-specific IDs

Sources, all retrieved 2026-10-04:

- [Initialization](https://www.instantdb.com/docs/init.md)
- [Queries](https://www.instantdb.com/docs/instaql.md)
- [Transactions](https://www.instantdb.com/docs/instaml.md)
- [Infinite queries](https://www.instantdb.com/docs/infinite-queries.md)
- [Presence and topics](https://www.instantdb.com/docs/presence-and-topics.md)
- [Storage](https://www.instantdb.com/docs/storage.md)

One constructed `db` serves reads, writes, auth, rooms and storage. The exact setup is `init({ appId: APP_ID, schema })`; the application ID identifies backend configuration and is not a row ID. The docs recommend exporting the client from one utility module, and state that repeated `init` calls for the same app ID share a connection.

```ts
const { isLoading, error, data, pageInfo } = db.useQuery(query);
```

Query nesting expresses relationships, while pagination exposes actual cursors. Its next-page example obtains the cursor from the previous response:

```ts
const loadNextPage = () => {
  const endCursor = pageInfo?.todos?.endCursor;
  if (endCursor) {
    setCursors({ after: endCursor, first: pageSize });
  }
};
```

`useInfiniteQuery` returns `canLoadNextPage` and `loadNextPage`. The docs explicitly describe live insertion/deletion behavior and say changing any part of the query resets to the first page. The vanilla API returns `{ unsubscribe, loadNextPage }` from `db.subscribeInfiniteQuery(...)`. This is stronger example coverage than merely showing `{ pages: true }`: a guide must show how changing filters invalidates a cursor and how the consumer stops observing.

Mutations use `db.transact(...)`; docs distinguish strict `.create(...)`, default-upsert `.update(...)`, and `.update(..., { upsert: false })`. Transaction batches are documented as atomic. Its imported `id()` generates graph entity IDs. That constraint belongs to Instant's data model and is **not** an argument for `mesh.newKey()` inside an arbitrary application schema.

The file guide demonstrates an actual returned-ID-to-relationship chain:

```ts
const { data } = await db.storage.uploadFile(path, file);
await db.transact(db.tx.profiles[profileId].link({ avatar: data.id }));
```

These two consecutive statements are from the source's upload-image function; the surrounding example gets `path` from the authenticated user's ID and the file from its caller. Upload success and linking are separate operations. This supports showing attachment IDs and file identity separately, with a link-failure cleanup path. It does not supply content-addressed peer custody semantics.

Rooms are obtained with `db.room(roomType, roomId)`, presence through `db.rooms.usePresence`, and topics through `usePublishTopic` / `useTopicEffect`. The source distinguishes persisted database transactions, current ephemeral presence and fire-and-forget topic events. The same composer can use all three without pretending they have one persistence contract.

**Analogy limit:** Instant owns an integrated backend, graph schema, auth and storage service. A pluggable mesh cannot inherit those guarantees from similar method names. These sources are interface evidence, not a recommendation to depend on its hosted service.

## 5. PowerSync: stable database surface, explicit backend connector

Sources, all retrieved 2026-10-04:

- [JavaScript Web SDK](https://docs.powersync.com/client-sdks/reference/javascript-web.md)
- [Reading data](https://docs.powersync.com/client-sdks/reading-data.md)
- [Writing data](https://docs.powersync.com/client-sdks/writing-data.md)
- [Backend connector](https://docs.powersync.com/configuration/app-backend/client-side-integration)
- [Writing client changes](https://docs.powersync.com/handling-writes/writing-client-changes)

The Web SDK constructs `new PowerSyncDatabase({ schema, database: { dbFilename } })` and then connects a backend connector. The connector implements `fetchCredentials()` and `uploadData()`. These are runtime integration responsibilities, not parameters every business operation repeats.

```ts
const stream = db.watch('SELECT * FROM todos WHERE list_id = ?', [listId]);
for await (const todos of stream) {
  console.log(todos);
}
```

One-shot reads use `get`, `getOptional` and `getAll`; writes use `execute` and `writeTransaction`. The public Web SDK documents abort signals for stopping watch queries. Query execution over SQLite is distinct from having subscribed to enough remote data for the view.

The schema source explicitly says the SDK automatically creates an `id` column of type `text`; applications do not declare it. This is an important **non-transferable constraint**: do not cite PowerSync as evidence that a sync engine already preserves every arbitrary business key untouched.

The SDK queues local SQL mutations. Upload callbacks run automatically while connected; throwing retries the same queued work. The source warns that completing an upload without awaiting `.complete()` leaves entries pending. For permanent domain rejection, it recommends returning a success transport response and carrying rejection separately, including a synced outcome table if necessary. Thus queue progress cannot be presented as domain success.

The write endpoint must apply the source-database write synchronously before acknowledgment; acknowledging and only later queueing the source write can cause local optimistic data to disappear until CDC catches up. This supports an explicit accepted-versus-materialized distinction.

**Analogy limit:** PowerSync resolves against a canonical source database. That is evidence for a SyncMesh authority/CDC integration, not peer convergence, arbitrary mutable-state offline admission, or business command cancellation.

## 6. Electric and TanStack DB: separate source transport from view composition

Sources, all retrieved 2026-10-04:

- [Electric TypeScript client](https://electric.ax/docs/sync/api/clients/typescript)
- [TanStack DB quick start](https://tanstack.com/db/latest/docs/quick-start)
- [TanStack DB overview](https://tanstack.com/db/latest/docs/overview)
- [TanStack live queries](https://tanstack.com/db/latest/docs/guides/live-queries)
- [TanStack Electric collection](https://tanstack.com/db/latest/docs/collections/electric-collection)

Electric's own “Clean API pattern” constructs a `ShapeStream` for an application endpoint and a `Shape` for materialization:

```ts
const stream = new ShapeStream({
  url: `http://localhost:3001/api/items`,
})
const shape = new Shape(stream)
shape.subscribe((data) => console.log(data))
```

The server controls table/filter/authorization. A stream transports messages; a shape materializes rows. This is good adapter-layer separation, but asking every application screen to build both would be needless ceremony if SyncMesh already has typed domain queries.

The current TanStack quick start uses:

```ts
const queryClient = new QueryClient()
const dbClient = new DbClient({ queryClient })
```

It defines stable descriptors with `collectionOptions(...)`, materializes them with `useDbClient().collection(todoCollection)`, and consumes `useLiveQuery({ query: q => ... })`. `getKey: item => item.id` extracts application identity. The example creates a row with `crypto.randomUUID()`, and updates an existing row with `todosCollection.update(todo.id, draft => ...)`.

The live-query documentation includes filtering, sorting, joins, nested queries, grouping/aggregations, pagination, and limits on what opaque callbacks the query compiler can analyze. This supports showing list, board, grouped counts, relationships and paging as real read models. It does not mean SyncMesh must replace its existing Drizzle procedure handlers with another query language.

The Electric collection guide explains the write/reconciliation barrier through this actual handler excerpt:

```ts
onInsert: async ({ transaction, collection }) => {
  const newItem = transaction.mutations[0].modified
  const response = await api.todos.create(newItem)
  await collection.utils.awaitTxId(response.txid)
}
```

`api.todos.create` is application code in the upstream example. `awaitTxId` is the integration primitive. The documentation says this prevents the optimistic update from being removed before its corresponding streamed state arrives. That is evidence for a source-qualified reconciliation barrier, not for equating a row ID, operation ID and database transaction ID.

**Version/readiness caveat:** the same latest Electric page's constructor is still `createCollection(electricCollectionOptions(...))`, whereas the latest quick start has `DbClient`/descriptors. Record which page a snippet came from. These pages do not establish a single compatible released package version; do not silently assemble them into one runnable guide or call the newest shape stable.

**Analogy limit:** TanStack DB supplies collections and view composition; its adapter determines persistence, durability and networking. An optimistic collection mutation does not by itself prove durable offline persistence. Electric provides a Postgres read path; mutation semantics remain application/backend responsibilities.

## 7. Drizzle and oRPC: build on existing application vocabulary

Sources, retrieved 2026-10-04:

- [Drizzle insert](https://orm.drizzle.team/docs/insert)
- [oRPC client-side clients](https://orpc.dev/docs/client/client-side)
- [oRPC error handling](https://orpc.dev/docs/error-handling)

Drizzle documents omitting defaulted fields and returning the actual inserted data:

```ts
await db.insert(users).values({ name: "Dan" }).returning();
await db.insert(users).values({ name: "Partial Dan" }).returning({ insertedId: users.id });
```

This supports a **proposed SyncMesh application handler** that applies the application's declared default, obtains the actual row ID, and returns it. It does not establish that today's owned-key admission accepts that ID, that every adapter supports identical `RETURNING` behavior, or that replay reruns the default safely. Defaults generated during original authoring must travel as concrete committed values; they must not generate different IDs on each receiver.

oRPC builds a typed procedure client over a link, and invokes domain methods as ordinary calls:

```ts
const pong = await client.ping()
```

Its docs explicitly say a client is an object-like structure, showing separately linked clients grouped on one object. This supports `client.api.issues.create(...)` as a vocabulary-preserving composition choice. It does not dictate the namespace name `api` or add database, sync, durable command or live-query semantics to ordinary RPC.

The fetched client page's installation example uses `@orpc/client@beta`; this review makes no stability claim about that specific documented surface. Error/result shape should remain consistent with SyncMesh's current `Result` convention rather than borrowing thrown errors merely because an upstream snippet uses them.

## Assessment of the proposed single-client candidate

**Candidate under review, not an implemented or upstream-mandated API:** `client.api` holds application procedures; `client.session`, `client.operations`, `client.presence`, `client.documents`, `client.files`, `client.sync` and `client.status` provide runtime services. `const { api } = client` keeps component calls short.

This is a defensible correction because it keeps business procedure names while separating them from runtime namespaces without `$` escapes. `createClient` should create the single lifetime owner. A React provider should receive that owner and explicitly state whether unmount closes it. A script should await one documented startup result. The guide should not then introduce a second nominal “app client” solely to access hooks.

Points to resolve before presenting it as a finished design:

- **`session` versus `auth`:** session should describe account/lifecycle; the provider configuration supplies authentication. Do not duplicate sign-out and account-switch commands in both namespaces without distinct responsibilities.
- **`status` versus `sync`:** a status snapshot reports facts; sync methods act on connection/materialization. A global status must not certify an individual query complete.
- **`files` versus blobs:** `files` is clearer for upload/download consumers, but a file/attachment record is not necessarily a content-addressed blob. If advanced blob custody remains, expose it deliberately rather than renaming bytes and metadata into one ambiguous thing.
- **Procedure descriptors:** preserving `useLiveQuery(api.issues.list(input))` is supported by Zero's separation of question and consumer. Document whether this constructs an inert descriptor, starts work, or is a thenable; accidental execution during render must not be left to inference.
- **Writes:** the ordinary save flow should expose the local result directly enough to navigate with its returned row ID. Advanced users retain operation identity and synchronization evidence. Authority commands need a separate persisted pending/accepted/rejected model and cannot masquerade as synchronous local writes.
- **Scopes:** the runtime can bind discovered partition information once, but domain calls still carry the actual business scope or an explicitly owned scope context. Removing every scope parameter without stating ownership creates account/workspace leakage risks.
- **Compatibility:** this is a breaking candidate. Show current syntax beside replacement syntax, list preserved contracts, and enumerate unresolved protocol work. Do not imply a documentation rename fixes current admission or storage behavior.

## Completeness standard for the revised examples

“Exhaustive” should mean coverage against a visible inventory of public surfaces and application journeys. Each row needs the current API, proposed correction, exact data source, result/error states and ownership—not just an isolated method name.

| Journey | Minimum connected evidence required | Useful precedent; limitation |
| --- | --- | --- |
| Boot and disposal | Real adapter/config inputs, one owner, opening/failure, shutdown, caller-owned resource rule | Zero provider ownership; LiveStore worker/registry setup |
| Login and switch | Source of verified account, refresh, expiry, persisted data isolation, old subscription cleanup | Zero auth; Jazz alpha session owner |
| Discover/create/join workspace | Directory response to selected row to scoped query; empty/offline cases; invitation result | Must be application service; no vendor SDK supplies this domain automatically |
| Create and navigate | Business form input, actual schema default or accepted domain key, insertion result, same ID in detail route | Drizzle `returning`; Zero's broken literal example is a warning |
| List and alternate views | Same schema across filtered list, my-work, search, grouped board/count, detail relationships | TanStack composition; Zero named queries |
| Paging | Deterministic ordering, cursor from actual result, next/previous, filter reset, live-row movement, bounded retained state | Instant cursor/infinite docs; no invented cursor strings |
| Detail absence | Opening, partial empty, readable missing, forbidden/deleted only when distinguishable | Zero completeness; Jazz missing relations |
| Mutations | Edit, delete, bulk/transaction, undo semantics, local error, later correction, creation conflict | Zero local/server separation; Instant atomic batches |
| Authority command | Durable enqueue, return to screen, restart list, outcome lookup, accepted-but-not-yet-materialized, retry/cancel races | No single cited SDK proves the full proposed SyncMesh protocol |
| Rich documents | Schema field to fetched row to real engine edit command, dirty/save/error, remote update, unmount/reopen | Existing local driver is authoritative; do not substitute imaginary generic CRDT calls |
| Presence | Derived room/topic identity, initial state, publish, peers, unsubscribe/clear/TTL, reconnect | Instant; LiveStore explicitly lacks built-in presence |
| Attachments | File picker, bytes saved, ID returned, metadata link, progress, retry/cancel, another device download, link failure and orphan cleanup | Instant returns file ID; no content-addressed custody guarantee |
| Drafts | Restore actual draft, field update, submit linkage, failure preservation, successful cleanup, account isolation | LiveStore client-document UI state; recovery is application-specific |
| Runtime recovery | Enumerate actual blocked work, selected record supplies ID, retry/explain, schema/auth/storage blockers, reset boundaries | PowerSync queue outcomes; SDK-specific mechanism must be established locally |
| Other consumers | One-shot read, live non-React observer with explicit cleanup, React provider, server/request isolation | Zero, PowerSync, Instant vanilla subscriptions |
| Migrations and limits | Current-to-proposed table, unsupported features, retained intent across upgrades, known unresolved design points | Jazz alpha wire break; latest documentation is not stable package evidence |

The existing documents name many of these topics, but naming them is not completing their examples. The revised guide should label intentionally omitted application helpers, define the helpers that hide important integration behavior, and mark unresolved features as unresolved. An upstream code block with an unexplained ID or a TODO is not acceptable evidence that our own example is complete.
