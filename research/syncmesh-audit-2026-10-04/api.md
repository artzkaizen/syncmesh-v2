# Correcting SyncMesh's application API

**Research proposal, 4 October 2026. No implementation changes.** This replaces the earlier proposal rather than treating its examples as authoritative. The [review record](api-review/README.md) explains the mistakes and evidence standard; the [current API inventory](api-review/current-api.md) records what actually exists; [local repositories](api-review/local-references.md) and [primary web documentation](api-review/web-references.md) supply comparisons. [Usage examples](api-examples.md) show the proposed design by application flow.

The [access API companion](api-access.md), added 5 October, defines workspace invitations, share links, membership/owner administration, devices, enrollment and their connected views. It replaces the former short join example and adds explicit one-shot request recovery requirements.

The recommendation is to **keep named, typed business procedures and correct the lifecycle around them**. The client should not require an app to navigate a mesh object, manufacture partition strings, or adopt a replication-generated primary key. At the same time, a cleaner facade must not conceal the differences between local persistence, delivery, custody, and authority acceptance.

## 1. Start with what the existing API got right—and where it fails

The current public constructor is `createClient` from `@syncmesh/orpc`. It returns a stable object immediately, with application procedures at the root and runtime services under `$` members. `query` constructs an inert descriptor; `mutation.handler` starts a local write; `.authority()` declares a remotely executed procedure. `meshApi` is an internal binding, not the application constructor. These are implemented concepts, not additions from this proposal.

| Existing design | Assessment | Correction |
| --- | --- | --- |
| Named `api.issues.list(input)` and `api.issues.edit(input)` | Keep: domain call sites do not know SQL or topology | Keep the procedure tree as the application data surface |
| One application table definition bridged through `drizzleTable` | Keep: avoids a second query/schema language | Document supported PKs, defaults, conversions, relationships and merge strategies exactly |
| Inert query descriptors | Keep: usable from React, one-shot reads and adapters | Keep stable input identity; expose cleanup and coverage honestly |
| `Write.committed` separate from later replication facts | Keep the distinction | Fix rejecting paths before claiming all expected failures are `Result` values |
| `$ready`, `$status`, `$mesh`, `syncmeshReact(...).api` | Too many ways to ask whether one client exists | One startup state, one client owner; retain `$` on runtime services |
| `sqlite()` described as sufficient default setup | Actual identity boot may fail without a supplied driver/identity | Make a storage adapter own opening its identity store, or require explicit configuration consistently |
| Implicit `<kind>Id` scope detection | Convenient but surprising; a field name can change routing | Declare procedure scope once; retain scope as input data |
| `owner()` influencing accepted PK format | Authorization declaration can change the user's data model | Separate creation evidence from application PK shape |
| `OperationRef` both awaitable and observable | Two execution models in one lookup | A named operation object with explicit `read`, `snapshot`, `subscribe` |
| Current `useOperation(operation)` | Already exists; keep its one-object consumption | Rename the product type, not the call into a new `(ledger, id)` convention |
| `useQuery` and `useLiveQuery` | Both exist and have different result shapes | Document both; don't add a third hook to fix naming |
| Convenience server, `withMesh`, HTTP link and queue | Related integrations with different actual guarantees | Specify authentication, transaction and durable outcome per path |
| Documents, files and presence | Different ownership and persistence | Give each its own complete lifecycle; no generic “ref” abstraction |

The inventory identifies source defects as well as naming issues. For example, startup rejection can leave `$status` reading `opening`; a synchronous client passed to `syncmeshReact` does not make that factory wait for `$ready`; and low-level `handle.db` does not apply the procedure layer's automatic read projection. Those are behavior corrections, not matters of taste.

## 2. Recommended client shape

**Proposed breaking facade**, preserving the existing constructor and procedure grammar:

```ts
// app/client.ts — one owner; configuration is built at the runtime boundary.
export const client = createClient({ schema, procedures, storage });
export const api = client.api;
```

```tsx
// A screen imports only the API and the hook it uses.
const issues = useQuery(api.issues.list({ workspaceId, teamId }));
const onSave = (title: string) =>
  api.issues.edit({ workspaceId, id: selectedIssue.id, title }).committed;
```

`schema` and `procedures` are app modules. `storage` is the platform adapter/configuration that owns or explicitly borrows the database. A hosted app also configures its session provider, trust roots, authority link and transports; these are real deployment decisions, not magic defaults. The examples show them separately from an ordinary component.

**Naming rule:** `$` identifies a SyncMesh-owned member on the client. Keep it on `$ready`, `$status`, `$operations`, `$sync`, and every other runtime service. Application procedures remain unprefixed (`api.issues.create`). `client.api` is the proposed application procedure tree, not a runtime-operation namespace. Within an already prefixed service, use ordinary names: `client.$sync.recovery.list()`, not repeated dollar signs on each nested method. Constructor options such as `storage`, `auth`, and `transports` retain their configuration names.

The new facade remains a proposal because current `createClient` returns domain methods directly, not under `.api`. Restoring `$` does not implement or approve the separate service renames/groupings:

