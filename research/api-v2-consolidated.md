# Consolidated Syncmesh API proposal

Status: illustrative design, not implemented or decided. This supersedes the public API examples in `proposed-node-api-and-recovery.md`; that document remains background research. All Syncmesh builders, classes, adapter functions and hooks below are proposed. Application helpers are illustrative. No runtime code is changed.

## Contract

- Plain objects group procedures. No required `defineApp` or nested `router()` calls.
- `command()` declares a state-changing action. `procedure()` declares a read by default. Both use the oRPC-style input/output/errors/handler builder. `.route()` contains HTTP/OpenAPI information only.
- `.authority().offline('queue' | 'reject')` is reserved for commands whose actual execution requires the server. Ordinary commands execute locally and replicate automatically.
- A local command's actual implementation ships with the client. Private authority processing is registered in a separate server-only module with `.onAuthority()`.
- API methods return ordinary promises with typed errors. Hooks expose error state. Internal Result APIs can remain internal.
- Successful local writes return `{ data, operation }` after durable commit. The result is locally usable, not necessarily authority-approved.
- SQLite and Postgres exchange canonical events, not SQL. Client tables show accepted base plus outstanding local changes. Server tables expose accepted state.
- The adapter must support atomic command groups and preserve dependencies. Rebuilding pending state applies recorded operations, never arbitrary server code or external side effects.

## 1. Files and import boundary

```text
db/public.ts                 existing public Drizzle tables
db/private.ts                Postgres-only tables
sync/schema.ts               synchronization and permission configuration
sync/generated/              portable manifest, local ORM mapping, validators
shared/products.ts           local handlers and shared contracts
shared/api.ts                plain object grouping
server/products.ts           private authority reviewers and command handlers
server/runtime.ts            Postgres + HTTP/OpenAPI
client/runtime.ts            SQLite + transports
```

Public server-side ORM definitions may be a build input, but client builds import a portable generated artifact without database connections or private schemas. The adapter emits runtime-neutral query/table descriptors plus SQLite/Postgres mappings; this descriptor API is proposed, not a claim that arbitrary pgTable queries already run on SQLite. Existing v2 `fromDrizzle()` is a starting point and needs stricter compatibility validation. Generated schema metadata is not generated business logic.

## 2. Existing tables and policies

```ts
// db/public.ts — existing Drizzle schema
export const products = pgTable('products', {
  id: uuid().primaryKey(),
  name: text().notNull(),
  priceCents: integer().notNull(),
  createdBy: text().notNull(),
});

// db/private.ts — server-only; never passed into the public sync manifest
export const productCosts = pgTable('product_costs', {
  productId: uuid().primaryKey(),
  supplierCostCents: integer().notNull(),
});
```

```ts
// sync/schema.ts — build input, not a live connection
export const schema = syncSchema({
  adapter: drizzleAdapter(),
  partitions: { workspace: {} },
  roles: { workspace: ['owner', 'editor', 'viewer'] },
  tables: {
    products: sync(products, {
      partition: 'workspace',
      id: { generate: 'client', format: 'uuid' },
      immutable: ['id', 'createdBy'],
      merge: { name: 'register', priceCents: 'register' },
      allow: ({ role, owner, all, any, patchOnly }) => ({
        read: role('viewer'),
        insert: all(role('editor'), owner('createdBy')),
        update: all(
          any(owner('createdBy'), role('owner')),
          patchOnly(['name', 'priceCents']),
        ),
        delete: role('owner'),
      }),
    }),
  },
});
```

Role ordering/inheritance follows the existing schema convention. Scope membership is checked in addition to row policies. Existing `claim`, `can`, `rowIs`, `deny`, and other combinators remain available; procedures do not redefine table permissions.

The adapter derives portable types, nullability, supported keys and validators. Only sync-specific policies need declaration. Domain inputs use derived fields but explicitly exclude IDs, owner fields and private fields that the caller cannot choose. The compiler rejects unsupported database features with actionable errors. Postgres-specific numeric, generated, composite-key and extension types require supported mappings, not lossy implicit conversion. Initial support should remain a documented subset.

