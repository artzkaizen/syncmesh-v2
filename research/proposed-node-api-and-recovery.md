# Proposed Syncmesh API and recovery contract

Status: proposal for discussion; no architecture decision is marked decided.
Public API examples are superseded by [the consolidated API proposal](api-v2-consolidated.md), incorporating subsequent discussion about builders, shared handlers, private authority processing, and SQLite/Postgres.
Date: 2026-09-05.

All TypeScript below is illustrative proposed API, not executable code or an assertion that these exports exist. Names imported from `@syncmesh/next/*` describe prospective package boundaries. Application-specific helpers are explicitly marked. Runtime failures return `Result<T, E>`; examples may omit imports for readability. No runtime implementation is changed by this document.

## 1. Direction

Build an offline-capable replicated application runtime with explicit authority services and transport-independent recovery. Preserve useful v2 code behind improved contracts; do not start a wholesale rewrite or fork Zero.

One physical node has one stable identity, multiple links, and multiple independently stored replicas. A node may host an authority, a durable relay, both, or neither. A transport delivers bytes. A replica makes data durable and merges it. An authority decides application rules that require coordination. A relay stores and forwards without acquiring authority by proximity.

The key promise is: once a write returns local success, its intent survives a normal process restart. With an authorized route to a source holding the required data, compatible protocol support, sufficient storage, and eventual communication, recoverable work should make progress automatically. If these conditions are absent, the work remains durable and its blocker is inspectable. This does not promise recovery after every copy is destroyed.