| Proposed member | Purpose | Existing counterpart |
| --- | --- | --- |
| `client.api` | Stable typed procedure tree | Current client root domain methods |
| `client.$ready` | `Promise<Result<void, OpenError>>` | `$ready`, currently rejecting |
| `client.$status` | Observable startup/storage/connection state | `$status` plus several presently separate readings |
| `client.$session` | Current principal/expiry and session lifecycle | `$auth`; provider still owns interactive login |
| `client.$operations` | Durable write/request records and recovery | `$operations`, currently optional |
| `client.$documents` | Typed collaborative documents | `$documents` |
| `client.$presence` | Typed ephemeral topics and row topics | `$presence` |
| `client.$files` | Local content and separate transfer lifecycle | `$blobs`; behavior changes beyond renaming |
| `client.$drafts` | Local form/editor state | `$drafts` |
| `client.$sync` | Transports, peers, routes, coverage, scopes, recovery | Several `$` services and selected `$mesh` members |
| `client.$close()` | Stop this owner's runtime resources | `$close` |

No public `client.$mesh` escape hatch in the recommended app facade. Core/adapter APIs remain available in their own packages for authors who actually need them. Administration is a separate capability surface, not a flag that makes the application object expose raw SQL or signing keys.

### Why this shape, rather than another wrapper

| Candidate | Benefit | Cost / decision |
| --- | --- | --- |
| Keep flat domain methods plus `$` services | Least migration, shortest direct calls | Keeps `$` framework naming alongside domain methods; lowest migration cost. The same lifecycle repairs remain possible |
| `{ api, $session, $operations, … }` | `$` identifies runtime services; `const { api } = client` keeps short domain calls | Breaking return shape; proposed target retains the existing prefix convention |
| Generate a fully app-specific client class | Can give every service custom names | Adds code generation and another abstraction; no demonstrated need |
| Require `syncmeshReact(client)` and use its `api` getter | Binds hooks to a client | Second client-looking object; current readiness mismatch; keep as legacy convenience rather than required setup |
| Global singleton/context-only `useClient()` | Convenient components | Hides ownership and complicates multiple clients/SSR; not required |

Local Jazz source provides one example of explicit client/session/lifecycle ownership, oRPC demonstrates a typed nested business surface, and LiveStore/Zero demonstrate owned runtime/provider lifetimes. **None proves this exact SyncMesh facade is the only correct design.** The recommendation follows the concrete friction in SyncMesh; version-specific evidence and counterexamples are in the reference reviews. The lifecycle repairs can also be made while retaining the flat client. Moving procedures under `.api` is a separate ergonomic and migration choice, not a prerequisite for fixing readiness or ownership.

### Startup and cleanup

`client.$status.snapshot()` must distinguish `opening`, `ready`, `failed` and `closed`. It carries a typed failure and actual storage capability. A failed open cannot remain “opening.” Every expected startup failure also settles `$ready` as an `Err`. Accessing declared procedure descriptors during opening is safe; a write waits for the common readiness result and resolves its completion with that opening error if startup fails. After close, new work returns `ClientClosed`; it cannot restart this instance implicitly.

Use one optional React boundary, proposed as `<SyncmeshProvider client={client}>`, that observes **that same client state**. It owns subscriptions, not a second client construction. It must not close a shared client merely because a screen unmounted. Explicit caller-owned drivers remain caller-owned; an adapter-opened store closes with its client. Repeated cleanup is safe. The examples show both the boundary and direct status rendering; no mandatory client lookup hook is needed.

Before-ready optional services must be represented consistently. “Opening,” “unsupported by this adapter,” “not configured,” and “failed” are distinct states; none should emerge as an accidental getter throw. Use these proposed availability rules:

| Situation | Observable behavior |
| --- | --- |
| Opening | Stable descriptors/service objects; asynchronous work awaits `$ready`; snapshots report opening |
| Open failed | The same typed opening error reaches awaiting work and status; no silent retry |
| Ready but disconnected | Local reads/writes remain available; delivery and authority offline policies remain explicit |
| Unsupported by the selected adapter | Narrow adapter types omit that service; dynamic capability requests return `UnsupportedCapability` |
| Supported but unconfigured | The call returns `NotConfigured`, for example a missing authority link |
| Closed | Snapshots report closed; new work returns `ClientClosed`; repeated close is safe |

Synchronous observations never wait or throw merely because startup is pending. Lifecycle is separate from transport health: `$ready` does not mean connected or caught up. The full client can require SQL-backed storage; lower-capability event/port clients must state their narrower surface rather than pretending they implement it all.

## 3. Application IDs, scope, and principals

### Primary keys

The application owns its primary-key column name, declared type, generation and domain validation. Normal creation accepts business input and returns the inserted ID. Imported/external identities can be explicit create input. Device, event, operation and content IDs belong to different layers.