Database defaults run only at origination and their values enter the event. Receivers never rerun defaults. Private data is excluded from events, snapshots, receipts, recovery exports and handler outputs destined for unauthorized clients—not merely hidden in the UI.

## 3. Shared queries and local commands

```ts
// shared/products.ts — this implementation ships with the client
import { tables, rows, inputs } from '../sync/generated/public';
const { products } = tables;

export const listProducts = procedure
  .route({
    method: 'GET', path: '/products',
    summary: 'List products', tags: ['Products'],
  })
  .input(z.object({ search: z.string().optional() }))
  .output(rows.products.array())
  .handler(({ context: { db }, input }) => {
    return db.select().from(products)
      .where(input.search ? like(products.name, `%${input.search}%`) : undefined)
      .orderBy(asc(products.name), asc(products.id));
  });

export const createProduct = command()
  .route({
    method: 'POST', path: '/products',
    summary: 'Create a product', tags: ['Products'],
  })
  .input(inputs.products.pick({ name: true, priceCents: true }))
  .output(rows.products)
  .handler(async ({ context: { tx, ids, principal }, input }) => {
    const [product] = await tx.insert(products).values({
      id: ids.next(),
      name: input.name,
      priceCents: input.priceCents,
      createdBy: principal.accountId,
    }).returning();
    return product;
  });

export const updateProduct = command()
  .route({
    method: 'PATCH', path: '/products/{id}',
    summary: 'Edit a product', tags: ['Products'],
  })
  .input(z.object({
    id: rows.products.shape.id,
    patch: inputs.products.pick({ name: true, priceCents: true }).partial(),
  }))
  .output(rows.products)
  .errors({ NOT_FOUND: { message: 'Product not found' } })
  .handler(async ({ context: { tx }, input, errors }) => {
    const [product] = await tx.update(products)
      .set(input.patch).where(eq(products.id, input.id)).returning();
    if (!product) throw errors.NOT_FOUND();
    return product;
  });

export const removeProduct = command()
  .route({ method: 'DELETE', path: '/products/{id}', tags: ['Products'] })
  .input(z.object({ id: rows.products.shape.id }))
  .output(z.object({ id: z.string() }))
  .handler(async ({ context: { tx }, input }) => {
    await tx.delete(products).where(eq(products.id, input.id));
    return { id: input.id };
  });

// shared/api.ts
export const api = {
  products: {
    list: listProducts,
    create: createProduct,
    update: updateProduct,
    remove: removeProduct,
  },
};
```

Imports of z, eq, like and asc are omitted for readability. Empty patches should be rejected or explicitly defined as a no-op by input validation; no-op commands need a recorded result without inventing a row event. DELETE materializes as a tombstone internally. Read views apply scope and read rules; mutation adapters apply scope and write rules to affected rows and reject unauthorized changes atomically. A caller's input cannot set their principal.

`procedure` is an immutable read builder, including for local-only reads with no route. It can expose read-only search through POST without becoming a command. `command()` supplies the write transaction. HTTP method describes HTTP semantics, not transaction behavior; reject commands exposed through safe methods. OPTIONS is handled by the HTTP adapter. `.route()` is the oRPC OpenAPI extension; Syncmesh adds execution integration instead of reimplementing OpenAPI.

## 4. SQLite client

```ts
export const mesh = new MeshClient({
  schema: portableSchema,
  api,
  storage: sqlite('catalog.sqlite'),
  identity: persistentIdentity('catalog-device'),
  auth: sessionProvider,
  trust: enrolledAuthorityBindings,
  transports: [
    relay('wss://relay.example.com/mesh'),
    nearby({ id: 'ble' }),
  ],
});

await mesh.start(); // local boot only; no Internet requirement
const shop = mesh.on('workspace:acme');

const saved = await shop.api.products.create({
  name: 'Desk lamp', priceCents: 4900,
});
await shop.api.products.update({
  id: saved.data.id, patch: { name: 'Adjustable desk lamp' },
});
await shop.api.products.update({
  id: saved.data.id, patch: { priceCents: 5900 },
});
const products = await shop.api.products.list({});
```