Zero is appropriate if we choose a conventional server-backed application and give up extended offline writes. Current Zero rejects writes while disconnected, in error, or needing authentication; it queues through short connecting periods. Turning that into an offline mesh changes the core product model. Borrow the shared query/mutation experience. [Zero connection documentation](https://zero.rocicorp.dev/docs/connection)

Evaluate libp2p as a networking backend. Its WebRTC and circuit-relay modules provide connections and protocol streams, not durable application mailboxes or authoritative database decisions. Retain a custom BLE adapter unless target-device testing justifies something else. [libp2p WebRTC](https://libp2p.github.io/js-libp2p/modules/_libp2p_webrtc.html), [circuit relay](https://libp2p.github.io/js-libp2p/modules/_libp2p_circuit-relay-v2.html)

## 2. What is wrong today

These are source-review findings, not a reproduction of a particular lost write.

| Current behavior | Why it hurts | Proposed contract |
| --- | --- | --- |
| `engine/src/quarantine.ts` stores parked entries in maps, bounded to 128 per reason by default | Restart and eviction remove the local copy of blocked work | Durable inbox plus dependency jobs; storage quotas produce explicit backpressure |
| Most validation failures collapse to `refused` | Missing state and actual denial have different remedies | Structured blocker, dependency references, and separately signed authority decisions |
| `client/src/sync-state.ts` says refusal is not sent to the author | A denied write appears indefinitely in flight | Persisted operation status, delivery receipts, and rejection/correction outcomes |
| `retryQuarantined()` is an engine API; client/apps have no matching integration found | Recovery requires knowledge of engine internals | Automatic recovery supervisor and public inspect/retry/export APIs |
| Snapshot join documents unsigned provisional state and final-page recovery through a new session | A live connection can remain incomplete; snapshot provenance is insufficient for final trust | Verified manifests, timeout/retry, staging and atomic install |
| `client/src/flush.ts` settles jobs while swallowing failures | Awaiting flush does not establish successful durability | A drain report and operation-specific durable receipts |
| `orpc/src/api.ts` has a shared API plus a separate `AuthorityLink` | There is a useful shared boundary already, but authority reachability sits outside mesh routing | Keep the shared contract; bind server calls to routed services |
| `client/src/mesh.ts` mixes identity, issuer keys, storage, transports, and application access | It is hard to see which role guarantees which behavior | Separate node, replica, and authority construction |

Existing cursor admission deliberately stops below parked events. Do not assume all parked events are acknowledged as applied. The new protocol must retain that distinction and introduce durable-receipt progress separately. Fetching another copy of the same event cannot repair a missing grant or row by itself.

## 3. Terms and boundaries

| Term | Meaning |
| --- | --- |
| Node | Stable cryptographic identity, transports, service routing and lifecycle |
| Link | One current connection between nodes; disposable and replaceable |
| Replica | Durable local data, inbox, outbox, receipts and recovery state for a scope |
| Scope | Logical security and replication boundary, such as an organization |
| Authority | Trusted signer and service for a scope's coordinated decisions |
| Relay | Authorized byte forwarding and optionally durable custody |
| Interest | Data within an authorized scope that this replica requests |
| Shard | Physical server placement of scopes; invisible to ordinary application calls |
| Operation | Durable user intent and stable ID, distinct from individual network attempts |

“Shared” means a browser-safe contract used by client and server. “Shard” means backend placement. Neither a shard URL nor the nearest peer establishes authority.

```mermaid
flowchart LR
  A[Phone A: durable replica] <-- BLE --> B[Phone B: durable replica and forwarding]
  B <-- WebSocket --> R[Durable relay]
  R <-- service route --> S[Authority for organization]
  A -. later direct route .-> S
  S --> DB[(Authority database)]
```

B can forward an authority request without executing it. Forwarding must be an explicit supported capability, with authorization, deadlines and budgets; a connected graph alone is insufficient.

## 4. Package and import shape

```text
app-contract/      schema, scope types, query definitions, command declarations
app-local/         portable local mutation implementations
app-server/        authority handlers, database adapters, secrets, side effects
app-web/           node setup, browser storage, UI
app-native/        node setup, native storage, BLE

@syncmesh/next/contract       portable definitions and protocol manifest
@syncmesh/next/node           identity, links, services and routing
@syncmesh/next/replica        storage, operations, queries and recovery
@syncmesh/next/server         authority and durable relay services
@syncmesh/next/react          hooks over replica/query/operation state
@syncmesh/next/storage/*     runtime-specific persistent adapters
@syncmesh/next/transports/*  WebSocket, BLE, optional libp2p backend
```

Enforce package dependencies in CI: app-web and app-contract cannot resolve app-server or server exports. The server validates inputs and derives the principal from verified credentials. Never trust a client-supplied `as: userId`. Runtime schemas validate outputs too; TypeScript alone is not a wire contract.

## 5. Shared application definition

Named API procedures are first-class, grouped with plain objects. Reuse oRPC builder machinery for input/output schemas, middleware, handlers and `.route({...})` HTTP/OpenAPI metadata; do not introduce a parallel router DSL. The proposed `procedure` and `command` exports are thin typed bindings over that machinery, not reimplementations. `command` declares a contract whose handler is supplied only by the server. The small `.meta({ mesh: ... })` extension describes execution semantics HTTP cannot express: local query tracking, replicated/reviewed writes, offline admission and routed authority execution. HTTP method/path belong only in `.route(...)`; GET alone does not imply a local query, and POST alone does not imply replication.

Reuse existing Drizzle tables, partitions, roles, permission combinators and merge declarations. Do not redeclare columns in a second schema or replace permissions with procedure-specific scoping helpers. The following prospective composition uses the existing table-bound `allow` vocabulary; names and adapter composition remain illustrative.

```ts
// app-contract/data.ts — existing application modules, browser-safe
import { defineSchema, fromDrizzle } from '@syncmesh/schema';
import { messages, rooms } from './drizzle-schema';

export { messages, rooms };
export const schema = defineSchema({
  partitions: { org: { isolation: 'database' } },
  roles: { org: ['admin', 'member', 'viewer'] },
  tables: {
    messages: {
      table: fromDrizzle(messages),
      partition: 'org',
      merge: { body: 'register' },
      allow: ({ role, owner, all, any, patchOnly }) => ({
        $default: role('admin'),
        read: role('viewer'),
        insert: all(role('member'), owner('authorId')),
        update: all(any(owner('authorId'), role('admin')), patchOnly(['body'])),
        delete: any(owner('authorId'), role('admin')),
      }),
    },
    rooms: {
      table: fromDrizzle(rooms),
      partition: 'org',
      allow: ({ role }) => ({ $default: role('admin'), read: role('viewer') }),
    },
  },
});
```

The application Drizzle schema defines `messages.id`, `roomId`, `authorId`, `body`, `createdAt` and `rooms.id`, `name`. Reuse its keys and constraints. Preserve the existing semantics of `role`, `owner`, `claim`, `can`, `rowIs`, `patchOnly`, `all`, `any`, and `not`, including role inheritance and explicit/default denial. An absent rule must never become an implicit allow. The contract compiler rejects unsupported merge or policy declarations. Deletes produce tombstones; immutable identity, ownership and creation fields cannot be changed through arbitrary register updates.

```ts
// app-contract/index.ts — portable procedures and server command declarations
import { z } from 'zod';
import { asc, eq } from 'drizzle-orm';
import { defineApp, procedure, command } from '@syncmesh/next/contract';
import { schema, messages } from './data';
import { messageOutput } from './validation'; // application output schema

const list = procedure
  .route({ method: 'GET', path: '/rooms/{roomId}/messages', tags: ['Messages'] })
  .meta({ mesh: { kind: 'query' } })
  .input(z.object({ roomId: z.string() }))
  .output(z.array(messageOutput))
  .handler(({ context: { db }, input }) =>
    db.select().from(messages)
      .where(eq(messages.roomId, input.roomId))
      .orderBy(asc(messages.createdAt), asc(messages.id))
  );

const send = procedure
  .route({ method: 'POST', path: '/rooms/{roomId}/messages', tags: ['Messages'] })
  .meta({ mesh: {
    kind: 'mutation', mode: 'replicated', offline: 'allow-with-valid-capability',
  } })
  .input(z.object({ roomId: z.string(), body: z.string().min(1).max(4000) }))
  .output(z.object({ messageId: z.string() }))
  .handler(async ({ context: { db, principal, operation }, input }) => {
    const messageId = operation.id;
    await db.insert(messages).values({
      id: messageId, roomId: input.roomId, authorId: principal.accountId,
      body: input.body, createdAt: operation.createdAt,
    });
    return { messageId };
  });

const reserveName = command
  .route({ method: 'POST', path: '/rooms/reservations', tags: ['Rooms'] })
  .meta({ mesh: { kind: 'command', service: 'org-authority', offline: 'queue' } })
  .input(z.object({ name: z.string().min(1) }))
  .output(z.object({ roomId: z.string() }));

export const api = { messages: { list, send }, rooms: { reserveName } };
export const app = defineApp({ id: 'chat', version: 1, schema, api });
export const org = app.partitions.org; // typed binding from the existing partition manifest
```

The local query binding keeps the returned query inspectable and subscribable; it does not eagerly await it in the handler. An HTTP binding executes the same descriptor once and validates its output. Mutations run inside one captured transaction before their result is exposed. The Result/operation/query-handle adapters wrap oRPC execution; schema validation and middleware must run on every entry path. Portable implementations may live in `app-local` when needed, but use the same builders and scoped context, not another mutation DSL.

### 5.1 Scoped database capability

Ordinary procedure and application code receives only `context.db`, already bound to the authenticated principal, authorized partition/scope and compiled table policies. No caller manually wraps a table in `read(messages)`, `write(messages)`, or a similar security helper. A bare `db.select().from(messages)` remains constrained. Application WHERE clauses are business filtering, not the security boundary: forgetting the room filter can return other permitted rooms, but cannot expand the caller's authorization. If rooms themselves are security boundaries, model that in existing partitions or policies instead of relying on `input.roomId`.

Bindings derive the principal from verified credentials and validate the selected scope against grants. Client scope selection is a request, not authorization. Bindings snapshot the principal, scope and policy/capability version for an operation; missing, expired or unresolved authorization fails closed. Credential changes invalidate relevant prepared queries, subscriptions and caches; their identity includes principal, scope and policy version, not just procedure name/input. Transaction callbacks inherit the same capability and cannot obtain the underlying driver or pool. Query contexts are read-only; mutation and authority contexts add policy-enforcing writes.

Read filtering must happen before joins, aggregation, ordering, limits and results are exposed. Write admission enforces partition membership, insert/update/delete rules, immutable fields, ID policy and capability validity atomically with capture. Inserts stamp the signed partition from the binding and reject conflicting supplied values. Updates validate both the existing row and proposed row/patch; deletes check existing-row policy and capture tombstones. The example's author comes from the principal, but the database boundary also checks ownership if a developer supplies another author.

| ORM surface | Required behavior on `context.db` |
| --- | --- |
| Selects, projections, aggregates, ordering and pagination | Every source is authorized before evaluation; denied rows cannot affect counts or derived values. |
| Joins and aliases, including self/outer joins | Resolve each table occurrence to schema identity and apply its scope/read policy. Preserve outer-join semantics with authorized source relations; a trailing WHERE injection alone is insufficient. |
| Subqueries, correlated subqueries, CTEs and set operations | Inspect every nested source and branch, including predicates and projections. Reject unsupported recursion or lost provenance. |
| Relational queries/eager relations | Apply policy to roots and each related source, including separate queries emitted by the ORM. Unauthorized related data never leaks through relation counts or existence checks. |
| Inserts, bulk inserts, upserts and insert-from-select | Authorize source reads and every resulting insert/update, validate scope and IDs, and capture all changes. An upsert is not a way around update policy. |
| Updates/deletes, including bulk operations and RETURNING | Scope the target set automatically; check write policy for each candidate and roll back the operation on denial. Returned rows/columns also obey read policy. No WHERE still affects only authorized-scope candidates, never another partition. |
| Transactions, batches and prepared statements | Preserve the capability and capture boundary across all statements; parameters cannot change the principal/scope. Never return an unrestricted transaction handle. |
| Raw SQL, SQL fragments, `execute`, views, functions and driver extensions | Permit only forms whose complete reads, writes and effects the adapter can prove and enforce. Parameterization prevents injection, not authorization bypass. Opaque strings, hidden reads/writes, unsafe functions and uninspectable plans fail closed. |
| Unknown tables or unsupported ORM/dialect operations | Return a typed `UnsupportedScopedOperation` before execution; never fall back to the raw database. A server-only administrative handler may deliberately use `systemDb`. |

This is a required security contract, not a claim that arbitrary Drizzle APIs can already be intercepted safely. Publish a tested support matrix per ORM version and dialect. Use structured query provenance/compilation and, where available, database row-level security as defense in depth; regex SQL rewriting or filtering returned rows is insufficient. Unsupported policy expressions fail closed too. A SQLite local database does not become a trusted security boundary against its device owner: receivers and authorities independently verify signed operations and grants. Neither client checks nor server query filtering replace replication admission.

### 5.2 Capture, replication and direct ORM access

Every supported write through the scoped database, whether named or direct, enters the same durable operation pipeline. A single statement outside an explicit transaction creates one operation automatically; `db.transaction(...)` groups statements into one operation. A named mutation already supplies that outer transaction. Nested transactions use supported savepoint semantics within the same operation or fail closed. Intent, allocated values, output, concrete row changes, signed partition metadata, local projection and outbox commit together. Failure rolls all of them back; no success before durable commit.

Receivers merge captured changes under the existing policy/partition validation and merge rules; they never rerun the handler, SQL predicate, random ID generator or side effects. Local reads can be partial, so a bulk mutation captures the rows actually changed locally, not a promise to update future remote matches. Reviewed writes use a pending overlay; authority commands queue for the named service. Direct writes require a declared table/default operation mode, with ambiguous or authority-only operations rejected rather than silently treated as replicated. Local-partition tables remain local-only and are refused on the wire. Cross-partition transactions retain the explicit coordination requirement in section 10.

```ts
// Application code after MeshClient binding (section 6).
const { db } = client.context; // already bound; no caller-supplied principal
const visible = await db.select().from(messages); // one-shot read Result
const edited = await db.update(messages).set({ body: 'Edited' })
  .where(eq(messages.id, messageId)); // policy + capture + operation receipt
const removed = await db.delete(messages).where(eq(messages.id, messageId));
const batch = await db.transaction(async (db) => {
  await db.update(messages).set({ body: 'Revised' }).where(eq(messages.id, messageId));
  await db.delete(messages).where(eq(messages.id, obsoleteMessageId));
});
// Write Results contain { data, operation }, just like named mutations.
```

Illustrative scoped Drizzle execution normalizes failures into Result at the outer call boundary. Within a handler/transaction, any statement failure aborts the transaction even if its return value is ignored; catching a failure cannot commit a partially denied operation. Named procedures remain the primary reusable, validated, observable API. Direct ORM access uses the same security and durability machinery but does not invent an HTTP route; callers supply business input validation themselves. Direct live-query bindings use the same inspection and coverage rules as named queries.

### 5.3 IDs are policy, not ambient authority

The messaging example uses `operation.id` as its string row key. It and `operation.createdAt` are allocated once and persisted with intent before retry; multiple inserts need separately allocated, persisted keys. If the existing schema requires UUIDs, use its supported UUID allocator and validate that format rather than inserting an arbitrary operation-ID string. Existing ID policies continue to apply to direct inserts, named mutations, upserts and authority writes: generated IDs are captured once, caller-supplied IDs are validated, and partition-derived keys are checked against the verified binding. An ID or room ID never grants access. Authority-only sequential/unique allocation remains an authority command; uniqueness is enforced in the authority database, not inferred from an offline identifier. Normal `context.db` cannot override ID policy.

Scope binding automatically restricts reads and writes. Every received operation still needs cryptographic and capability validation. Concurrent register updates converge by an explicitly defined ordering; that is not semantic conflict resolution. Use a dedicated text CRDT for collaborative text, or expose conflicting versions for user choice.

Three operation modes, declared per procedure:

| Mode | Offline UI behavior | Final semantics |
| --- | --- | --- |
| `replicated` | Local durable write under a valid scoped capability | Deterministic merge; no mandatory authority approval |
| `reviewed` | Durable proposal shown as pending | Authority accepts, rejects or corrects; pending overlay is separate from accepted base |
| Authority command | Durable queued request, or immediate `AuthorityUnavailable` if declared online-only | Handler executes at authority; no local claim of success |

Use reviewed operations for rules needing server judgment. Unique name allocation is an authority command, not an offline LWW register. Cached permission checks are advisory about current server state. Expired authorization can permit saving a local draft, but cannot magically authorize a replicated write. Renewing a grant does not retroactively authorize an old event without an explicit protocol rule.

## 6. Open a node and a replica

```ts
// app-native/runtime.ts
import { openNode } from '@syncmesh/next/node';
import { sqlite } from '@syncmesh/next/storage/native';
import { ble, webSocket } from '@syncmesh/next/transports/native';
import { app, org } from 'app-contract';
import { MeshClient } from '@syncmesh/next/replica';

const opened = await openNode({
  identity: { kind: 'persistent', key: 'chat-device' },
  // Node identity reference, service routes and forwarding jobs also survive restart.
  storage: sqlite({ file: 'chat-node.sqlite' }),
  transports: [
    ble({ id: 'nearby', service: 'chat-v1' }),
    webSocket({ id: 'internet', bootstrap: ['wss://relay.example.com/mesh'] }),
  ],
});
if (opened.isErr()) return showStartupError(opened.error); // application UI helper
const node = opened.value;

const scope = org({ id: 'acme' });
const attached = await node.openReplica({
  app,
  scope,
  storage: sqlite({ file: 'chat-org-acme.sqlite' }),
  credentials: session.capability, // obtained from application sign-in
  trust: { authority: session.authorityBinding }, // verified against enrolled root
  recovery: { mode: 'automatic' },
});
if (attached.isErr()) return showStartupError(attached.error);
export const replica = attached.value;
export const client = new MeshClient({ app, replica });
export const api = client.api; // api.messages.list/send and api.rooms.reserveName
// client.context.db inherits this replica's verified principal and scope.
// No systemDb property exists in client/local types or at runtime.
```

On web, choose an explicit browser-persistent adapter with documented quota/eviction behavior. A persistence refusal returns an error; there is no silent memory fallback. Test adapters expose `memory()` explicitly. Native key material belongs in a secure key store; copying a data file must not accidentally clone an active writer identity. Multiple processes/tabs require a writer lock or distinct writer incarnations to prevent sequence reuse.

Opening succeeds once local recovery and migrations finish; it does not wait for the internet. Link availability and authority reachability are observable states. A networking timeout never means “caught up.”

## 7. Reads, interest and React

```ts
const feed = client.api.messages.list({ roomId: 'general' });
const read = await feed.read();
if (read.isOk()) {
  renderMessages(read.value.rows); // application UI helper
  // coverage: local-only | partial | caught-up, with checkpoint/source
  renderCoverage(read.value.coverage);
}

const off = feed.subscribe(({ rows, coverage, error }) => {
  // Rows remain usable while connectivity changes.
});

const pin = await feed.retain({ offline: true });
// Explicitly retained data is not evicted as a disposable query cache.
// Later: await pin.value.release(), after checking pin.isOk().
```

```tsx
// Proposed consumer syntax, not a new UI implementation.
const { rows, coverage, error } = useQuery(client.api.messages.list({ roomId }));
const health = useReplicaStatus(replica);
const write = useOperation(replica, operationId);
```

Empty local results are not proof the remote scope is empty. `caught-up` means coverage to an identified source checkpoint within a specific interest, not permanent global completeness. Keep authorization scope distinct from query interest. Begin with full authorized scope replication; partial queries require scoped checkpoints, dependency closure and deletion/access-revocation semantics before shipping.

## 8. Write receipts that survive restart

```ts
const result = await client.api.messages.send({
  roomId: 'general',
  body: 'Hello from offline',
});

if (result.isErr()) {
  // StorageFull, InvalidInput, CapabilityExpired, etc.
  // Keep the user's draft; do not show a saved indicator.
  return showWriteError(result.error);
}

const { data, operation } = result.value;
// Local durable success is already established here.
// The operation record, output, changes, outbox and local projection commit together.

const copied = await operation.waitFor({
  milestone: 'replicated',
  remoteCopies: 1,
  timeoutMs: 10_000,
});
// Timeout only stops this wait. Background delivery continues.

// After process restart, recover the same handle:
const restored = await replica.operations.get(operation.id);
const pending = await replica.operations.list({ unsettled: true });
```

Replication counts distinct authenticated peer identities that issued durable custody receipts, not links or unsigned cursor claims. Copies on the same physical host are not independent failure domains. A receipt identifies storage incarnation and retention terms; it is evidence of acknowledged custody, not mathematical proof the disk can never fail. If a peer loses its log, mark its assurance lost and replenish copies.

Do not reduce operation state to one linear enum:

```ts
type OperationStatus = {
  id: string;
  local: 'durable';
  replication: {
    receipts: readonly CustodyReceipt[];
    targetMet: boolean;
  };
  decision:
    | { kind: 'not-required' }
    | { kind: 'pending'; authority: string }
    | { kind: 'accepted'; decisionId: string }
    | { kind: 'rejected'; decisionId: string; reason: string }
    | { kind: 'corrected'; decisionId: string; replacement: string };
  materialization: 'applied' | 'blocked' | 'superseded';
  blockers: readonly RecoveryIssue[];
};
```

`accepted` does not mean the write will remain the winning value after concurrent changes. `applied` does not mean accepted by an authority. Receipt persistence matters as much as event persistence. Waiting for an authority decision on a replicated operation returns `DecisionNotRequired`, not a promise that never settles.

For reviewed writes, an authoritative rejection removes the speculative overlay through a durable decision and rebuilds that overlay from remaining proposals. It never blindly restores an old row over newer writes. For a replicated write already merged elsewhere, subsequent administrative correction is a new signed operation. Its original intent remains available in history.

## 9. Server and authority boundary

```ts
// app-server/authority.ts — server-only package
import { MeshServer, openAuthority } from '@syncmesh/next/server';
import { app, org } from 'app-contract';
import { rooms } from 'app-contract/data';

const server = new MeshServer({
  app,
  authenticate: verifyCapability, // application verifier; resolves principal + grants
  database: postgres({ pool }), // private infrastructure; never exposed as context.db
});

const reserveName = server.implement(app.api.rooms.reserveName)
  .handler(async ({ context: { db, principal, request }, input }) => {
    // Application-specific admin requirement, in addition to table policy.
    await requireOrgAdmin(db, principal);
    const roomId = request.id;
    await db.insert(rooms).values({ id: roomId, name: input.name });
    return { roomId };
  });

const authority = server.bind({
  api: { ...app.api, rooms: { reserveName } }, // plain-object grouping
  scope: org({ id: 'acme' }), // validated separately for every authenticated request
});
const service = await openAuthority({
  node: serverNode,
  definition: authority,
  signer: authoritySigner,
});

// Same procedures, schemas, middleware and scoped context over HTTP/OpenAPI.
const http = server.http(authority); // consumes .route({...}) metadata
const openapi = server.openapi(authority); // no duplicate route declarations
```

`MeshServer` creates a fresh scoped context per authenticated request, including locally dispatched server calls. It never binds ordinary handlers as an unrestricted server principal. `server.implement(...)` preserves the command's input/output, route and mesh metadata using oRPC implementation machinery. The authority transaction maps a scoped unique-name constraint violation to a typed `NameAlreadyTaken` rejection, and success to a durable acceptance. Errors must not disclose conflicting rows outside the caller's scope. Commands do not bypass table or ID policy merely because they execute on the server.

### Server-only unrestricted escape hatch

`context.systemDb` is an explicitly granted administrative capability that **bypasses Syncmesh principal, partition/scope, read/write and ID policy enforcement**. It is absent from all ordinary procedure contexts, including ordinary server commands, and from client/local types, runtime objects and browser exports. Only server composition can opt a handler into it; a wire argument, `.route(...)`, or shared mesh metadata cannot request it. This is deliberate access to the underlying database, not an automatic fallback when scoped compilation fails.

```ts
// app-server/maintenance.ts — trusted administrative composition only
const inspectDatabase = server.systemProcedure({ reason: 'Operator database diagnostics' })
  .handler(async ({ context: { systemDb } }) =>
    systemDb.execute(sql`select count(*) from messages`)
  );
// Invoked by trusted server maintenance code; no public route is registered.
```

This example intentionally counts across scopes. Its output must stay in the trusted administrative boundary. A server-only module boundary is necessary but does not authenticate an administrative caller; any eventual admin endpoint must separately authenticate/authorize access. `systemDb` does not automatically provide transaction capture, signed events, replication, operation receipts or policy-safe outputs. Database constraints still apply. Raw administrative writes to replicated tables must use a separately specified capture/CDC or signed correction workflow, with explicit scope and provenance, before replicas can reflect them; an uncaptured SQL write is not a Syncmesh write. Prefer scoped `db` for authority commands so ordinary changes retain atomic decisions, idempotency and outbox capture. Never expose a pool, driver, or raw session through scoped `db` as a second escape hatch.

`openAuthority` returns a Result. Handler execution, idempotency record, database change, decision and replication outbox commit in one authority transaction. A retry of the same request ID and payload returns the previous result; reusing the ID with different input returns `IdempotencyConflict`. Retain deduplication records for the permitted retry horizon and return `RequestExpired` beyond it, rather than execute old work as new.

For email/payment/webhook work, enqueue an effect transactionally. A worker retries using the external provider's idempotency support. Exactly-once external execution cannot be promised by a local database transaction alone.

```ts
const queued = await client.api.rooms.reserveName({ name: 'design' });
if (queued.isOk()) {
  // Success means durable enqueue, not a reserved name.
  const outcome = await queued.value.operation.waitFor({
    milestone: 'decided', timeoutMs: 15_000,
  });
  // Accepted result contains roomId; rejection contains a typed domain reason.
}
```

The request addresses a service and logical scope. It may travel A → B → relay → authority. Requests and responses are authenticated end to end; forwarding does not let B impersonate A. Encrypt sensitive command payloads to the service where intermediate nodes should not read them. Routing metadata remains subject to a documented disclosure model.

## 10. Relay and shard placement

```ts
const relay = await serverNode.hostRelay({
  storage: sqlite({ file: 'relay-custody.sqlite' }),
  authorize: verifyForwardingCapability,
  custody: { maxBytesPerScope: 256 * 1024 * 1024 },
});
```

`hostRelay` only grants forwarding/custody. Hosting `openAuthority` on the same node is a separate explicit action. Authority discovery validates signed bindings containing scope, service identity, epoch and endpoints. Bootstrap URLs are contact hints, not trust roots.

Start with one authority writer per scope. Physical shard placement is a server routing concern:

```ts
// Illustrative deployment API; later phase.
const directory = await serverNode.hostDirectory({
  root: directorySigner,
  placements: [{ scope: org({ id: 'acme' }), shard: 'shard-03', epoch: 12 }],
});
```

Move a shard using a durable handoff checkpoint, operation deduplication state and fenced authority epochs. Stale servers must be unable to commit after handoff. Clients continue naming the same scope/service. Do not infer authority failover from the fastest route. Automatic multi-authority failover requires an agreed leader/fencing mechanism; it is not part of the first implementation. Cross-scope transactions require explicit coordinated commands or a saga; local replica transactions are single-scope.

## 11. Multiple transports and routing

```ts
const peers = node.peers.list();
const routes = node.routes.to({ service: 'org-authority', scope });

const added = await node.transports.add(extraTransport);
const removed = await node.transports.remove('nearby', { drain: true });
// These return Results; removing a transport never removes replica data.
```

A native peer may have BLE and WebSocket, a browser WebSocket and WebRTC, and a server other runtime-supported transports. No platform is promised every medium. libp2p integration must verify platform compatibility, bundle cost, identity binding and lifecycle in a bounded spike.

Choose a route per destination and work class. Prioritize small recovery/control traffic over bulk catch-up, rate-limit it, and ensure fairness. Recompute routes on link failure. Preserve operation/request IDs across retries and deduplicate at the receiving replica or service. Use hop limits, bounded route advertisements, stale-route expiry, authentication and forwarding budgets to prevent loops or open-relay abuse.

Transport adapter contract should be small:

```ts
interface TransportAdapter {
  id: string;
  start(context: {
    identity: NodeIdentity;
    accept(link: AuthenticatedLink): void;
    status(update: TransportStatus): void;
  }): Promise<Result<void, TransportError>>;
  dial(address: Address, signal: AbortSignal): Promise<Result<AuthenticatedLink, DialError>>;
  stop(): Promise<Result<void, TransportError>>;
}

interface AuthenticatedLink {
  id: string;
  remotePeer: PeerId;
  capabilities: LinkCapabilities;
  open(protocol: ProtocolId, signal: AbortSignal): Promise<Result<ByteStream, LinkError>>;
  close(): Promise<Result<void, LinkError>>;
}
```

These are conceptual signatures: `ByteStream` must specify backpressure, cancellation, maximum frame sizes and ordering. A transport authenticates the peer through a vetted handshake; a remotePeer string alone is not authentication. Session replication, blob transfer, requests and recovery sit above it. BLE fragmentation adapts the same protocol to smaller frames. Bind libp2p identity cryptographically to Syncmesh identity, rather than equating arbitrary strings.

Do not initially recreate a general-purpose Internet DHT. Bootstrap contact plus authenticated service advertisements and bounded forwarding is enough for the A → B → authority requirement. Durable offline forwarding is a Syncmesh custody service; a libp2p circuit relay is not a substitute for it.

## 12. Recovery is a durable subsystem

```ts
const issues = await replica.recovery.list();
const plan = await replica.recovery.explain({ operationId });
// Structured causes, dependencies, routes tried, retry schedule, and next action.

const job = await replica.recovery.run({ operationId });
// Idempotent enqueue/wake; does not clear or discard the operation.
if (job.isOk()) {
  const report = await job.value.wait({ timeoutMs: 20_000 });
}

const exported = await replica.recovery.export({ operationId });
// Original bytes, metadata and decisions; never private signing keys.

const rebuild = await replica.recovery.rebuild({
  source: 'authority',
  preservePending: true,
});
```

`rebuild` is a last resort. It stages a verified snapshot and pending operations before swapping the local base. Failure leaves the old replica available. It never resets storage or deletes the outbox. Recovery export is user-controlled because it may contain application data.

```ts
type RecoveryIssue =
  | { kind: 'missing-dependency'; operationId: string; dependencies: DependencyRef[] }
  | { kind: 'missing-capability'; operationId: string; issuer: string }
  | { kind: 'unsupported-version'; operationId: string; required: string }
  | { kind: 'authority-unavailable'; operationId: string; retryAt: string }
  | { kind: 'storage-pressure'; requiredBytes: number }
  | { kind: 'history-unavailable'; operationId: string; sourcesTried: string[] }
  | { kind: 'snapshot-untrusted'; source: string }
  | { kind: 'manual-conflict'; operationId: string; versions: string[] };
```

Invalid signatures are rejected at ingress, with bounded diagnostics and no durable custody promise. Valid but unsupported authorized payloads may enter a bounded opaque inbox when envelope verification is possible. Quotas bound untrusted input; “never lose user work” does not mean storing unlimited attacker bytes. On quota exhaustion, decline custody, tell the sender and stop taking additional work. Never evict acknowledged local intent to make room.

Automatic recovery algorithm:

1. Authenticate and bound the envelope; validate wire compatibility and access to its scope.
2. Commit authorized received bytes to the durable inbox before issuing a custody receipt.
3. Classify admission: apply, blocked on explicit dependencies, unsupported, or refused with a scoped verdict. A receiver's refusal is not a global authority decision.
4. Persist dependency edges and retry jobs in the same transaction as classification. Maintain separate durable-received, applied and authoritative-decision progress. Scope checkpoints cannot imply receipt of filtered-out records.
5. Resolve missing event IDs, rows' causal history, grants or policy versions through authorized sources. Request IDs/ranges directly rather than relying exclusively on forward cursors. Historical policy evaluation requires retained version references; new grants do not silently rewrite historical validity.
6. On dependency arrival, route availability, schema upgrade or retry deadline, wake affected jobs. Topologically retry to a fixed point with work budgets and cycle detection. Avoid rescanning every blocked event after every write.
7. Retry temporary failure with bounded exponential backoff and jitter. Persist attempts; deduplicate jobs across workers. A timeout produces a report and reschedules; it does not delete the work.
8. If event history was compacted, request a trusted checkpoint or snapshot with explicit scope and coverage. If no authorized source can supply the data, preserve the issue as `history-unavailable` with export/manual recovery options.

Snapshot protocol: signed manifest binds schema version, scope, authority epoch, checkpoint, chunk count and content hashes. Resume from missing chunk indexes with independent timers, including a missing final chunk. Verify all chunks in a staging area. Atomically install base state and matching coverage, then reapply valid pending operations or rebuild reviewed overlays. Keep unsupported pending work blocked and durable. For pure peer meshes without an authority, accept only an explicitly trusted snapshot source or verifiable event evidence; do not label arbitrary unsigned snapshots authoritative.

## 13. Storage, retention, migrations and close

Durable replica storage owns:

```text
identity/writer reference  schema manifest and migration journal
operation intent/output   event log and original signed bytes
inbox and classification  outbox and delivery attempts
materialized state        pending reviewed overlays
received/applied coverage scoped query checkpoints
custody receipts          authoritative decisions and service epochs
dependency graph          recovery jobs and retry schedule
blob manifests/chunks     retained interest and storage accounting
```

Local transaction boundary: intent, generated changes, materialized state, outbox and receipt record. Receiver transaction boundary: admitted changes, materialization and progress; parked bytes and blocker metadata remain atomic. Do not split these across unrelated connections and call the result durable.

Retention is a protocol, not an LRU setting. Release local recovery evidence only when retention requirements and a valid replacement checkpoint allow it. Expired leases mark old copies unconfirmed. Preserve tombstone/checkpoint floors so long-disconnected replicas cannot resurrect compacted deletions. A returning replica below the retention floor must install a verified checkpoint before exchanging incremental updates.

Migrations preserve original bytes and operation IDs. Negotiate schema/protocol compatibility. Unknown operations remain recoverable until a compatible build can process them. Migrations cannot reinterpret an old signature as covering new bytes; transformed operations require explicit provenance and new signatures. Roll out receiver compatibility before enabling new writers.

```ts
const drained = await replica.flush();
// Result<FlushReport, FlushError>; reports failed jobs and durable local barrier.

const closed = await node.close({ timeoutMs: 5000 });
// Stop admitting new work, establish a barrier, drain started work, close stores.
// Return failures; do not wait forever for remote delivery.
```

Normal process termination is not required for durability: every acknowledged mutation already committed. `flush()` cannot repair writes that were never committed. A commit whose result is ambiguous must return an operation ID and `CommitUnknown`, allowing lookup/retry under the same ID rather than accidental duplication.

## 14. Authentication, presence, blobs and diagnostics

```ts
await replica.auth.update({ capability: refreshedCapability });
// Persists verified credential change and wakes eligible blocked work.

await replica.drafts.save({ key: 'message-composer', value: { roomId, body } });
// Local-only data; useful when no valid capability permits replication.

const presence = replica.presence.channel('room', { roomId });
presence.set({ typing: true }); // ephemeral, expiring and lossy by contract
presence.subscribe(peers => renderTyping(peers));

const uploaded = await replica.blobs.put(file, { retain: 'until-replicated' });
// Result: local bytes + content hash durable first; metadata can reference the hash.
// Metadata receipt is not proof the blob bytes were received.

const health = replica.status.get();
const offStatus = replica.status.subscribe(renderSyncStatus);
const trace = await replica.inspect.operation(operationId);
const routes = node.routes.to({ service: 'org-authority', scope });
```

Each telemetry event carries node, scope, operation/request, attempt and causal identifiers as applicable. Default logs omit payloads and credentials. Health distinguishes offline, catching up, blocked recovery, authentication required, storage degraded and local-ready. Per-peer link status is separate from service reachability. Persist a bounded issue history so “it failed yesterday” remains inspectable after restart.

Leaving a scope closes the replica; forgetting data is a separate explicit destructive action that reports pending work before removal. Updating credentials does not change the node identity or wipe storage. Remote revocation prevents future authorized participation, but cannot erase plaintext already copied to an offline device.

## 15. Your failure case, end to end

1. A writes a message while offline. The operation and outbox commit to SQLite; UI says saved locally.
2. A connects to B over BLE. B commits the envelope and issues a custody receipt. UI can say copied to another device, not accepted by authority.
3. B cannot apply an update because its insert or grant is missing. B persists the blocker and requests that specific dependency. The operation remains stored.
4. B has a route to the authority through the relay. The recovery request follows that route; the authority validates access and supplies evidence or a typed refusal. B does not need direct Internet access to the authority if the forwarding path supports the protocol.
5. B restarts mid-request. Its job, request ID and blocked bytes survive. It resumes, possibly using a different transport.
6. The dependency arrives. B applies eligible events, advances applied coverage and forwards the resulting progress/decision. A receives the same information on its next connection.
7. If the operation was actually denied, A sees a durable explanation and its retained intent. If the authority no longer has the required history, recovery tries a verified checkpoint. If neither exists, A sees `history-unavailable`, not an endless spinner.

## 16. Implementation order and completion gates

| Phase | Work | Required demonstration |
| --- | --- | --- |
| 0: record failures | Preserve current data; add deterministic reproductions for quarantine/restart and stuck delivery | A failing test corresponds to each observed incident; no reset script as the cure |
| 1: durability | Persistent inbox, operation records, receipts, dependency jobs; honest flush result | Kill process at every transaction boundary; a reported local success reopens intact |
| 2: recovery | Missing-dependency requests, classified refusal, fixed-point retry, authority outcomes | Update-before-insert, grant-after-event, final snapshot chunk loss, eviction pressure and route changes converge or report a stable cause |
| 3: shared API | oRPC bindings, scoped ORM enforcement and typed operation/query handles | Browser cannot import server capabilities; all entry paths validate schemas; every supported ORM shape enforces policy and capture; unsupported shapes fail before execution |
| 4: mesh routing | Routed authority requests and durable forwarding over existing WS/BLE | A → B → authority works across restart and link replacement without duplicate command execution |
| 5: libp2p spike | Add backend for one supported environment; bind identities and protocol streams | Same conformance suite passes; compare memory, startup, bundle size, reconnect time and target-device viability |
| 6: scale | Verified compaction, partial replication, shard migration and fencing | Offline rejoin cannot resurrect deleted data; old authority cannot write after handoff |

Scoped API conformance must exercise omitted WHERE clauses, cross-scope/principal access, aliases and outer/self joins, nested/correlated subqueries, CTEs, relations, aggregate leakage, opaque SQL/execute, prepared statement reuse after credential changes, bulk updates/deletes/upserts, RETURNING, transaction rollback on denial, ID-policy violations, and client attempts to obtain systemDb. Verify identical policy/capture semantics through named procedures, direct ORM and HTTP dispatch; verify systemDb is server-only and its bypass has no implicit replication promise.

Additional tests: disk full, revoked/expired capabilities, unknown schema, malformed envelope, expired retention, duplicate delivery on two links, changed relay incarnation, concurrent writes, partial snapshot install, multi-tab writer lock, server transaction retry, external-effect retry and replay of stale service advertisements.

Use the existing chaos/conformance tooling. Assert invariants about retained intent, scoped authorization, deduplication, receipts and final state, not just “all sockets connected.” Inject failures between persistence and acknowledgement. Test loss of every copy explicitly as an unrecoverable condition with an honest report.

Migration should be incremental: preserve the public v2 API behind adapters while adding durable operation/recovery storage; opt a demo into the proposed API; prove the failure cases; then migrate callers. New receipt, decision and snapshot messages require negotiated protocol versions and frozen wire vectors. Never silently reinterpret legacy `delivered` as authoritative acceptance.

## 17. Public API inventory

| Surface | Operations |
| --- | --- |
| Contract | defineApp over existing schema/partitions; oRPC-backed procedure/command builders; plain-object api groups; .route and typed mesh metadata |
| Node | openNode, openReplica, hostRelay, close |
| Networking | transports.add/remove, peers.list, routes.to |
| Application data | MeshClient.api.* named procedures; client.context.db scoped direct ORM; replica.drafts.save |
| Database | scoped selects/inserts/updates/deletes/transactions; supported operations enforce permissions and capture, unsupported operations fail closed |
| Query | read, subscribe, retain; coverage accompanies data |
| Operations | get, list, subscribe, waitFor; retained status survives restart |
| Recovery | list, explain, run, export, rebuild |
| Authentication | auth.update; persistent scoped capability binding |
| Auxiliary | presence.channel, blobs.put/get/retain/release |
| Inspection | status.get/subscribe, inspect.operation |
| Server | MeshServer implement/bind/http/openapi, openAuthority; explicit systemProcedure context.systemDb bypass; later hostDirectory |

The first implementation should ship fewer features with these guarantees, not all of these names at once. The essential public experience is simple: open a durable replica, use shared typed procedures, observe truthful operation state, and let recovery follow available authorized routes.