Current support is narrower than an arbitrary SQL database: the schema supports one primary key of text/UUID/integer and rejects composite keys and unsupported key types. The Drizzle importer rejects PostgreSQL serial types and generated/generated-identity columns. It does not inspect SQLite’s `autoIncrement` metadata, so a blanket claim that every auto-increment declaration is rejected would be false. **This proposal does not promise support for every primary-key kind merely by declaring that IDs are application-owned.** Unsupported schemas must fail clearly. Authority-generated sequences are a separate authority workflow until a supported schema/storage path exists.

Current owned-key inference is conditional: an explicit insert/write rule containing `owner()` activates it unless `keys: "natural"` opts out; a table without that inference can already accept application-generated IDs. Therefore both earlier blanket claims—“every row needs `mesh.newKey`” and “ordinary UUID creation is inherently incompatible”—were wrong. See `schema/manifest.ts`, `schema/owned-key.ts`, and `engine/keys.ts` in the inventory.

The proposed correction removes **implicit PK-format changes caused by authorization rules**. It does not solve contested creation by renaming a helper. Conflicting creators for the same application key need one explicit policy: authority allocation/exclusivity, deliberately shared convergent identity, or surfaced creation conflict. A signed creation identity can be metadata, but its exact admission/merge rules remain unresolved until designed. Simply adding `keys: "natural"` everywhere is not a security or convergence repair.

| Identifier | Origin | How UI obtains it |
| --- | --- | --- |
| Account | Verified authentication/enrollment | Session/directory result |
| Device | Persistent signing identity, owned by runtime storage | Diagnostics; ordinary CRUD never needs it |
| Workspace | Application membership directory/create/join outcome | Selected directory row or authorized route resolution |
| Team/member/project | Application query | Selected row, not its label |
| Existing business row | Database/query | List/search/detail/relationship result |
| New business row | App default/domain logic/authority | Create result; use that result to navigate |
| Operation | Client write/request lifecycle | Returned write/command and operation-list result |
| Event | Replication log | Committed write metadata, diagnostics |
| Document | Declared field plus row and scope | Typed document accessor for selected row |
| File content | Content store | Put result; attachment row ID is still app-owned |
| Cursor/frontier | Query/source | Opaque query metadata; never synthesized by UI |

A draft can exist before a row exists. Store a local draft identifier and, after submission, the operation identity. The live completion returns the inserted row ID. Current ledger records do not persist that application result. For restart recovery, the proposal adds capture-derived created-row locators, described below; arbitrary handler return values are not thereby recoverable. Transport retry reuses captured effects/intent; it must not rerun a random ID default. Two independent form submissions are different operations unless the app explicitly requests idempotency.

### Discovery and scope

Workspace membership is app data, not something the replication engine can infer from a schema. The guide defines an authority directory query and shows the SQL source, picker, creation/invitation acceptance, cached-offline and deep-link paths. [Access definitions and journeys](api-access.md) specify the invitation IDs/tokens, roles, ownership, account/device identity and enrollment boundary. A scope registry describes what this device knows/holds; it is not an authorization directory. Current grants have one role across partitions and one retained grant per device; independent per-workspace roles require a versioned grant/registry change, not two ordinary `register` calls.

Keep `workspaceId` in the business call input. Proposed declaration-time `.scope(...)` binds the procedure to the declared partition and a typed input projection once, rather than inferring routing from arbitrary property names. Exact generic syntax is illustrated as a proposal in the guide. The mapping runs after input validation/transformation and before opening a scope. Related procedures reuse a scoped builder, so they declare the mapping once. It is a required mapping for scoped procedures; omission does not silently grant global writes. Account/bootstrap and global/reference-data procedures must declare their respective scope explicitly. Their exact declaration syntax remains unresolved; the guide labels the bootstrap host contract rather than inventing an implemented method.

Naming a scope supplies no authority. The session authenticates the caller, grants authenticate admissible device writes, and policy determines access. Request-supplied `actorId`, `role`, `accountId` or `workspaceId` never replaces those checks. The principal includes scope-appropriate verified claims; an app profile/member row is resolved from that principal and is not assumed to share its ID.

## 4. Schema and procedure definitions

Retain Drizzle for tables/queries and the SyncMesh manifest for replication semantics. Do not introduce a second ORM. Retain `query` and `mutation`, their Standard Schema inputs, `.handler`, `.output`, `.errors`, `.route`, and `.authority` where already public.