Every successful command commits row projection, canonical changes, original intent, output, operation record and outbox together. Outbound changes retain operation IDs and causal dependencies. A later edit can depend on a not-yet-accepted creation. A normal restart recovers the product and pending edits. Unknown commit outcome carries a stable operation ID for lookup before retry.

There is no requirement to wait for a remote promise to open the product page. Without an authority, a configured peer-only scope reports decision `not-required`; offline behavior is the same. A multi-tenant adapter isolates scope storage and keys; `mesh.on` never shares data because two calls happen to reuse one singleton.

## 5. Private authority processing

```ts
// server/products.ts — never imported by a client
async function reviewProducts({ tx, proposal, effects, errors }) {
  // Typed helper exposes affected proposed product rows, not trusted client claims.
  const changes = proposal.changesFor(products);
  for (const change of changes) {
    if (change.kind === 'delete') continue;
    const cost = await lookupSupplierCost(tx, change.after.id);
    if (cost && change.after.priceCents < cost.minimumPriceCents) {
      // Public reason is deliberate; never serialize supplier costs.
      throw errors.PRICE_NOT_ALLOWED();
    }
  }
  // Enqueue external work transactionally; run only after commit.
  await effects.enqueue('catalog-index', { operationId: proposal.id });
}

export const authorityHandlers = [
  createProduct.onAuthority(reviewProducts),
  updateProduct.onAuthority(reviewProducts),
  removeProduct.onAuthority(reviewDeletion),
];
```

ReviewDeletion and supplier lookup are application helpers. Error contracts for public reasons must be declared in the shared command using `.errors()`; private logs can retain a restricted explanation separately. In a complete implementation, registration validates reviewer error contracts.

`.onAuthority()` returns a server-only registration without mutating the shared command. Reviewer success accepts the candidate changes; typed rejection records a public decision. The runtime stages the proposal, validates signatures, capabilities, schema, immutable fields and table policies, invokes reviewers, then atomically commits accepted changes + decision + outbound records + effect jobs. Failed reviews roll back tentative changes. No handler may directly send email or charge a card inside a retriable transaction.

A modified client can fabricate writes. Table rules always apply; a claimed procedure name is not proof its official handler ran. Per-command write-set restrictions and runtime checks must prevent invoking a weak reviewer to bypass a stronger one. Command-specific invariants needed for security must be independently enforced at authority. If they require recomputation from input, use a pure shared calculation or explicit server validation; never trust the client output or blindly rerun an insert. Raw writes must pass the same table-level authority validators or be prohibited for reviewed tables.

## 6. Postgres server and HTTP

```ts
export const server = new MeshServer({
  schema,
  api,
  storage: postgres(pool),
  identity: serverIdentity,
  authority: {
    scopes: authorizedScopes,
    signer: authoritySigner,
    handlers: authorityHandlers,
  },
  authenticate: verifySession,
  resolveScope: resolveAuthorizedWorkspace,
});

await server.start();
app.use('/api', server.handler()); // adapt to the host framework
const spec = await server.openapi({ title: 'Catalog API', version: '1.0.0' });
```

For offline-originated commands, the authority reviews captured changes and records a decision; it does not generate a new product ID or rerun local inserts. For a direct HTTP call, the server runs the shared command once against a candidate transaction, applies the same authority checks and commits once. Both paths share validation/acceptance infrastructure and deduplication.

OpenAPI describes runtime input/output schemas, declared errors, route metadata and authentication. Scope comes from authenticated server context, or an explicitly documented authorized path/header binding. Framework middleware resolves it; never use a mutable global current user.

Direct synchronous HTTP commands return the declared domain output after server commit, with operation identity in documented response headers. Mesh local commands return `{ data, operation }` with metadata outside domain output. Queued authority endpoints return a documented 202 operation resource with a status URL; they cannot pretend their immediate body is the final domain output. The generated specification must include this distinction. Operation handles are runtime objects and are not serialized as methods.

## 7. Authority-only actions

```ts
// Shared contract: no client implementation required
export const reserveSku = command()
  .authority()
  .offline('queue')
  .route({ method: 'POST', path: '/sku-reservations', tags: ['Products'] })
  .input(z.object({ sku: z.string() }))
  .output(z.object({ reservationId: z.string() }));

// Server-only implementation, registered with MeshServer's authority handlers
const reserveSkuImplementation = reserveSku.handler(async ({ context: { tx }, input }) => {
  return reserveUniqueSku(tx, input.sku);
});
```

