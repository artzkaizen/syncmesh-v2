# Local source review: API composition, identity, and client ergonomics

**Naming update:** comparisons below record the candidates reviewed. The selected proposal now retains `$` on SyncMesh-owned client members; see [the current naming rule](../api.md#2-recommended-client-shape). Upstream API spellings are unchanged.

Reviewed 2026-10-04. This is primary-source research for the API redesign, not a claim that the proposed interfaces exist in SyncMesh. No application code, installation, builds, or tests were run for this review. Code below is either identified upstream code or explicitly labeled a design sketch.

## Evidence boundary and repository inventory

These upstream repositories were already present locally. Each had no tracked modifications when inspected. A revision is a reproducible local source baseline, **not a claim that it is the latest release**. In particular, Zero and Jazz here predate the October web research; their APIs must not be blended with another version's documentation.

| Source alias | Local repository | Revision inspected |
| --- | --- | --- |
| `livestore` | `/Users/jeffersonchukwuka/Developer/playground/livestore` | `c943d9bda6fc1bb8a7ccebc453a85a32913af3b6` (2026-05-15) |
| `zero` | `/Users/jeffersonchukwuka/Developer/playground/syncmesh/syncmesh/internal/exisiting/rocicorp` | `55853dce7cdb2a2cd482bc542c1f70d7db8bacd6` (2026-02-20) |
| `jazz` | `/Users/jeffersonchukwuka/Developer/playground/syncmesh/syncmesh/internal/exisiting/jazz` | `d612165acff51728179859607d73406b2e7efbc6` (2026-05-11) |
| `tanstack-db` | `/Users/jeffersonchukwuka/Developer/kaitosec/.repos/tanstack-db` | `4c5a8de61843d6964a2580aded8a2d027b78e135` (2026-09-24) |
| `drizzle` | `/Users/jeffersonchukwuka/Developer/kaitosec/.repos/drizzle-orm` | `15454dbe49d827c6081f3d0231e2e7985e517295` (2026-09-21) |
| `orpc` | `/Users/jeffersonchukwuka/Developer/kaitosec/.repos/orpc` | `91b8d73ac5611da819e8cdb988f82cec18ac1564` (2026-09-25) |
| `syncmesh` | Current worktree | Base `638eed6020d34540b35c4b0777b27cb75cc28f59`; current source inspected |

Additional resources located: older LiveStore clone in `Developer/playground/local-first/livestore`; local integration applications in `Developer/waypoint-livestore-spike`, `Developer/zero/hello-zero`, and `Developer/zero/ztunes`; further oRPC and TanStack DB snapshots in `Developer/playground/syncmesh/.research-sources/2026-09-06`. The source stash spelled `internal/exisiting` also contains Automerge, automerge-repo, Reflect, Iris, and libp2p. Those were located but not reviewed here. Instant, standalone Electric Sync, and PowerSync upstream clones were **not located in the bounded inventory**. This is not evidence that none exist elsewhere. Electric's TanStack DB integration is reviewed below and must not be misrepresented as an audit of Electric itself.

In the citations below, paths prefixed by an alias resolve relative to the exact repository above; line numbers refer to these revisions.

## 1. IDs: application data and synchronization metadata are different objects

### LiveStore: generate application identity before the deterministic event is materialized

The upstream TodoMVC example declares an ordinary text primary key and includes it in its creation event. The UI chooses `crypto.randomUUID()`. The materializer copies the supplied value. No client identity is assigned to a todo.

```ts
// Upstream: examples/web-todomvc/src/components/Header.tsx:18
store.commit(
  events.todoCreated({ id: crypto.randomUUID(), text: newTodoText }),
  events.uiStateSet({ newTodoText: '' }),
)
```

The corresponding `livestore:examples/web-todomvc/src/livestore/schema.ts:5` declares `id: State.SQLite.text({ primaryKey: true })`; line 24 declares the event input; line 49 inserts its `{ id, text }`. `livestore:examples/web-todomvc/src/components/MainSection.tsx:29` reads `visibleTodos`; lines 33–36 obtain a selected row by its existing ID; line 47 passes that ID to the delete event. This is a traceable create → query → select → update/delete flow.

`livestore:docs/src/content/docs/patterns/auth.mdx:81` explicitly distinguishes library-managed `clientId` from application-managed user identity. Its `storeId: 'app-root'` in `examples/web-todomvc/src/livestore/store.ts:27` identifies the example's store; it is not a primary key generator or a demonstration of multi-tenant provisioning.

**SyncMesh consequence:** a generated business ID must enter the replicated payload as the application's value, with generation semantics explained at the application/schema boundary. Replaying the same creation must not generate another ID. A device ID, operation ID, room ID, subscription key, and row primary key must not share a vague `newKey()` API.

### Drizzle: schema-owned defaults and returning inserted rows

`drizzle:drizzle-orm/src/column-builder.ts:252` documents and implements `$defaultFn`: it supplies an insertion-time value in Drizzle ORM. It explicitly does **not** create a database default through Drizzle Kit. `drizzle:drizzle-orm/src/sqlite-core/query-builders/insert.ts:253` implements `.returning()`, including selected fields.

The following is a composed Drizzle example supported by those methods, not a SyncMesh procedure:

```ts
import { sqliteTable, text } from 'drizzle-orm/sqlite-core'

const issues = sqliteTable('issues', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  title: text('title').notNull(),
})

// `db` is the application's existing SQLite Drizzle connection.
const [issue] = await db.insert(issues).values({ title }).returning()
// A successful single insert supplies issue.id to navigation and later writes.
```

This example is not a claim that SyncMesh supports every Drizzle default or returning mode: its adapter and capture path must be inspected separately. Replacing `$defaultFn` with a hidden SyncMesh generator would reintroduce the ownership error. A claim of database-generated IDs must also identify whether the default is actually in DDL or only runs in the ORM.

### Zero: the application supplies a stable ID before optimistic execution

The upstream issue composer generates `nanoid()` once, passes it into the mutation, waits for the **client** result, then navigates using that same ID (`zero:apps/zbugs/src/pages/issue/issue-composer.tsx:62`). The mutator accepts `id` as ordinary validated input and inserts it (`zero:apps/zbugs/shared/mutators.ts:28,70`). It obtains `creatorID` from authenticated context at line 77, rather than allowing the caller to assert another creator.

```ts
// Condensed from upstream issue-composer.tsx:62–83.
const id = nanoid()
const result = z.mutate(mutators.issue.create({
  id, projectID, title,
  description: description ?? '',
  created: Date.now(),
  modified: Date.now(),
}))
const clientResult = await result.client
if (clientResult.type === 'error') return
onDismiss(id)
```

This is a legitimate application-selected ID pattern. SyncMesh need not require the ID in every UI call: a local application procedure can choose it and return it. However, replay, retry, and idempotency need an explicit contract before generation is moved inside an automatically rerun handler.

### Jazz: managed row identity is a different architectural choice

At this pinned revision, Jazz's schema contains `s.table` and `s.ref`, not the historical CoValue schema API. The Todo example inserts business fields with `db.insert(app.todos, { title, done, owner_id })`; queries later return `todo.id` and update/delete consume it (`jazz:examples/todo-client-localfirst-react/src/TodoList.tsx:18,29,65,72,85`). `jazz:packages/jazz-tools/src/runtime/db.ts:1754` returns `WriteResult<T>` containing the inserted row. The example schema is `examples/todo-client-localfirst-react/schema.ts:3`.

Jazz owns the row object model here. That is useful evidence for a cohesive insert result, **not** evidence that a replication layer should overwrite the user's existing SQL identity model. Its `s.ref('todos')` is a declared foreign-reference column; it does not justify adding `.ref()` to a query or mutation call in SyncMesh.

### What every SyncMesh ID example must answer

| Identity | Producer | Consumer / how the application obtains it |
| --- | --- | --- |
| Business row ID | Application input, domain procedure, ORM default, or actual database default | Returned inserted row; subsequent typed query result; validated route parameter |
| Existing workspace/project ID | Application's authorized list/detail query or verified invitation flow | Selected result feeds dependent queries and mutations |
| User/account ID | Authenticated identity provider/session | Trusted handler context; never accepted merely because client input names it |
| Device identity | Persisted SyncMesh identity/storage integration | Provisioning and diagnostics; not inserted into unrelated primary keys |
| Operation/event ID | Replication/write machinery | Write outcome/operation ledger; identifies a change, not the entity changed |
| Presence/document binding | Declared topic/document plus selected application scope and row | Obtained from an existing selected row; not a hard-coded synthetic row |

Application ownership does not make arbitrary offline key generation safe: independently incrementing the same integer on multiple peers can collide. Existing numeric IDs may be preserved, but offline creation needs the application's allocation policy, such as preallocated ranges or an online authority. That restriction should be stated instead of silently replacing the user's key type with a mesh string.

## 2. Client composition: concrete patterns and costs

### oRPC keeps domain procedure invocation simple

`orpc:apps/content/docs/client/client-side.mdx:14` constructs `createORPCClient(link)` for a router or contract, then calls ordinary nested functions. `apps/content/docs/client/server-side.mdx:26` shows `createRouterClient(router, { context })` for local invocation. `apps/content/docs/rpc/link.mdx:11` puts transport URL and request headers at the link boundary. Its client does not pretend that an RPC response is a durable replicated operation.

**Retain:** one typed procedure declaration, direct domain calls, runtime choice bound during construction. **Do not infer:** oRPC provides offline local queries, observation, persistence, membership, or authority reconciliation by itself.

### Zero puts runtime configuration in one provider

`zero:apps/zbugs/src/zero-init.tsx:11` configures `schema`, `cacheURL`, `userID`, `mutators`, `auth`, `mutateURL`, `queryURL`, and `context`, then passes them to `ZeroProvider`. Its auth comment at line 19 explains that token changes cause reconnection. The application queries domain functions through imported `queries`; `apps/zbugs/shared/queries.ts:69` declares them once. `apps/zbugs/src/pages/list/list-page.tsx:70` obtains project choices from `queries.allProjects()`; this is stronger evidence than a demo with a hard-coded project ID.

**Retain:** schema and domain declarations do not need rebinding in every component, and auth updates have an explicit owner. **Do not infer:** Zero's authoritative server, replay, rejection, and cache protocol can be copied into a peer mesh without changes.

### LiveStore exposes one store; runtime setup is explicit

`livestore:examples/web-todomvc/src/livestore/store.ts:18` sets OPFS persistence, dedicated/shared workers, and reset behavior once. `useAppStore()` wraps `useStore({ storeId, schema, adapter, batchUpdates })`. The component uses `store.useQuery(query)` and `store.commit(event)`.

There is real setup cost here; saying merely `createClient()` without describing storage and workers would hide it. The useful ergonomic property is that application components consume a bound store, while wiring lives in a setup module. Framework-neutral subscriptions have both callback/unsubscribe and async-iterator forms (`livestore:packages/@livestore/livestore/src/store/store.ts:448`).

### Jazz uses explicit runtime namespaces

`jazz:packages/jazz-tools/src/react/create-jazz-client.ts:8` defines:

```ts
// Exact interface members in the pinned source.
interface JazzClient {
  db: Db
  session: Session | null
  manager: SubscriptionsOrchestrator
  shutdown(): Promise<void>
}
```

The factory at line 15 opens the database, initializes subscriptions, subscribes to auth changes, exposes a live session getter, and shuts down subscriptions before the database (line 32). The application provider accepts a `DbConfig` (`jazz:examples/todo-client-localfirst-react/src/App.tsx:53`); the screen uses `useDb`, `useAll`, and `useSession`.

This demonstrates that separating data from lifecycle need not create another client. It does not make `manager` an ideal public API, nor does it establish that SyncMesh should adopt Jazz's storage/schema model. This version's factory is `createJazzClient`, not a borrowed `createJazzSession` signature from a different snapshot.

### TanStack DB separates collection identity, row identity, and persistence integration

`tanstack-db:examples/react/todo/src/lib/collections.ts:72` builds a query-backed collection with `id`, `queryKey`, `queryFn`, `getKey: item => item.id`, schema, and a query client. The rows are fetched from `api.todos.getAll()`; their IDs already belong to those rows. `query.tsx:24` derives a reactive ordered view with `useLiveQuery`; the loader at line 12 calls `preload()`.

For the Electric adapter in the same file (line 18), shape configuration describes a table subscription, `getKey` identifies rows, application mutation handlers call their own API, and returned `txid` values describe database transactions. None of those identifiers can substitute for the others. The example's insert handler strips the locally supplied ID before invoking the server (line 32), so it should not be copied as proof of a complete stable optimistic-key reconciliation design.

**Retain:** source collections and derived views are different; a stable key extractor does not generate identity; list/board/detail views can derive from one source. **Cost:** mutation handlers, backing API, backend semantics, and query integration must still be wired. This is not a complete replication protocol.

## 3. Flat client versus namespaced client: an explicit design decision

Current SyncMesh source makes `Client = Api<R> & { $ready, $operations, ... }` (`syncmesh:packages/orpc/src/client.ts:40`). It includes roughly twenty machinery members: operations, recovery, status, transports, peers, routes, blobs, grants, auth, drafts, presence, documents, inspect, schema, query, accounts, flush, close, mesh, and readiness. Prefixing distinguishes domains but does not make the total surface small. `packages/react/src/factory.ts:98` creates another facade with `.api`, a provider, and bound hooks; `.api` is the entire client, not solely the application procedure tree.

`plan/decisions/D26.md:34` argues for one **application data** surface, `api.*`, and keeping Drizzle inside handlers. A separate lifecycle container with an `api` property can preserve that choice. D26 does not establish that replication metadata should be mixed with every domain method forever.

| Option | Typical application call | Benefits | Concrete costs |
| --- | --- | --- | --- |
| Existing flat client | `client.issues.list(input)`; `client.$operations` | Familiar current API; minimal migration; one construction | Framework names mixed with app names; growing `$` vocabulary; `$mesh` escape hatch exposes another level; React factory calls the same object `api` |
| Proposed explicit container | `client.api.issues.list(input)`; `client.operations` | Clear ownership and completion; no prefix convention for ordinary use; `api` unambiguously means domain procedures | One extra segment unless destructured; requires migration; must specify pre-open behavior for every namespace |
| Destructured proposed container | `const { api } = client`; `api.issues.list(input)` | Same shortest domain call as D26; lifecycle remains named at setup/diagnostics | Destructuring must preserve stable bound methods; replaced clients require a real scope/context strategy |

**Recommended proposal direction:** one constructed runtime container and one stable typed `api` property, with separately named capabilities. The candidate `{ api, session, operations, presence, documents, files, status, close }` is a useful primary navigation structure, not yet an exhaustive type. It still needs decisions for readiness, recovery, membership, transport controls, read-only diagnostics, draft storage, and capability availability. Moving every existing member under another bag without prioritizing these jobs would merely relocate the clutter.

For React, descriptors already bind the client. A library-level `useLiveQuery(api.issues.list(input))` need not require `syncmeshReact(client)` first. Status/session hooks can take stable sources or obtain a runtime from one optional provider when multiple clients, SSR scoping, or account switching need it. Do not create a context provider solely to make an already-bound descriptor work. Conversely, a module-global singleton is not a universal solution for request-isolated server rendering.

The current `syncmeshReact` factory gates a *promise supplied to it* (`factory.ts:96–110`); a synchronous `createClient(...)` is already treated as ready even while its internal `$ready` is pending. Therefore the provider's existence is not evidence of a unified storage-opening gate. A redesign must document actual startup failure and unavailable states instead of assuming that an extra factory handles them.

All names in this recommended container are **design proposals**, not imports a reader can use today. Choice of a cleaner facade cannot repair incorrect read coverage, unauthorized identity assumptions, or unsupported writes underneath it.

## 4. Visible, locally durable, delivered, and authoritative are separate outcomes

| System and precise source | Observable boundary | What it does not prove |
| --- | --- | --- |
| Jazz `packages/jazz-tools/src/runtime/db.ts:1745` | `insert` returns a write result containing the row; `wait` is required for durable confirmation | Immediate local visibility is not durable storage. Lines 1756–1757 explicitly warn that failed worker-bridge initialization can lose the insert on restart. |
| Zero `packages/zero-client/src/client/custom.ts:68` | Separate `client` and `server` promises | Waiting for `client` before navigation is not acceptance by the server. |
| TanStack DB `packages/db/src/transactions.ts:342` | `isPersisted.promise` settles when the transaction's mutation function settles | Source explicitly says this does not inherently prove backend upload, confirmation, or read-back unless the mutation function awaits that observation. |
| LiveStore `docs/src/content/docs/patterns/auth.mdx:24` | Sync backend validates auth; locally saved changes can remain while authentication is rejected | Local usability is not proof that the backend admitted a write or that other peers saw it. |

A SyncMesh example must say which outcome it receives, which durable record recovers later status after restart, and how it releases live observation. It should not rename `isPersisted`, `server`, `confirmed`, or `settled` by analogy and silently promise more than the protocol can observe. Source comments and aspirational decisions are also not proof of implemented guarantees: their concrete code paths need review.

## 5. What the rewritten examples need to show

Use one connected domain story so outputs become subsequent inputs. Several disconnected code fences with undeclared `workspaceId` do not demonstrate an API.

1. Runtime setup with actual storage, schema, domain procedures, transport/auth ownership, startup states, and disposal.
2. An authorized list of accessible workspaces/projects; empty state with create/join; selection from returned rows.
3. A creation handler showing where the application's ID comes from, what is returned, and whether retries reuse it.
4. A list, filtered list, board grouping, detail view, related comments, search, and pagination using real declared fields and explicit result shapes.
5. An edit/delete flow fed by the selected query row; mutation failure and concurrent edits; policy denial separate from transport unavailability.
6. Read-only versus writable capabilities, local procedures versus authority calls, and atomic multi-row writes.
7. Auth restoration, account switch, token refresh, local data isolation, and access revocation. A session user string is not a verified membership grant.
8. Presence, collaborative documents, and attachments bound to the selected entity; each needs independent loading, error, lifecycle, and access semantics.
9. Query completeness/coverage, locally committed operation status, peer receipt, remote refusal/correction, and unknown outcomes after disconnect.
10. Reload/reopen with stored selections validated against newly loaded authorized data; operation history recovered from storage rather than held promises.
11. A framework-neutral read/subscription cleanup path, the primary React path, and a scoped SSR/multiple-client explanation where supported.
12. A per-example label: existing and source-verified, existing with identified defects, or proposed and unavailable. Unsupported capabilities remain explicit gaps rather than plausible invented calls.

These are requirements for the design examples, not instructions to implement or run them. This local review provides evidence for their shape; it does not certify the existing draft as exhaustive or production-ready.