| Definition feature | Existing meaning | Recommended correction / documentation |
| --- | --- | --- |
| `drizzleTable`, `fromDrizzle` | Import SQL schema | One column definition; document defaults, custom types and conversion limitations |
| `t.*`, `table`, `syncSchema` | Native manifest construction | Same supported kinds/keys/constraints; no claim of arbitrary SQL features |
| `partition`, `global`, `user`, `local` | Replication/visibility categories | State scope and persistence; local data never acquires a replication promise |
| `ladder`, `flat` | Ordered roles / unordered roles | Most senior first for ladder; no reversed example |
| `allow` combinators | Per-operation rules, including column/related rules | Deterministic write evidence versus mutable read visibility/authority decisions |
| Field merge strategies | Scalar strategies `lww`, `max`, `min`, `counter`, and JSON `merge`; documents use a separate engine | Use actual supported kind/strategy matrix; no universal conflict callback |
| Foreign-key actions | Cascade, set-null, restrict/no-action for held rows | Not a global relational transaction across offline peers; late children need a policy |
| Input schemas | Validate at call boundary | Distinguish caller input from parsed output/defaulted types |
| Declared errors | Named domain failures | Preserve exact key types and runtime transport tags; no catch-all `Record<string,…>` erasure |
| Query handler | Unexecuted Drizzle expression or supported document rows | Preserve laziness/dependency tracking; no async SQL result masquerading as a live descriptor |
| Mutation handler | App SQL/document effects under capture | Preserve one local transaction; define no-op and rollback result |
| Authority handler | Server-only body | Must bind verified request context and declare transaction/delivery guarantees |

### Authorization correction

Immutable named capability evidence, event cells, and immutable creation identity can support deterministic replicated admission. Mutable related rows, counts, current assignment, global uniqueness and stock balances generally require an authority or a specifically designed convergent domain model. Rechecking mutable receiver state against different arrival orders is not made safe by a fluent API.

Read visibility rules can depend on current rows, but must invalidate the affected views and maintain SQL/engine policy equivalence. Advisory `useCan(api.action.can(input))` helps explain a disabled button; it is not a permission token and does not freeze concurrent policy changes. Sealed scopes cannot ask a plaintext-blind authority to enforce arbitrary content invariants.

## 5. Reads and views

Keep existing consumption choices and their differences:

| Consumer | Current shape to preserve | Correction / limit |
| --- | --- | --- |
| One-shot local read | `await api.issues.list(input)` → `Result<ReadAnswer<Row>>` | No live subscription implied; include coverage |
| React `useQuery` | `data` may be undefined; explicit disabled state | Prefer for discriminated loading/disabled UI; do not copy `useLiveQuery`'s empty-array assumptions |
| React `useLiveQuery` | Empty array before answer; flags, state/diff, coverage | Check `answered` before interpreting empty |
| Paged hook | `{ pages: true }`, page controls | Order must end in a unique key; unsupported query plans fail clearly |
| `watch` | Rows callback plus teardown | Background reaction; lacks full user-facing error/coverage result |
| TanStack collection adapter | `syncmeshCollection` over query descriptor | Explicit `getKey` for renamed/non-`id` projections; preserve installed-version semantics |
| Low-level live query | `handle.live` over a query factory | Must apply `handle.read(table)`/proper scoped projection, or use the procedure layer |
| Proposed framework-neutral query view | `client.$queries` is **not** added in this facade | A standalone `observe(call)` adapter can expose snapshot/subscribe/release without another client service |

`observe` is proposed, not currently exported. It should reuse the same live engine and descriptor, with one owner and idempotent cleanup. It is not a second query builder. A library need not add it until a non-React full-state consumer requires it; current `watch` already covers simple callbacks.

### What “complete” means

Current `answered: none | local | settled` and global coverage are not proof of global absence. Proposed stronger coverage carries query identity, caller generation, scope, source, projection/policy version and frontier. It distinguishes `local-only`, `partial`, and `complete-as-of`. A full page, a source's first pass, and a complete table are different claims.

| View | Required data and behavior |
| --- | --- |
| Workspace picker | Authenticated directory with cached/current provenance |
| List | Stable order, query-filter identity, loading/error/empty states |
| Board | One coherent snapshot for cross-column moves; bounded windows disclosed |
| My work | Session → member query → filtered issue query |
| Search | Parsed text; real result IDs; source/coverage limits |
| Detail | Validated route + scope; missing versus unavailable evidence |
| Related records | Relationship IDs from fetched row; independent reads or one explicit joined view |
| Count/aggregate | Same filters as list; actual aggregate, not page length |
| Join/report | Coverage of all inputs; supported maintenance plan/fallback |
| Export | All requested pages at documented consistency; no “empty local page means remote exhausted” shortcut |
| Multi-workspace dashboard | Explicit per-scope answers/coverage; no implicit cross-scope transaction |
| SSR | Request-isolated client/context and lifecycle; no claim that hook server snapshots establish hydration support |

Within one subscription, stale data may remain visible with a read error. Changing account/filter/query starts a new generation; late results cannot populate the new view. Unmount releases the observer, not the durable operation or shared database.

## 6. Local writes and operation results

Keep the existing eager `Write` and explicit local `committed` promise. Correct its failure paths and status model before simplifying examples around them:

```ts
const write = api.issues.create({ workspaceId, teamId, title });
const committed = await write.committed;
if (committed.isErr()) return showSaveError(committed.error);
navigateToIssue({ workspaceId, issueId: committed.value.data.id });
```

### Write state belongs to the data layer

Ordinary UI actions invoke their business procedure directly. A component must not reconstruct a write using independent `saving`, `error`, and `write` state variables, and this proposal does **not** require a `useMutation` hook. The direct completion above supplies the error or returned row; the application decides how to present it. Input/form state is a separate concern.