The runtime distinguishes contract-only authority commands from local commands requiring handlers. Queue mode always returns a durable operation handle, even when online. `.offline('reject')` is the default for authority commands: attempt now or report unavailable; transmission timeout can still mean outcome unknown. A wait timeout never silently cancels an executed server action. Request expiry, cancellation and deduplication retention are explicit protocol rules.

Only the SKU reservation waits here; ordinary product creation/editing remains local. The server-only implementation cannot execute on a client that does not contain it.

## 8. State and decisions

```ts
const op = saved.operation;
await op.waitFor({ milestone: 'replicated', remoteCopies: 1, timeoutMs: 5000 });
const decision = await op.waitFor({ milestone: 'decided', timeoutMs: 10_000 });

const restored = await shop.operations.get(op.id);
const unsettled = await shop.operations.list({ unsettled: true });
const off = shop.operations.subscribe(op.id, renderOperation);
```

Readiness, local durability, remote custody, acceptance and application are distinct:

```ts
type OperationState = {
  id: string;
  local: 'durable';
  replication: { remoteCopies: number; targetMet: boolean };
  decision: 'pending' | 'accepted' | 'rejected' | 'corrected' | 'not-required';
  application: 'applied' | 'blocked' | 'superseded';
  issues: readonly PublicIssue[];
};
```

A replicated receipt is evidence of durable custody from a distinct authenticated peer and storage incarnation; two links are not two copies. Acceptance does not guarantee a field remains the winning value forever. A failed decision does not delete original intent. If creation is rejected, later edits depending on it remain visibly blocked and recoverable; users can correct and resubmit a new operation explicitly linked to the failed one. Product views must expose rejected local records as such, not silently represent them as accepted shared data.

## 9. Direct ORM and multi-table work

```ts
const rows = await shop.db.select().from(products).orderBy(asc(products.name));
const live = shop.live(shop.db.select().from(products));

const saved = await shop.write(async tx => {
  const product = await insertProduct(tx, input);
  const variants = await insertVariants(tx, product.id, input.variants);
  return { product, variants };
});
```

`context.db`, `shop.db` and transaction handles are already bound to the verified principal, authorized scope and policy version. No table-wrapping security helper is part of the public API. The adapter must enforce authorization on every source before joins, aggregation and pagination, and preserve it in nested queries, prepared statements and transactions. Business WHERE clauses never establish the security boundary. Unsupported or opaque SQL fails with `UnsupportedScopedOperation` before execution; it never falls back to an unrestricted driver. Credential/policy changes invalidate affected subscriptions and caches. This is a required adapter contract, not a claim that v2 already implements it.

Writes inside one command or `write()` are atomic within one scope, including their event group and receipt. Multi-table does not mean cross-scope or cross-shard distributed transactions. A local database transaction cannot guarantee globally current stock or uniqueness.

Direct ORM writes need table-level authority validation. They cannot bypass command review by omitting a procedure name. Existing applications writing to Postgres outside this wrapper need a transactionally reliable CDC/outbox integration with origin markers to prevent echo loops. ORM metadata extraction alone does not capture writes.

## 10. IDs

Default: client generates one stable row UUID; authority and peers preserve it. IDs allocated by `ids` are recorded with the operation; replay does not regenerate them. Operations and nodes have separate identities. Deduplicate by operation ID and detect conflicting entity creation explicitly, never silently merge unrelated inserts. Do not conflate statistical UUID uniqueness with authorization.

For legacy server-generated keys:

```ts
sync(legacyProducts, {
  id: { generate: 'server', offline: 'queue' },
});
```

That policy permits offline request/draft storage, not an already-known canonical integer key. It is incompatible with the main example's immediately canonical offline product unless a stable sync identity and mapping are added. Prefer an immutable client UUID plus a nullable server-assigned product/invoice number when the schema can change. Pending-reference remapping for legacy keys is a later explicit feature, including foreign keys, dependencies and rejection handling; not hidden temporary primary keys.