The [TanStack DB review](api-review/tanstack-db-mutations.md) traces its actual approach: collection mutations return a transaction with state/error and a settlement promise; the library manages optimistic rollback; application code catches settlement failure to notify the user. Row reactivity is not a universal reactive transaction-error feed. [React Query](api-review/react-query-mutations.md) uses a mutation observer/hook, but that interface is not selected for SyncMesh.

Current SyncMesh needs a substantive correction here: `Write.status()` reads a ledger record, while validation/startup failures and no-ops may produce none. `useOperation` cannot recover an invocation error from a nonexistent row. The core write must retain its own pending/completed/failed result independently of later replication records and normalize expected failures at one boundary. A future shared error view must specify invocation identity, retention, scope/account isolation, and publication of precommit failures; this document does not invent a hook or claim current telemetry provides those records.

The examples handle the returned result directly for notification/navigation and keep live data in the existing query layer. They do not promise automatic inline error rendering, duplicate-submit prevention, or rollback of already committed replicated data. Those are distinct contracts, not reasons to copy the mutation lifecycle into each component. A UI notification callback failing after commit must not be interpreted as a failed write or trigger resubmission.

**Proposed contract:** expected setup, scope, validation, policy and storage failures resolve as typed errors; a failed atomic write publishes no partial rows/cursors/documents/feed. The current source does not satisfy every part of that sentence. Persistence means the capability actually provided by the selected storage—memory is process persistence, not disk durability.

A mutation result contains application `data` and replication metadata. A handler that deliberately succeeds without captured changes is explicit (`changed: false`, no event); absence of a required target must still return a domain failure. Such a no-op is not a generic failure merely because no event was produced. This changes today's `NothingWritten` behavior and requires updating call types; today’s `NothingWritten` is already a public tagged error, so this is a proposed change from typed error to typed success, not a repair for missing error discrimination.

The proposed successful local receipt is:

```ts
type Commit<T> =
  | { changed: true; eventId: EventId; data: T }
  | { changed: false; eventId: null; data: T };
```

`EventId` is the existing event identifier, not the operation ID. An eventless no-op completes the live `Write` as `no-change` but creates no durable replicated-operation row. Its allocated `write.id` identifies that invocation only. A later missing ledger entry never proves a mutation failed: no-op, retention expiry, and an unknown ID must be distinguished using the calling workflow's retained information. Persisting no-op business outcomes would require a separate result journal; it is not promised here.

For writes that create rows, propose persisting `created: readonly { scope: string; table: string; key: string | number }[]` in the same transaction as capture and the operation record. These are **captured application row keys**, not generated protocol replacements. On restart, list operations, select the record, choose its locator for the declared application table, validate its key using that table’s input schema, and use the ordinary authorized detail query. The locator preserves the declared native key value/type; it does not stringify an integer and expect a numeric validator to decode it. Versioned ledger serialization must preserve that distinction. If several rows of the same table were created, present those candidates or use explicit domain workflow metadata; never assume the first row is the intended result. Retain locators for as long as that operation record; after retention expires report unavailable history. A row can subsequently be edited, deleted or inaccessible. The locator records creation, not current existence or permission. This is a proposed ledger-schema addition; today's `OperationRow` has neither these locators nor arbitrary handler `data`.

Batching is an app mutation handler that writes related rows/document edits in one local transaction. It does not mean arbitrary independent procedure calls become one transaction. Partial per-item bulk outcomes require a deliberate bulk API; cross-scope work is an authority workflow or saga, not a local batch pretending to be atomic.

Delivery, application, custody and correction are separate observations. A ciphertext relay may hold data without applying it. A peer may apply without durable custody. There is no terminal “every visible peer applied” stage. Revert emits a new policy-checked mutation; it does not erase remote history or promise to win against concurrent edits.

## 7. Authority calls: improve the existing declaration, don't add a parallel commands tree

Ordinary `.authority()` remains a one-shot RPC with its actual offline/error contract. For durable authority work, recommend extending that declaration rather than adding both a new `command` grammar and `handle.commands` namespace:

```ts
// Proposed extension: authority currently accepts no such delivery descriptor.
const assign = mutation.input(AssignIssue).output(Assignment).errors(AssignmentErrors)
  .authority({ delivery: "durable", version: 1, offline: "queue" });
```

`api.issues.assign(input)` is still the business call. In this declared mode it returns `Promise<Result<Command<Assignment, AssignmentError>, EnqueueError>>` after durable intent commit. The inferred return type follows the static descriptor; it does not vary unpredictably with connection state. An ordinary authority call retains its one-shot `Promise<Result<Output, CallError>>`.

A separate `command` export would make the distinction prominent but duplicate most of the existing procedure builder. It remains an alternative if the extended authority typing becomes unreadable; it is not selected merely because “commands” is the semantic name of the work.

### Command lifecycle

- Enqueue validates/version-binds input and commits intent before network dispatch or any prediction.
- `queued`, `sending`, `accepted`, `rejected`, and `cancelled` describe the request; blockers such as `needs-auth` or unavailable schema/version are separate actionable facts.
- `outcome({ signal })` resolves to an accepted, rejected or cancelled terminal outcome. Abort stops this wait, not the request.
- `cancel()` only succeeds before dispatch can have happened, atomically racing the sender. Otherwise it returns a typed uncertainty/already-dispatched result. Compensation is another domain command.
- Offline queueing and UI prediction are independent. Start with no prediction; an explicit pure predictor can later produce tagged overlay state. Never run an arbitrary server body on the device as a predictor.
- Restart enumerates the ledger, finds the operation ID, and restores the typed command by matching its procedure/version/scope/account. Component state is not the queue.

The proposed terminal business outcome is separate from observation/storage failure:

```ts
type CommandOutcome<T, E> =
  | { status: "accepted"; data: T }
  | { status: "rejected"; error: E }
  | { status: "cancelled" };
// outcome({ signal }) → Promise<Result<CommandOutcome<T, E>, OutcomeReadError>>
```

Aborting the wait returns its typed observation error; it does not synthesize `cancelled`. An outcome whose retained result has expired returns `OutcomeExpired`, never “not executed.” An accepted command can still be awaiting local materialization. Result schemas, retained version, expiry and authorization must survive restart; those mechanisms remain protocol work.

The host must authenticate **before** idempotency lookup, compare input digests under an identity excluding the digest itself, and commit dedup outcome, row effects and optional outbox in the same authority transaction. Its isolation must protect the invariant (not merely call `BEGIN`). External effects require recipient idempotency/outbox processing. No generic exactly-once claim follows from the API.

`queuedLink` already exists and supplies a request queue, pending/drain and settlement events. It does **not** establish this complete command/outcome/atomic-business contract. Preserve it as a transport integration or adapt it under the command protocol; do not document it as absent.

## 8. Operation lookup, history and corrections

Keep the current hook's one-object model:

```tsx
const operation = useOperation(
  row.operationId === null ? undefined : client.$operations.get(row.operationId),
);
```

Proposed `Operation` is not named `OperationRef` and is not thenable. Its methods are `read()` for an explicit asynchronous ledger read, `snapshot()` for cached state, and `subscribe(listener)` for observation. The existing hook calls `.status()`, so changing to `.snapshot()` also requires a hook/type migration; retaining its one-object argument does not make the proposed object compatible with the current hook implementation. Proposed `Write` and `Command` expose that same `snapshot/subscribe` observation contract (current `Write.status` requires migration); no terminal `.ref()` is needed. Existing code awaiting `operations.get(id)` needs a migration to `.get(id).read()`; this is not claimed additive.

The proposed hook result makes observation explicit:

```ts
type OperationSnapshot =
  | { state: "disabled" }
  | { state: "loading" }
  | { state: "missing" }
  | { state: "error"; error: OperationReadError }
  | { state: "found"; operation: ReplicatedOperation | AuthorityOperation | RequestOperation };
```