## 11. React and lifecycle

```tsx
<MeshProvider client={mesh}>
  <Catalog />
</MeshProvider>

function Catalog() {
  const shop = useMesh('workspace:acme');
  const products = useMeshQuery(shop.api.products.list, {});
  const create = useMeshCommand(shop.api.products.create);
  // products.data / coverage / error; create.mutate / pending / error
  // Creating locally updates live data after commit, even without a network.
}
```

The provider owns idempotent start/stop with a stable instance and startup error handling. Hooks adapt oRPC procedure descriptors plus the local live-query system, rather than repeatedly fetching HTTP while offline. Queries carry scoped coverage checkpoints; local empty results are not proof of authoritative emptiness. Raw query subscriptions return unsubscribe functions.

```ts
await mesh.auth.update(credentials);
const localHealth = mesh.status.get();
await mesh.flush(); // honest local barrier; failures reject with a report
await mesh.close(); // stop new writes, drain local work; do not wait forever for Internet
```

Startup opens/migrates storage once and reports errors at that boundary. Ordinary calls await local readiness or fail with a lifecycle error, never silently use memory. Per-request server contexts are isolated. Identity persistence, writer locks/incarnations and adapter durability behavior are required to avoid sequence reuse or cloned active writers.

## 12. Recovery and multiple transports

```ts
const issues = await shop.recovery.list();
const explanation = await shop.recovery.explain({ operationId });
const job = await shop.recovery.retry({ operationId });
const exported = await shop.recovery.export({ operationId });
await shop.recovery.rebuild({ source: 'authority', preservePending: true });

mesh.peers.list();
mesh.routes.to({ service: 'authority', scope: shop.scope });
await mesh.transports.add(extraTransport);
await mesh.transports.remove('ble');
```

Recovery runs automatically; the APIs are for inspection/intervention. Persist authorized blocked bytes, original signature/core, dependency edges, receipts and jobs. Fetch missing creations/policy/grants through any authorized route. Distinguish dependency absence from genuine denial. Receiving a new grant cannot retroactively authorize an old signature without an explicit validity rule.

A phone can reach authority through another phone and relay only when forwarding is implemented, authorized and authenticated end to end. Relay custody does not imply authority acceptance. Removing a transport removes a route, not data. Route changes reuse operation IDs. Bound forwarding hops, retries and resource use. A libp2p adapter may provide connections; durable custody and recovery remain Syncmesh responsibilities.

Signed snapshot manifests bind scope, schema, authority epoch, coverage and chunk hashes. Retry every missing chunk with deadlines. Stage and verify before atomically swapping the accepted base; preserve and reapply pending operations. Quotas reject additional custody rather than silently evict acknowledged local intent. If no source retains required data, report history-unavailable honestly.

## 13. Event-backed persistence

Client stores accepted checkpoints/events, pending commands/change groups, inbox/outbox, decisions, dependencies, receipts and materialized tables. Authority stores accepted events, public decisions, private state/events and durable effect jobs. These logs have different visibility; do not broadcast a universal server event stream.

Queries use materialized tables. Rebuild uses recorded events and decisions; it never reruns command handlers, private rules, clocks, ID allocation or external effects. Checkpoints plus retained log can bound history, so audit-history retention must be a separate stated guarantee. Deletion floors/tombstones prevent resurrection after compaction.

Direct Postgres changes without a captured event are outside this guarantee until an atomic capture integration exists. Rebuilding private server state also requires private events or an explicit authoritative backup/snapshot; public events alone cannot reconstruct private data.

## 14. Implementation priorities

1. Durable pending operations, inbox and receipts; crash tests around every commit/ack boundary.
2. Authority decision protocol and accepted-base/pending projection semantics, including rejected parent creations and dependent edits.
3. ORM adapter and permissions parity across SQLite/Postgres; schema compatibility checks.
4. oRPC builder integration, plain-object APIs, local bindings, server registrations and generated OpenAPI.
5. Routed recovery, verified resumable snapshots and multi-transport conformance.

Adopt behind adapters in v2. This proposal does not promise those guarantees already exist. Keep the earlier failure reproductions and wire-vector requirements. Do not replace the engine just to rename its public methods.