`ReplicatedOperation` (`kind: 'replicated'`) carries replication/correction facts and optional created-row locators; `AuthorityOperation` (`kind: 'authority'`) carries durable command state/outcome. The [access addition](api-access.md#5-errors-and-uncertain-outcomes) defines a third proposed family, `RequestOperation` (`kind: 'request'`), for online one-shot authority invocations with `sending | uncertain | accepted | rejected` state. Their states are not interchangeable. A live eventless `Write` may expose a `no-change` completion with `eventId: null` and `durable: false`; it is an invocation observation, not a persisted ledger row. Current `useOperation` returns a record or `undefined`; this richer result is another explicit breaking change. The exact full record/error types still need implementation design. The guide uses only the fields defined here.

`$operations.resume(procedure, id)` is statically typed by procedure delivery mode: a durable procedure restores its command handle; a one-shot authority procedure retrieves its retained output Result or safely retransmits the same eligible request. It never turns an online-only invitation into an offline queue. The access companion defines current-account authorization, protected secret storage, replay deadlines/tombstones and historical-result semantics. These are new runtime requirements, not capabilities of today's event ledger. Per-form progress association for a pending one-shot promise remains unspecified; the selected examples handle results directly without a mutation hook.

The ledger retains existing useful questions—unsettled delivery, sole custody, per-event receipts and vouches—and adds bounded listing with next cursor and procedure/scope/account filters. The application-facing form is `client.$operations.list({ procedure: api.issues.assign, workspaceId, limit: 50 })`. The selected client method carries its procedure identity and declared scope binding; passing it does not execute a mutation. The shared scoped builder retains its scope-input schema before adding business inputs, so listing requires the same `workspaceId` field without requiring assignment fields or asking callers to construct an internal scope descriptor. Missing scope input is an error, never an implicit all-workspaces query. This client metadata/schema retention is part of the proposal, not existing inference from an arbitrary JavaScript projection. Account restriction remains runtime-owned. A reader can obtain an operation ID after restart without remembering a previous JavaScript object. Missing, loading, storage failure and a found operation are distinct results; `undefined` must not represent all four.

Row history is scoped and bounded, with an explicit retained range. Current `history(table,key,{partition})` scans the log; preserve the implementation fact rather than showing a fast paged API as existing. Corrections carry the authority's reason and displaced event. History, undo capability and pending operation status answer different user questions and require separate examples.

## 9. Session, access and scopes

Interactive sign-in belongs to the configured authentication integration. A generic sync library cannot fabricate a login flow from a `SessionProvider`. Keep/update its verified principal bridge; rename `$auth` to `$session` in the facade, not a new pile of invented authentication methods.

Proposed session changes fence asynchronous provider completions by generation; refresh cannot silently change identity; explicit account switch tears down old views and quarantines pending intent under its original account. Sign-out fences writes before cleanup and reports retained/discarded local work. Default is retention under its account, not silently purging drafts and pending writes. Data already learned by a device cannot be remotely unlearned.

Grant issuance/renewal/revocation/evidence and account-device linking remain distinct from login. Issuer private-key operations belong in issuer/admin integrations. Read-only status can show expiring grants and mismatched account bindings. Revocation must choose and document authority-order, lease or epoch semantics; immediate global offline revocation is not available by API design.

A proposed sync scope registry lists known grant/materialization entries and supports eligible attach/detach. Its keys come from verified directory/grant metadata. It does not grant membership when an app types a workspace string. Before destructive removal, custody evidence must cover pending work with eligible holder identity, storage incarnation and retention. Screen unsubscription, sync detachment, membership leave and destructive forgetting are four separate actions.

## 10. Documents, presence, files and drafts

| Feature | Current APIs | Recommended correction |
| --- | --- | --- |
| Documents | `documents(scope).table(id).field`; `read`, `edit`, `subscribe`, `unsaved`, `save`; `useDocument`, `useRichText` | Typed scope/input access without UI string assembly; journal-before-publish; per-edit failure/outcome; name object `Document`, not `DocumentRef` |
| Presence | Topic `set`, `clear`, `peers`, `others`, `subscribe`, `emit`, `onEmit`; `usePresence`, `usePublish`, `useTyping`, `useCursors` | Keep ephemeral intent; explicit TTL/visibility/rate/size, session sequencing and reconnect ownership |
| Files | `put`, `fetch`, `stream`, `retain`, `release`, `retained`, `has` | Separate local successful put from transfer; stop calling whole-buffer fetch true streaming; persist irreplaceable bytes and resumable progress |
| Drafts | `save`, `get`, `forget`, `onChange`, `sweep`, optional TTL | Account/workspace isolation, real errors, distinguish drafts from replicated rows and journaled documents |

The proposed document/topic access form is generated from schema declarations and takes the same typed scope/row input as procedures. It is not permission-bearing, and cannot bypass the same authorization. A document edit inside a mutation can join the row transaction; direct editor edits currently have volatile-before-save behavior and can drop refused text. The journaled contract must repair that before claiming offline durability.

Presence state and transient broadcast messages have different lifetimes. Neither enters the durable operation ledger. Typing timers/cursors clear on leave; TTL handles unclean disconnect; reconnect republishes active state without replaying historical signals. End-to-end encryption and relay-readable visibility are explicit choices.

A file has a content hash; an attachment has an application primary key and metadata. Put bytes locally, create the attachment row, then track transfer. Failed row creation leaves an orphan eligible for policy-driven GC. Upload success needs an actual durable holder acknowledgment if it is to authorize eviction. Current default memory cache, transport/frame-size limits, non-streaming `stream` and absent follower blob service remain visible limitations; read the [file review](../file-columns-review.md) alongside source findings. This proposal does not adopt that older review's `BlobRef` naming.

## 11. Server, adapters and operations

| Surface | Preserve / improve | Honest boundary |
| --- | --- | --- |
| `withMesh` | Per-request caller seam | Verify upstream auth; do not confuse caller scoping with a durable command host |
| `createServer` | Server lifecycle/handlers/custody/OpenAPI | Repair authentication/context, handler transaction and response contracts; ordinary current mounting is not the full proposed security contract |
| `createHandler`, `httpLink` | Typed request/response transport | Resolve local `Write` serialization/awaiting mismatch; input/output/error validation and auth-before-cache |
| `queuedLink` | Existing durable transport queue | Separate request delivery from durable business outcome |
| Browser host/follower | Existing port/worker ownership/election | Follower exposes a subset; do not promise document/file/draft parity it lacks |
| Node/Bun | Explicit SQL driver/runtime ownership | Current setup supplies a driver or identity; borrowed driver cleanup is app-owned |
| React Native/Expo | Native storage, foreground/network triggers, BLE/LAN adapters | No unconditional background-delivery promise |
| Postgres | Driver/RLS/materialization | Not every SQLite feature/type automatically portable; request scope and RLS session must agree |
| CDC | Source transaction/checkpoint integration | Initially authority-owned tables until mixed-writer semantics are defined |
| Cloudflare DO | Actor/storage/relay adapter | Platform transaction/durability remains an implementation contract |
| Relay and nearby transports | Signed envelope carriage, budgets, resume/reset, source status | Transport readiness does not certify read completeness or business acceptance |
| Rust | Explicit implemented profile | No full-policy-peer parity claim from wire compatibility |
| Devtools/admin | Read diagnostics and explicit privileged repair | Not an unrestricted SQL/signing surface on every app client |

Schema evolution needs compatible old procedures/policies/events and expand/contract rollout. A command queued under version N cannot silently execute using N+1 semantics. Checkpoint installation verifies the exact scope/manifest/pages/frontier and commits one generation before publishing memory. Pending intent replays after install. Deferred inbox data retains original bytes and missing-evidence reasons; refused data has a different retention policy. Budgets bound all of these stores.

### Disposition of existing runtime services

This is the migration boundary, not a promise to relocate every internal export to `client.$sync`:

| Current surface | Proposed disposition |
| --- | --- |
| Root domain procedures, `$ready`, `$status`, `$auth`, `$close` | `api`, `$ready`, `$status`, `$session`, `$close`, with the lifecycle changes above |
| `$operations`, `$documents`, `$presence`, `$blobs`, `$drafts` | `$operations`, `$documents`, `$presence`, `$files`, `$drafts`; semantic changes are explicitly described above |
| `$transports`, `$peers`, `$routes`, `$recovery` | `$sync.transports`, `$sync.peers`, read-only `$sync.routes`, `$sync.recovery`; route mutation remains adapter/host control |
| `$flush`, mesh coverage | `$sync.flush()` drains transport queues only; `$sync.coverage` is transport/source status, not query-qualified completeness |
| `$schema` | Keep the app-owned schema declaration available to tooling; exact runtime introspection accessor unresolved |
| `$grants` read/expiry/evidence inspection | Read-only diagnostics; exact accessor unresolved rather than adding another required screen object |
| `$grants` issuance/renewal/registry mutation | Issuer/host integration with its explicit authority; no private signing key on ordinary application facade |
| `$accounts.link/unlink/disputes` | Account-device attestation integration; distinct from interactive login; exact privileged accessor unresolved |
| `$inspect`, mesh telemetry | Read-only devtools/adapter integration; exact binding unresolved |
| `$query` | Remove raw SQL from ordinary app facade; caller-owned driver remains an advanced seam. Adapter-owned driver access unresolved. Current `$query` is not enforced read-only or policy-safe |
| Mesh history/corrections/revert | Application procedures for user-visible history/undo; retain advanced log/correction primitives in core. Typed generic history accessor remains unresolved |
| Mesh `newKey` | Not used for application creation; current owned-key compatibility only, pending contested-creation decision |
| Mesh request-grant/ready/settled/delivery waits | Host/adapter integration plus explicit sync status; no business acceptance meaning. Public replacement signatures unresolved |
| Mesh engine/internal tables/raw handles | Core/adapter APIs only; no ordinary application escape hatch |

The unresolved placements are deliberate review findings. The common data path is defined; this is not yet a complete drop-in migration for every advanced consumer.

## 12. Coverage and unresolved decisions

The [current inventory](api-review/current-api.md) is the export/member coverage ledger. The [example coverage index](api-examples.md#coverage-index) separately identifies connected examples, shorter usage excerpts, contract-only sections and unresolved workflows. The [access surface](api-access.md#3-entire-business-surface-for-access-management) adds invitation/link management, membership/ownership, workspace archiving, device registration and grant lifecycle. Its subjects include bootstrap/discovery, writes/views, operations, collaboration, files/drafts, consumers and hosting, but a topic appearing there is not a claim of complete implementation or a finished tutorial. Internal helper exports are classified in the inventory; a public export is not automatically a recommended app API. [Current usage](api-review/current-usage.md) remains a separate source-traced comparison.

Unresolved decisions are not solved by the samples:

1. A complete contested-creation protocol preserving application keys and deterministic admission.
2. Request-scoped server authentication/transaction integration shared by convenience server and command host.
3. Durable command versioning, outcome retention, cancellation uncertainty and outbox semantics.
4. Query-qualified completeness proofs for joins/aggregates/windows and filtered policy generations.
5. Identity/store bootstrap ownership, browser follower capability parity, and honest opening failure state.
6. Journaled document edits, durable file ownership/transfer, and safe eviction across storage incarnations.
7. Compatibility plan for the client facade, scope declarations, operation thenability and error unions.
8. Scoped-role grant encoding/registry migration, device-bound enrollment proof, protected one-shot request recovery, authority membership projection and offline revocation cutoff. The access companion specifies application behavior and identifies these remaining protocol mechanisms.

These are the work needed to turn the proposal into a library contract. Nothing here marks them implemented or promotes draft protocol choices to accepted decisions. Historical audit findings F01–F24 remain in [findings.md](findings.md), with release/migration invariants in [validation.md](validation.md). This review is not a request to run those checks now.
