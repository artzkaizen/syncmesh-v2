# The v3 surface: one noun, scope is input, writes are statements

Status: the final surface, **self-contained**. Nothing in it is deferred: what is present is
specified to work, and what is absent is absent **by principle**, not postponed. This document
now absorbs the Ditto platform comparison and the Ditto JS SDK 5.1.0 study (`ditto-comparison.md`,
mirror at `ditto-js-sdk-5.1.0/`) — every adopted lesson and every resolved gap is written here,
in place; `ultimate-spec.md` remains the rationale and the build-order roadmap. It consolidates
the shared-definition contract of `api-v2-consolidated.md` with the durable operation,
transport, replication and recovery contracts of `proposed-node-api-and-recovery.md`; protocol
depth (recovery algorithm, retention rules, snapshot manifests, idempotency horizons) stays in
those documents. Earlier drafts re-imported rejected ideas — a bound tenant, a `mesh` handle, a
hand-wired link, awaitable writes, review pipelines, queued RPCs, a relay tier, query-scoped
replication — all gone, each with its principle recorded where it died.

## 0. The contract in one paragraph

An app constructs **one object** and calls procedures on it: `client.products.list(input)`,
`client.products.create(input)`. Construction names no tenant, no workspace, no shop — scope is
a question, questions ride in inputs, and authorization is the schema's rules plus the session,
enforced identically on every peer. Reads return descriptors that adapters consume; writes are
statements whose effects the app watches reactively; every failure is a typed error value; what
lives on a device is decided by grants over whole partitions; and the durable machinery
underneath — operations, receipts, recovery, routing — is reachable through a small `$`-surface
when a screen or an operator needs it, and invisible otherwise.

## 1. One noun

```ts
// client/runtime.ts — the only wiring file a client app has
export const client = await createClient({
  schema,
  procedures: router,
  storage: sqlite(),                 // platform default location; OPFS-backed WASM SQLite in
                                     // the browser — a tab holds a real replica (§9)
  auth: sessionProvider,             // who is calling; tokens; refresh — §7
  trust: { issuer, authority },      // shipped config, identical on every peer: who signs
                                     // grants, and whose writes may correct — never runtime-derived
  admission?: admitKnownFleet,       // optional per-(peer, transport) gate — §7; absent, the
                                     // mesh self-optimizes
  transports: [
    ble({ id: "nearby" }),
    lan({ id: "room", mdns: true }),
    awdl({ id: "apple-fast" }),      // Apple ↔ Apple peer-to-peer Wi-Fi — §9
    wifiAware({ id: "fast" }),       // the NAN standard: Android 8+, iOS 26+ — §9
    webSocket({ id: "internet", bootstrap: [SERVER_URL] }),
  ],
  mesh?: { group?, maxLinks?, churn? }, // fleet shaping, defaults tuned — §9
});
```

The client **is** the api. Procedures sit at the top level; there is no second handle. Device
identity (keys, peer id, writer incarnation) is the library's problem: generated on first run,
persisted in a secure key store, never cloned by copying a data file. Opening takes an
**exclusive lock** on the data directory — a second open fails *now* with `StoreLocked`, never
silent corruption (§14). Opening succeeds once local recovery and migrations finish — it does
not wait for the internet, and a networking timeout never means "caught up".

The non-procedure surface is `$`-prefixed, grouped by what it answers:

| Surface | Operations | Answers |
| --- | --- | --- |
| `$operations` | `get`, `list` | the write's durable record, as a subscribable ref — after restart too (§6) |
| `$can` | `insert`, `update`, `delete`, `read` | may this caller do that, from a typed table reference (§6) |
| `$recovery` | `list`, `explain`, `run`, `export`, `rebuild` | what is stuck and why (§8) |
| `$transports` | `add`, `remove`, `$peers.graph`, `$routes.to` | who can I reach, over what, through whom (§9) |
| `$status` | `get`, `subscribe` | overall health plus per-source transport diagnosis (§9) |
| `$auth` | `update`, `signOut`, `status` | credential lifecycle, with `expiresAt` (§7) |
| `$grants` | `request`, `issue` | how a device's events get admitted at all (§7) |
| `$drafts` | `save`, `get` | local-only data with no replication promise |
| `$presence` | `channel(topic, key)`, `self.set` | ephemeral values; this peer's self-asserted metadata (§7) |
| `$blobs` | `put`, `get`, `stream`, `retain`, `release` | bytes outside the log, content-addressed (§13) |
| `$inspect` | `operation(id)`, `handles()`, `exportLogs`, `storagePath` | traces, leak counters, the flight recorder (§13) |
| `$flush()` / `$close()` | — | honest barriers (§14) |

`$` is framework surface, `~` is adapter surface (§5), plain names are the app's procedures.
Three tiers, three spellings, no collisions by construction.

## 2. Errors are tagged values, on `@syncmesh/result`

`Result`, `Result.try`, `Result.tryPromise` and the errors themselves come from
`@syncmesh/result` — the in-repo better-result. There is no error-code map and no shared error
base class: a stringly code map is Ditto's design (every error flattened to code + message, no
`cause`), and `TaggedError` is strictly stronger — each failure is a real `Error` subclass with
a literal `_tag` and **typed fields**, narrowed exhaustively by the compiler.

```ts
// every failure the system can name, one class each, typed payloads — declared in the
// package that owns the failure; there is no separate errors package (§16)
import { TaggedError } from "@syncmesh/result";

export class StoreLocked extends TaggedError("StoreLocked")<{ readonly path: string }> {}
export class Unreachable extends TaggedError("Unreachable")<{
  readonly service: string;
  readonly triedRoutes: number;
}> {}
export class BlobDeleted extends TaggedError("BlobDeleted")<{ readonly bytesReceived: number }> {}
export class HistoryUnavailable extends TaggedError("HistoryUnavailable")<{
  readonly operationId: OperationId;
  readonly sourcesTried: readonly SourceId[];
}> {}
// … the catalog grows with implementation; domains are UNIONS, not string prefixes:
export type SyncError = Unreachable;   // CallError / WriteError / WaitError are such unions
```

- Typed payloads, not message archaeology: `BlobDeleted` *carries* how far the fetch got;
  `HistoryUnavailable` carries the sources tried. (Ditto's equivalents carry nothing.)
- Handling is `matchError`/`matchErrorPartial`/union guards — adding a variant breaks every
  non-exhaustive match at compile time; never `switch` on a code string.
- Every throwing boundary (drivers, `JSON.parse`, third-party promises) is crossed with
  `Result.try`/`Result.tryPromise` into the named tagged error, **`cause` kept** — Ditto's
  `DittoError` has no `cause`; ours always does.
- Exactly one `Internal`, reserved for the genuinely impossible — everything nameable gets its
  own class. (Ditto ships `internal` *and* `unknown` with identical messages.)

## 3. Tables, policies and procedures are one shared definition

### Tables: existing Drizzle, plus only what sync needs

```ts
// db/schema.ts — the app's existing Drizzle tables, unchanged
export const products = pgTable("products", {
  id: uuid().primaryKey(),
  name: text().notNull(),
  priceCents: integer().notNull(),
  stock: integer().notNull().default(0),
  createdBy: text().notNull(),
});

// sync/schema.ts — a build input, never a live connection
export const schema = syncSchema({
  partitions: { shop: {} },          // add `sealed: true` for end-to-end encryption — §11
  roles: { shop: ["owner", "editor", "viewer"] },
  tables: {
    // the wrapper names its ORM, so no separate adapter declaration exists to drift from it
    products: drizzleTable(products, {
      partition: "shop",
      id: { generate: "client" },
      immutable: ["id", "createdBy"],
      merge: { name: "lww", priceCents: "lww", stock: "counter" },
      allow: ({ role }) => ({
        read: role("viewer"),
        insert: role("editor"),
        update: role("editor"),
        delete: role("owner"),
      }),
    }),
  },
});
```

The adapter derives types, nullability, keys and validators; only sync-specific policy is
declared. **Nothing is generated.** The `schema` value derives everything at construction —
`schema.tables` (query-side table objects), `schema.inputs`/`schema.rows` (validators, the way
drizzle-zod derives them), the SQLite mapping, and `schema.manifest` (the shareable
partition/grant half) — because a Drizzle table is driverless metadata with no connection to
exclude. Private tables stay out the only way that cannot drift: the module boundary —
`db/private.ts` is never imported by `sync/schema.ts`, so it is not in the value. Private data
is excluded from events, snapshots, exports and handler outputs, not merely hidden in the UI.
Unsupported database features fail at schema construction with actionable errors rather than
converting lossily — a boot error on the developer's machine, not a build step.

Merge semantics per column: `lww` (last-writer-wins, the default) and `counter` (a
PN-counter — writes are increments, `set({ stock: increment(-2) })`, the fold sums per-author
contributions, concurrent +1/+1 folds to 2; inventory counts merge *wrong* under `lww`, which
is why the schema names the exceptions). Database defaults run at origination only and their
values enter the event; receivers never rerun them. Identity is always a client UUID — there is
no server-assigned id mode, ever: a human-facing number (invoice #, room #) is ordinary
**data** the authority fills through a watch — a nullable column, not an id policy, and never a
hidden temporary primary key.

**There is deliberately no review/approval machinery in the schema.** A server-enforced rule
maps to one of three existing primitives, and needs no fourth: if the rule must gate the write,
the operation is an authority mutation (§3) — that is the test for when one should exist at all;
if the rule is mechanical (types, policies, immutable fields, merge), every receiver already
enforces it with no judge; and if bad data must be fixed after the fact, the authority
**corrects** it — an ordinary authoritative write naming its reason (§10), recorded on the
displaced operation (§6). "Changes need sign-off" is an app workflow — a proposals table written
locally plus an `approve` server procedure — not an engine mode.

### Procedures: kind first, then the terminal — handler or authority

TanStack Start puts run-location in the name (`createServerFn` bodies run only on the server;
the client gets a stub); Zero puts one mutator on both sides on purpose. Syncmesh's grammar:
the first word says **what** it is — `query` or `mutation` — and the chain's **terminal** says
who has the body. `.handler(fn)` means the body is right here and runs where your replica is;
`.output(schema).authority()` means there is no body here — the **authority** decides, and the
shared chain is the contract for its answer. The terminal sits exactly where a reader looks
for the code, so a bodiless chain answers "where's the body?" in the same breath. Each method
does one job: `.output()` declares the answer's shape (parsed at the trust boundary — the one
payload a client consumes straight off the wire), `.authority()` names who decides, nothing
more:

|  | ends in `.handler(fn)` — the replica runs it | ends in `.authority()` — the authority decides |
| --- | --- | --- |
| `query` | live local reads | private-table reads, reports |
| `mutation` | offline writes → events | the gate: uniqueness, payments |

`authority` is the system's own noun — the peer entitled to decide *before an event exists*
(§10) — not a deployment location. Reaching for the terminal means answering "does this
decision need the authority?", never "should this run on the backend to be safe?".

```ts
// shared/products.ts — ships in every bundle
export const productProcedures = {
  list: query
    .route({ method: "GET", path: "/products", tags: ["Products"] })
    .input(z.object({ shopId: z.string(), search: z.string().optional() }))
    .handler(({ input, db }) =>
      db.select().from(tables.products)
        .where(and(
          eq(tables.products.shopId, input.shopId),
          input.search === undefined ? undefined : like(tables.products.name, `%${input.search}%`),
        ))
        .orderBy(asc(tables.products.name), asc(tables.products.id)),
    ),

  create: mutation
    .route({ method: "POST", path: "/products", tags: ["Products"] })
    .input(inputs.products.pick({ shopId: true, name: true, priceCents: true }))
    .handler(({ input, db, ids, principal }) =>
      db.insert(tables.products)
        .values({ id: ids.next(), ...input, createdBy: principal.accountId })
        .returning(),
    ),
};

// shared/rooms.ts — the contract only; the body lives in a *.server.ts module (§10)
export const roomProcedures = {
  reserveName: mutation
    // no offline mode exists on authority calls: unreachable fails now, honestly — durable
    // intent is a request ROW (a .handler mutation), because events are already the queue
    .route({ method: "POST", path: "/room-names", tags: ["Rooms"] })
    .input(z.object({ shopId: z.string(), name: z.string().min(1) }))
    .output(z.object({ roomId: z.string() }))
    .errors({ NAME_TAKEN: { message: "That name is already reserved" } })
    .authority(),
};

export const router = { products: productProcedures, rooms: roomProcedures };
```

- `query…handler()` — a read that runs where your replica is: the device's SQLite (a thin
  browser client's replica lives on the server, so there it crosses the wire). The handler
  returns the Drizzle query **un-run**, which is what makes it subscribable.
- `mutation…handler()` — a write that runs on the device, **once**, inside one transaction, as
  one event. Its handler *must* ship with the client — that is the offline feature, the
  opposite of TanStack's stripping — and it never runs anywhere else: what travels is the
  event it became (§10, fold not replay).
- `mutation…authority()` — TanStack's `createServerFn`, syncmesh-flavored: the body runs only
  at the authority, ever. The shared chain holds the **contract** — `.input()`, `.output()` (a
  real schema: the success path always crosses a wire, so the answer is parsed at the
  boundary, and OpenAPI needs it), `.errors()` (the possible failures, typed) — and the
  `.authority()` terminal stands where the body would be. After it, no `.handler` exists to
  call: typestate makes a gate body in shared code unrepresentable, not merely forbidden. An
  authority call is request/response and needs a **route to the authority, now** — and a route
  counts hops: a phone with no internet standing next to a peer that has it is *routable*, and
  the call rides A → B → server with the response riding back, in seconds (§9). Only when no
  path exists at all does it fail — immediately, typed, like every RPC ever. There is
  deliberately no queue mode — the mesh already has exactly one durable
  park-and-deliver-and-answer system, events, and a queued RPC would be a second one. When
  intent must outlive the dead zone, the intent is **data**: a `.handler` mutation writes a
  request row, the server answers it through a watch, and the answer folds back as data your
  ordinary query renders (worked example: the walkthrough's room names). The body lives in a
  `*.server.ts` module (§10) that the build refuses to bundle client-side — importing one from
  client code is a resolution error, not a review comment. An app whose needs are all local
  declares **zero** of these; synchronization never involves a procedure of any kind (§9).
- `query…authority()` — the read-shaped gate: reports over private tables, admin views,
  anything a device must ask for because it may not hold the rows. Contract shared, body in
  `*.server.ts`, same as the authority mutation — it was a hole when server calls were one
  `fn` lump.
- `.route()` is HTTP/OpenAPI metadata and nothing else. The HTTP method describes HTTP
  semantics, never transaction behavior; a command exposed through a safe method is rejected.
- Inputs derive from the schema value but exclude what a caller cannot choose: ids come
  from the id policy, the principal comes from the session — a caller's input can never set
  either.

**What ships to the browser, and is that a security issue?** Yes, `.handler()` code is in
the app bundle and anyone can read it — exactly as Zero's shared mutators are in Zero's client
bundle. It is not a security issue, because of a line worth learning once: **client code is
UX; enforcement is what receivers accept.** A modified client skips any client-side check
anyway, so shipping a check reveals nothing an attacker couldn't already do — what receivers
verify (signature, grants, `allow`, immutables) doesn't weaken by being known, the same way a
lock's design being public doesn't open it. The real rule is about *which kind* of business
logic a handler contains: **mechanics** (what fields exist, how a list is filtered, how a
total renders) ships and is harmless — it is visible in any SPA's network tab regardless;
**judgment** (the supplier floor, fraud thresholds, pricing algorithms, anything whose *value*
or *existence* is a secret) must never ship — it belongs in `*.server.ts` bodies, private
tables, and watchdogs, and both fences are mechanical: a `*.server.ts` import fails client
resolution, and a private table never enters the schema value. Zero's stance is identical:
the client mutator is an optimistic courtesy; only the server pass is trusted.

Where everything runs, in one table — including what the server still checks when a device was
offline for two months:

| You wrote | Runs | Offline for two months | When its effect reaches the server |
| --- | --- | --- | --- |
| `query…handler()` | against the local replica | works — local data, honest `coverage` | reads never travel |
| `mutation…handler()` | on the device, once | works — events wait in the outbox | the **fold** re-checks signature, grant, `allow`, immutables, merge — mechanically, always; your handler is **not** re-run |
| `mutation…authority()` | at the authority, always | fails now, typed — durable intent is a request row | the body itself, in one transaction |
| `query…authority()` | at the authority, always | fails as unreachable — it needs rows this device may not hold | the body, read-only |

So no — your mutation `.handler` is not a hot path on the server. The server's hot path
for incoming events is the fold, which is engine code running the declarative checks. Your
code runs on the server in exactly two places: `*.server` bodies and watchdogs (§10).

**Why not Zero's model?** Zero deliberately runs one mutator on *both* sides: optimistically on
the client, then authoritatively on the server's push endpoint (which may override it with
extra checks), with queued offline mutations replayed in order and the client's optimistic
state rebased. That is correct **for a star topology** — Zero clients never talk to each
other, so "server state + my pending mutations, rebased when the server speaks" is cheap. It
is impossible for a mesh: syncmesh phones fold each other's writes over BLE for weeks with no
server, so a later server replay computing different results would force every peer that
already folded to rebase transitively — the P2P edge and server replay are mutually
exclusive. Same guarantee, different mechanism: Zero re-executes code; syncmesh re-checks
**data** (the fold), gates what must be preemptive (`*.server`), and repairs the rest
(watchdogs + corrections).

Zero's server-only checks are plain TypeScript in the authoritative pass — a server override of
the shared mutator (or a `tx.location === "server"` branch) reads whatever it likes and
**throws to reject**; the client's optimistic write is dropped on rebase and the app observes
the refusal via the `write.server` promise. Zero has *no declarative permission system* on
principle ("mutators are just functions that run server-side"). The reason syncmesh cannot
take that position is one sentence: **checks live where writes are seen first.** In Zero the
server sees every write before any other client, so imperative server code suffices. In
syncmesh a BLE peer may fold your write weeks before any server — so the checks peers run must
be declarative data rules (`allow`, immutables, merge) that ship to everyone, and imperative
server code is left exactly two seats: before the event exists (`*.server`) or after the fold
(watchdogs + corrections). One convergence, verbatim: external effects go through a
transactional outbox retried on the provider's idempotency. One divergence: where Zero parks
offline mutations and replays them at the server later, syncmesh parks nothing on the RPC
path — offline intent toward the server is written as **data** (a request row) and answered as
data, because events are the one durable async channel the mesh already has.

## 4. Scope is input, never construction — and partitions are held whole

A client is constructed once and knows no tenant, workspace, or shop. Any shape that binds a
scope at construction — `createClient({ instance: session.org })`, or its app-layer twin, one
client instance per org in a map — is rejected for one reason: a scope ID is ordinary **data**,
and data changes without reconstruction. The kept shape passes the scope with every call:

```ts
const products = client.products.list({ shopId: selectedShop.id });
client.products.create({ shopId: selectedShop.id, name: "Desk lamp", priceCents: 4900 });
```

- Which scopes exist for this caller is **discovered** — session, grants, an ordinary
  procedure like `client.shops.list({})` — never declared.
- Switching scope is new input ⇒ new query identity ⇒ new subscription and new collection. No
  shared mutable "current shop" anywhere.

**A scope ID in an input is a claim, never a capability.** Naming a shop grants nothing:
every peer that folds the resulting event checks the claim against the author's grants and
the schema's rules — the same evaluation everywhere. Scope can travel freely in inputs
*because* carrying it proves nothing.

**The partition is the unit of custody — held whole, or not at all.** (Custody, not
"presence": `$presence` is who is reachable; custody is what lives here.) A device holds,
entire, the partitions its grants name: the grant *is* the declaration of what lives here,
and every holder of a partition folds the same events to the exact same state — the invariant
everything else stands on. A query never triggers replication; it answers from what custody
already holds, and `coverage` (§5) says honestly how much of the world that is.

**Replica state is never query-shaped.** A filtered projection of a log does not fold to
identical state, so a device that folds may not hold a subset of a partition it claims — that
is a NEVER. Distinct from it, and allowed, is **transfer narrowing**: a peer may ask a sender
for some of its granted partitions now and others later — a request that shapes which bytes
travel, at partition granularity and no finer, never a permission and never a claim to hold
less than all of what it accepts. The row- and table-level interest machinery in today's code
is not carried forward; narrowing below the partition is the NEVER above wearing transport
clothes. "Too big for the phone" means the partition is drawn too coarse; genuinely-global
reference data that is too big for edges is authority-`query` territory. (Why Ditto needs
query subscriptions and syncmesh must not copy them: `ultimate-spec.md` G5.)

**Storage layout matches the model.** One store per partition (the *replica*: its own file,
credentials, coverage, recovery state), so leaving one is closing and deleting one file (§14).
Opening, routing reads and writes to, and recovering these replicas is the client's job, keyed
by the scope already present in input and rows. The public API mentions replicas nowhere;
`$status` and `$recovery` aggregate across them and name the scope in their reports.

## 5. Reads: an opaque descriptor, and coverage with every answer

`client.products.list(input)` returns a `Query<T>` whose public surface is **`then` and
nothing else** — everything else rides the adapter key:

```ts
interface Query<T> extends PromiseLike<Result<ReadAnswer<T>, CallError>> {
  /** Adapter surface. Not for application code. */
  readonly "~mesh": {
    readonly path: string;      // "products.list" — devtools, and half the identity
    readonly key: string;       // path + input: same question, same subscription
    readonly run: () => Runnable<T>;
    readonly live: () => Live<T>;
    readonly coverage: () => Coverage;
    readonly onCoverage: (listener: () => void) => () => void;
  };
}

interface ReadAnswer<T> {
  readonly data: readonly T[];
  readonly coverage: Coverage;
}

type Coverage =
  | { readonly kind: "local-only" }
  | { readonly kind: "partial"; readonly source: SourceId; readonly checkpoint: Checkpoint }
  | { readonly kind: "caught-up"; readonly source: SourceId; readonly checkpoint: Checkpoint };
```

Every answer carries its coverage, because empty local rows are not proof the remote scope is
empty, and `caught-up` means coverage to an identified source's checkpoint over the partitions
this query reads (§4) — never permanent global completeness.

**Four live invariants**, written into `~mesh.live` and tested in chaos (each one deletes a
race-bug class Ditto documents around):

1. The first delivery is **always asynchronous** — never during subscribe.
2. The first delivery is the **complete current result set**.
3. Delivery is **coalesced, latest-wins, always** — a slow consumer never queues snapshots;
   backpressure is the only mode, not an opt-in (`for await` and React's own scheduling are
   the ready-signals).
4. **Unchanged rows keep object identity** across deliveries, and each delivery exposes a
   **keyed diff** — `{ added, removed, changed }` by primary key — computed inside the
   subscription layer. This is what makes React memo work and what the collection adapter
   feeds from; index-based bolt-on differs are the counterexample.

### The hook speaks TanStack DB's dialect

`useLiveQuery` in TanStack DB returns more than an array, and each extra member answers a
question real screens ask. Ours matches the dialect, then adds the one word HTTP-born libraries
cannot have:

```tsx
const { data, state, status, isReady, isEnabled, coverage, error } =
  useQuery(client.products.list({ shopId }));
//    data:     readonly T[] | undefined — undefined until first stabilization, then the rows
//    state:    ReadonlyMap<RowKey, T>  — keyed access, same identity the live layer diffs by
//    status:   "idle" | "pending" | "error" | "success" | "disabled"
//    isReady:  the *local* query stabilized — TanStack's word, kept with TanStack's meaning
//    coverage: how much of the *world* has answered — the word TanStack cannot have

if (!isReady) return <Spinner />;
if (data.length === 0)
  return coverage.kind === "caught-up" ? <NoProducts /> : <StillSyncing />;
```

`isReady` and `coverage` are deliberately different facts: a query over an empty local store
stabilizes instantly (`isReady: true`) while the server has not yet spoken (`coverage:
"local-only"`). Conflating them is how offline apps draw confident empty states.

Two more TanStack conventions carried over whole:

- **Conditional queries disable, they don't crash.** `useQuery(shopId ?
  client.products.list({ shopId }) : undefined)` yields `status: "disabled"`, `isEnabled:
  false`, no subscription — the answer to "the input isn't loaded yet" is a state, not a
  conditional hook call.
- **No dependency array, ever.** TanStack derives query identity from the query's structure and
  needs an explicit `queryKey` escape hatch when a closure hides runtime values. We don't even
  need the escape hatch: a descriptor's input is plain data, so `~mesh.key` (path + input) *is*
  the identity, and there is no opaque-closure case to leak.

The descriptor stays inert until consumed — `then` runs it lazily, never at construction, so
building one in a component body is free. Awaiting returns `Result`: errors are values here like
everywhere else (§2). Reads are the one thenable surface because a read's only product is its
answer; a write's product is its effect (§6).

## 6. Writes are statements, not promises

TanStack DB has this right and it is the precedent to copy exactly: `collection.insert()`
returns a `Transaction`, optimistic state lands synchronously, the UI updates through the
reactive layer, and `tx.isPersisted.promise` exists for the rare call site that cares. Nobody
awaits an insert to see it. A local-first store deserves nothing less:

```ts
client.products.create({ shopId, name: "Desk lamp", priceCents: 4900 });
// the whole call site — the live query shows the row, and its sync column tracks the journey
```

The call returns a `Write<T>` — a tracker, deliberately **not** thenable, so the bare statement
is the blessed form rather than a floating-promise lint hit:

```ts
interface Write<T> {
  /** Allocated before commit: what an unknown outcome is looked up by after a crash. */
  readonly id: OperationId;
  /** Local durable commit. Resolves to a Result — it never rejects, so ignoring it is safe. */
  readonly committed: Promise<Result<WriteResult<T>, WriteError>>;
  /** One milestone, bounded. A timeout ends this wait and nothing else: delivery continues. */
  readonly waitFor: (goal: Milestone) => Promise<Result<OperationStatus, WaitError>>;
  readonly status: () => OperationStatus;
  readonly subscribe: (listener: () => void) => () => void;
}

type Milestone =
  | { readonly milestone: "committed"; readonly within?: Temporal.Duration }
  | { readonly milestone: "replicated"; readonly remoteCopies: number; readonly within?: Temporal.Duration };
```

The local transaction is one boundary: intent, generated changes, materialized state, outbox
and the operation record commit together, or none do. A commit whose outcome is ambiguous
returns `CommitUnknown` **with the operation id**, so the caller looks it up instead of
retrying into a duplicate.

### Operation state is a record, not an enum

Where a write has reached is several orthogonal facts, and flattening them into one linear
status is how "delivered" gets misread as "accepted":

```ts
interface OperationStatus {
  readonly id: OperationId;
  readonly local: "durable";
  readonly replication: {
    /** Distinct authenticated peers that issued durable custody receipts — not links, not
     *  unsigned cursor claims, and two copies on one host are one failure domain. */
    readonly receipts: readonly CustodyReceipt[];
    readonly targetMet: boolean;
  };
  /** Derived, never passed: an authoritative write with a reason displaced this one's values,
   *  and the log knows which operation it displaced, so the engine makes the link (§10). */
  readonly correction?: { readonly by: OperationId; readonly reason: string };
  readonly materialization: "applied" | "blocked" | "superseded";
  readonly blockers: readonly RecoveryIssue[];
}
```

The axes deliberately do not imply each other: `applied` does not mean anything approved it —
it means this device folded it; a receipt is evidence of acknowledged custody under named
retention terms — it identifies the peer and its storage incarnation, and a peer that loses
its log has its assurance marked lost and the copies replenished. Receipts persist like events
do.

A correction never deletes what it overwrites: it is a new signed operation naming what it
corrects and why, the original intent stays in history, and the reason renders where the
author is — the operation record.

### Row state is a column, not a lookup

An earlier draft had `useSyncOf(client.$sync, "products", product.id)` — a string table name and
a foreign key, correlated by hand against rows that came out of a **handwritten** query. That
cannot work: queries are the app's own Drizzle — joins, projections, renames — so the framework
does not know which table a row "is", and asking the developer to restate it as a string is the
bug, not the fix. The place that already names the table, typed, is the query. So that is where
row state lives — as a selectable value:

```ts
list: query
  .input(z.object({ shopId: z.string() }))
  .handler(({ input, db }) =>
    db.select({ ...columns(tables.products), sync: syncOf(tables.products) })
      .from(tables.products)
      .where(eq(tables.products.shopId, input.shopId)),
  ),
```

```tsx
const { data, isReady } = useQuery(client.products.list({ shopId }));
if (!isReady) return <Spinner />;
// each row has .sync because — and only because — list's handler selected it above
return data.map((p) => <Row name={p.name} badge={p.sync} />);
```

`.sync` is not framework magic on the result — it is a column the handler put in its own
`select`, exactly like `name`. A query whose handler never selects `syncOf` returns rows with
no `.sync`, and the type says so.

**Cost, concretely.** The engine keeps per-row write progress once, in one internal state table
(row key → state), maintained regardless of who asks — that is what acks update. `syncOf(table)`
compiles to a join against that table on the named table's primary key at query time; nothing is
stored per query, and what lands in a result set is one small enum per row that was going to be
rendered anyway. This is *cheaper* than the alternative, not dearer: a `useSyncOf` hook per row
means one subscription per visible row all poked by a global "something acked" signal, while a
selected column means sync transitions invalidate only the queries that asked — a query that
selects no `syncOf` never re-runs on an ack at all.

It is opt-in per query on purpose: the two screens with a sync badge select it; reports,
pickers and settings queries don't and pay nothing. In a join you say whose sync you mean,
exactly where you already said whose columns you want. `operationOf(table)` is the sibling
column carrying the row's pending operation id — the join key into `$operations`. There is
deliberately no `correctionOf` column: a correction's *why* matters to the author of the
displaced write, and lives on their operation record — to a reader who never wrote the old
value, the corrected value is simply the value. Where the why must be public forever, it is
data: a column or audit table the correction also writes.

### The handle survives restart

```ts
const restored = client.$operations.get(operationId);   // an OperationRef: same identity, subscribable
const unsettled = await client.$operations.list({ unsettled: true });
```

```tsx
const op = useOperation(client.$operations.get(operationId)); // the full record, for a detail view
const allowed = useCan(client.$can.insert(tables.products));  // typed reference, not "products.insert"
```

Which is the deeper reason a write must not be a promise: its interesting states outlive any
call site — a write made offline on Tuesday replicates on Thursday and may be corrected next
month. The general rule all three surfaces obey: **a hook takes exactly one descriptor, and a
descriptor is built from a typed reference — a procedure call, a table object, an operation
ref — never from a string naming something the type system already knows.** And every handle —
an `OperationRef`, a watch registration, any observer — is `Disposable` (`Symbol.dispose`),
idempotent to cancel, and **never GC-coupled**: dropping a reference leaks loudly into
`$inspect.handles()` (§13) rather than silently killing a subscription, which is the failure
mode Ditto documents instead of fixing.

### Failure channels, each in its place

- **Invalid input** throws synchronously at the call — the input schema validates
  synchronously, so a bad call never becomes a background mystery.
- **A refused transaction** (rules deny, storage full, capability expired) retracts the staged
  rows, resolves `committed` with the typed error, and emits telemetry — visible even when
  nobody kept the `Write`. Keep the user's draft (`$drafts`); show no saved indicator.
- **A correction** arrives as an authoritative overwrite, recorded on the displaced
  operation — days later if need be, never as an exception anywhere.

A caller that needs the row's id synchronously supplies it in the input (client-generated ids
are the default). A caller that must gate on durability awaits `.committed` — save-and-navigate,
tests. Everything else writes and moves on. The contract is **read-your-own-writes, same tick**: a
query built after the statement reflects the staged row — how the engine achieves that is its
business, but the guarantee is not optional and not phased. And deliberately still no
`useMutation`: there is no in-flight state worth a hook.

## 7. Auth, admission, and the two metadata channels

`auth: sessionProvider` supplies who this device's user is and how to prove it. Application
calls never name a principal — a device has one caller, and letting a call site pick one is how
"acting as" bugs ship. The provider **is** the refresh handler — Ditto's real insight, kept,
with its runtime crash deleted (their `setExpirationHandler` is optional-until-sync-start and
missing it throws; ours is a required constructor argument, so the mistake is unrepresentable):

```ts
type SessionAsk = {
  readonly reason: "initial" | "refresh" | "expired";   // one callback covers all three
  readonly deadline: Temporal.Instant | null;           // Temporal, never bare seconds
};

client.$auth.status();  // { principal: Principal | null, expiresAt: Temporal.Instant | null }
                        // one source of truth for session logic AND the "expires in 4 min" UI
await client.$auth.update({ capability: refreshed });   // wakes blocked work waiting on it
await client.$auth.signOut({ then?: async (client) => void });
// `then` runs after sync stops and before credentials drop — purge and credential-clear
// cannot interleave with new writes (Ditto's cleanupFn ordering, kept)
```

Denials are structured data — the grant set or a typed reason — never a JSON string to parse.
A changed session invalidates affected subscriptions and prepared statements rather than
letting them keep answering as the old caller. Revocation prevents future participation; it
cannot unread plaintext an offline device already holds — the API does not pretend otherwise.

**Session auth is not mesh admission.** `auth` says who the *user* is; a device also needs its
*events* admitted by peers, and that is a **grant** — a signed statement from the scope's
issuer (`trust.issuer`, §1) that this peer may write these partitions, which is what every
receiver's fold checks (§10). A new device asks on every available link with
`client.$grants.request(invite)`; the admitting side — an admin device holding the issuer key,
or the server — answers with `$grants.issue({ device, partitions, role })`. Until a grant
lands, the device runs locally and nothing it writes is folded by anyone else; when one lands,
its blocked work wakes (§8). Revoking a grant is the real enforcement everything else defers
to: the door, closed.

**And neither is the connection gate.** The optional `admission` handler (§1) decides, per
**(peer, transport)** pair — allow LAN, deny BLE — whether a *link* forms at all:

```ts
admission?: (ask: {
  readonly peer: PeerId;
  readonly transport: TransportSource;
  readonly metadata: Readonly<Record<string, unknown>>;   // self-asserted — never a security input
  readonly vouched: Readonly<Record<string, unknown>>;    // carried by the grant — the trusted channel
}) => Promise<"allow" | "deny">;
```

Three properties, all field-proven by Ditto's gate: it **fails closed** (a slow or throwing
handler denies, bounded by a `Temporal.Duration` timeout); a deny is **retry-after-backoff**,
so policy changes heal the mesh without a rendezvous; and it shapes **topology only** — an
allowed connection grants no data access, and grants/`allow` rules can never be bypassed by
one. The two metadata channels feed it and the presence graph alike:
`client.$presence.self.set(metadata)` is self-asserted (≤ 4 KB JSON, eventually consistent,
may lag a peer's first appearance) and is for cosmetics; vouched claims ride the grant, signed
by the issuer, and are the only channel a security decision may read.

## 8. Recovery is a durable subsystem with a small door

Recovery runs automatically — persisted jobs, dependency edges, bounded backoff, wake-on-arrival
(the full algorithm is `proposed-node-api-and-recovery.md` §12). The `$recovery` surface exists
for the screen an operator opens when something stays stuck:

```ts
const issues = await client.$recovery.list();
const plan = await client.$recovery.explain({ operationId });
// structured causes, dependencies, routes tried, retry schedule, next action

const job = await client.$recovery.run({ operationId });  // idempotent wake, never a discard
const bytes = await client.$recovery.export({ operationId }); // user-controlled: contains app data
const swap = await client.$recovery.rebuild({ source: "authority", preservePending: true });
```

```ts
type RecoveryIssue =
  | { kind: "missing-dependency"; operationId: OperationId; dependencies: readonly DependencyRef[] }
  | { kind: "missing-capability"; operationId: OperationId; issuer: PeerId }
  | { kind: "unsupported-version"; operationId: OperationId; required: string }
  | { kind: "authority-unavailable"; operationId: OperationId; retryAt: Temporal.Instant }
  | { kind: "storage-pressure"; requiredBytes: number }
  | { kind: "history-unavailable"; operationId: OperationId; sourcesTried: readonly SourceId[] }
  | { kind: "snapshot-untrusted"; source: SourceId }
  | { kind: "manual-conflict"; operationId: OperationId; versions: readonly string[] };
```

`rebuild` is a last resort: it stages a verified snapshot and pending operations before
swapping the base, leaves the old replica intact on failure, and never resets storage or
deletes the outbox. When no authorized source retains required history, the answer is a durable
`HistoryUnavailable` with export as the exit — an honest report, not an endless spinner.

## 9. Transports: four adapters, one session per peer, a mesh that shapes itself

```ts
// the adapters, complete — discovery toggles are separate from transport toggles:
ble({ id })                                  // low power, high reach, few slow connections
lan({ id, mdns?: boolean, multicast?: boolean }) // the fast offline room: same access point
awdl({ id })                                 // Apple Wireless Direct Link: Apple ↔ Apple, no AP
wifiAware({ id })                            // Wi-Fi Aware (NAN standard): Android 8+, iOS 26+
// two adapters, not one umbrella: AWDL and Wi-Fi Aware do not interoperate with each other
webSocket({ id, bootstrap })                 // dial-out to known addresses (the server)
http({ id })                                 // the thin-client degenerate mode (§10)
webSocketListener()                          // accept — server-side
// an adapter unsupported on this platform fails construction with a typed error naming it
```

Runtime management exists for the rest — a settings screen toggling BLE, a diagnostic pane:

```ts
const added = await client.$transports.add(webRtc({ id: "p2p" }));
const removed = await client.$transports.remove("nearby", { drain: true });
// Results, both; removing a transport removes a route, never replica data.
const graph = client.$peers.graph();     // snapshot; subscribe for full-graph updates
const routes = client.$routes.to({ service: "authority", scope });
```

**One session per peer.** Two open links to the same peer behave as one connection: a single
logical cursor exchange plans each frame onto exactly one link — bulk prefers bandwidth,
control and recovery prefer latency — so nothing is duplicated by choice (`(author, seq)`
dedup remains the backstop, never the plan), and a transfer interrupted by a link drop
**resumes by cursor** on a surviving link, never restarting. Fragmentation stays per-transport,
below the session; the exchange sits above it, unaware of mediums.

**The mesh shapes itself.** On start, aggressive discovery; then an efficiency phase that
declines redundant links (each idle link costs CPU and battery). Islands are prevented two
ways — a density target and periodic random re-peering (`mesh.churn`) — and `mesh.maxLinks`
budgets each medium. `mesh.group` segments fleets that share an app but should not
auto-connect; its doc comment carries the disclaimer it must: **an optimization, not a
security control** — dial-out bypasses it, and data isolation comes only from grants and
`allow` rules.

**Routes span hops.** Peers exchange signed route advertisements — `{ service|scope, nextHop,
hopCount, expiresAt }` — hop-limited, staleness-expired, forwarding-budgeted. `$routes.to`
answers with the chosen path and hop count; a mid-request hop failure re-routes if any path
remains, else fails typed. Deliberately **not** a general DHT: a room, a building, a convoy —
bounded advertisement radius, no global lookup. The presence graph is the substrate: full-graph
snapshots (immediate on subscribe, whole graph per change — consumers diff), deterministic edge
ids, edges labeled by transport, peers carrying `deviceName`, platform, compatibility, and both
metadata channels (§7), labeled by provenance.

**`$status` is diagnosis, not a boolean.** Per-source conditions, actionable and
user-attributable, delivered as an accumulated snapshot plus a change stream:

```ts
type TransportSource = "ble" | "lan" | "awdl" | "wifi-aware" | "websocket" | "mdns"; // discovery ≠ transport
type TransportCondition =
  | "ok" | "connecting-failed" | "listen-failed" | "discovery-failed"
  | "radio-off" | "no-permission-central" | "no-permission-peripheral" | "no-hardware"
  | "backgrounded" | "temporarily-unavailable" | "unknown";

client.$status.get(): {
  readonly health: "local-ready" | "catching-up" | "offline" | "blocked-recovery"
                 | "auth-required" | "storage-degraded";
  readonly transports: ReadonlyMap<TransportSource, TransportCondition>;
};
```

That vocabulary is what lets a UI render "Bluetooth is off — turn it on to sync with nearby
devices" instead of a red dot; central and peripheral BLE permissions are split because
platforms split them. Process lifetime is stated once: active subscriptions and transports
keep a Node process alive; `$close()` is how a process ends deliberately.

**Online means routable, not "this device holds an internet connection."** There are three
weathers, not two. (1) *Direct*: the phone has internet; everything is one hop. (2) *Bridged*:
the phone has only BLE, but a peer in range has internet — that peer is a **live bridge**:
server calls are forwarded through it hop by hop (end-to-end authenticated and sealed, so the
bridge carries opaque envelopes and can neither impersonate the caller nor read the payload),
and events flow through it in the same seconds, because the bridge's two open links each see
the other side's gap and push immediately. A bridged phone can make server calls and even
reach `caught-up` coverage without ever touching the internet itself. (3) *Dead zone*: nobody
in range has a path; server calls fail now, honestly, and durable intent is a request row
(§3) while events keep exchanging peer-to-peer until anyone finds a route. The same peer is a
**bridge** when its links are open simultaneously and a **courier** when they are not — one
exchange protocol, two tempos.

**How everybody catches up.** Every write anywhere is an event in its author's append-only
log, numbered `(author, seq)` and signed. A node holds the events it has admitted — its own
and everyone else's — plus the tables folded from them. When any two nodes link (phone–server
over WebSocket, phone–phone over BLE), they exchange cursors: *author → highest contiguous seq
I hold*. Each side then streams exactly what the other lacks, **in both directions at once** —
the phone's offline Tuesday goes up, the office's corrections and the other devices' edits
come down, in the same session. `(author, seq)` makes delivery idempotent (a duplicate is a
skip) and carrier-independent: phone B can carry phone A's events to the server without the
server caring who brought them. Catching up is not a mode — it is the same exchange with a
bigger gap. A brand-new device is cursor zero everywhere and receives history, or a verified
checkpoint plus the tail where history has been compacted
(`proposed-node-api-and-recovery.md` §12–13). The acknowledgements flowing back are what
`syncOf` and custody receipts report. No procedure is involved anywhere in this: procedures
are how *this* node asks questions and makes writes; the exchange beneath them moves only
events.

The adapter contract stays small, so a medium is a plugin rather than a fork:

```ts
interface TransportAdapter {
  readonly id: string;
  readonly start: (context: {
    readonly identity: NodeIdentity;
    readonly accept: (link: AuthenticatedLink) => void;
    readonly status: (update: TransportStatus) => void;
  }) => Promise<Result<void, TransportError>>;
  readonly dial: (address: Address, signal: AbortSignal) => Promise<Result<AuthenticatedLink, DialError>>;
  readonly stop: () => Promise<Result<void, TransportError>>;
}
```

A link authenticates its peer through a vetted handshake — a `remotePeer` string is not
authentication — and everything above it (session replication, blobs, requests, recovery) is
transport-agnostic. No platform is promised every medium — but the browser is promised the
full client: `sqlite()` resolves to OPFS-backed WASM SQLite there, so a tab holds a real
replica, works offline, and folds like any phone. The no-partition HTTP mode remains what it
is — the right shape for an SSR shell's first paint — a mode, not the browser's ceiling.

## 10. The server: a node with extra duties, not a different world

A server is a syncmesh node like any device: it folds events, holds partitions, speaks
transports. What makes it *the server* is two duties — run `.authority()` bodies, answer thin
HTTP clients — plus one power no other node has: its writes are authoritative, so it can
correct.

```ts
// server/rooms.server.ts — the *.server.ts suffix: the build never bundles it client-side
import type { AuthorityHandlers } from "@syncmesh/server";

export const handlers = {
  rooms: {
    reserveName: async ({ input, db, ids, principal, errors }) => {
      await requireShopAdmin(db, principal, input.shopId);  // app rule, on top of table policy
      const inserted = await db
        .insert(tables.rooms)
        .values({ id: ids.next(), shopId: input.shopId, name: input.name })
        .onConflictDoNothing()    // (shopId, name) is unique — the constraint IS the check
        .returning();
      const room = inserted[0];
      if (room === undefined) throw errors.NAME_TAKEN();
      return { roomId: room.id };
    },
  },
} satisfies AuthorityHandlers<typeof router>;

// server/runtime.ts
export const server = await createServer({
  schema,
  procedures: router,
  handlers,                       // the router's .authority() leaves, mirrored — checked by types
  watchdogs: [priceFloor],
  storage: postgres(pool),                        // rls: the database itself is the read filter
  auth: (request) => verifyCapability(request),   // the HTTP door only → a principal, nothing else
  transports: [webSocketListener()],
});

export default server.fetch;    // a standard fetch handler — mount it anywhere
const spec = server.openapi({ title: "Catalog API", version: "1.0.0" });
// from .route() metadata — server calls are plain request/response, so the spec is too
```

**Two doors, one rule set.** A device arrives through the **mesh door**: its identity is the
authenticated link handshake plus its grants, `auth` is never consulted, and its writes are
events to fold under the schema's rules. A thin client (a browser with no
local partition, §9) arrives through the **HTTP door**: `auth` turns the request into a
principal, and the *same* shared query/mutation handlers run once against Postgres as that
principal — RLS compiled from the schema's `read` rules makes a handler's plain `db.select()`
already the caller's view. Scope stays input at both doors; neither door binds one. An HTTP
query runs once and returns its rows — nothing pretends to be live over a medium that cannot
keep the freshness promise.

**Replication is a fold, not a replay.** Where does a phone's Tuesday write enter Postgres?
Through no handler at all. A mutation's handler runs **once**, at origination, on the device
that made the write; what replicates is the event it became — table, row key, cells, stamps,
author, signature. When that phone connects, the listening transport authenticates the link,
the two peers exchange cursors ("what have you seen of each author?"), and the missing events
stream both ways. The server admits each batch through the same pipeline every peer runs:
verify the signature and the author's grants, check the schema's rules (allow, immutable,
types), merge by the table's declared semantics, and materialize the surviving cells into its
own tables — inbox, fold and Postgres rows in one transaction, acknowledged only after durable
commit. Rerunning handlers would be wrong, not merely wasteful: a handler re-executed later,
elsewhere, with other clocks and other ids diverges, while the fold of the same events
converges from any order. That is why the server needs no per-table ingestion code: the schema
compiled the mapping, and `webSocketListener()` is the door it arrives through.

**What the fold cannot check, the server gates or repairs — it never vetoes.** The fold
verifies everything *shared*: signature, grants, the table's `allow` rules, immutable fields,
types, merge — a large, declarative set, and the design pressure is to push every rule you can
into it. What remains are rules needing what no device has: private data (a supplier cost), a
global view (uniqueness, quotas). Those cannot be checked *at* the fold even by the server,
because refusing to fold an event that other peers already folded is divergence — a fold-time
veto is the one option that does not exist, and the cut review pipeline was that veto wearing
process clothes. So each such rule picks one of two places:

- **Gate** — a violation must never be visible: then the write was never local. The column is
  admin-only in `allow`, or the operation is an authority mutation; the check runs before
  an event exists.
- **Repair** — a transient violation is tolerable: the server *observes and corrects*.
  Detection is a query like any other reaction; enforcement is a correction:

  ```ts
  // server/watchdogs.ts — detection is a subscription, enforcement is a correction
  watch(server.api.products.list({}), async ({ data }) => {
    for (const product of data ?? []) {
      const floor = await minimumPrice(privateDb, product.id);
      if (floor !== undefined && product.priceCents < floor)
        server.api.products.update(
          { id: product.id, priceCents: floor },
          { reason: "That price is below the allowed minimum" },
        );
    }
  });
  ```

  This converges: once corrected, the detection stops matching, and re-running corrects
  nothing. A device that keeps re-writing the bad value keeps getting corrected — and a device
  doing that maliciously is a grants problem, revoked at the door, not a data problem.

  A watchdog watches **state**, not the procedure that "defines" the write, because a violating
  state can be born with no procedure to blame: device A sets a price of 500 while the office
  concurrently raises that product's floor to 600 — both writes were valid where they were
  made, and the violation exists only after the merge. A check attached to a procedure has no
  invocation to fire on there, and misses every other route to the same rows besides (another
  mutation, a fabricated event). The *file* is yours to organize — register the watch right
  beside the product procedures' server code if that reads better; what the API fixes is the
  key (a query over data), never the location.

The choice is per rule, made where the schema is designed: shared and mechanical → `allow`;
must-never-be-seen → gate; eventually-true → watchdog and correction, with the violation window
visible and auditable rather than silently pretended away.

**Server bodies are a typed mirror of the router — nothing is registered.** The `handlers`
object has the router's shape filtered to its `.authority()` leaves: plain async functions,
keyed by the same paths, with `input`/`output`/`errors` inferred from each contract.
`satisfies AuthorityHandlers<typeof router>` makes completeness a **compile error** — a missing
body, an extra body, or a drifted signature is a red squiggle at the object literal, not a
boot check and never a deploy surprise. There is no wrapper and no registration value; the
`*.server.ts` suffix is the bundler-enforced boundary (TanStack Start's discipline): a client
import of that module fails resolution, so the body cannot leak into an app bundle even by
accident. At runtime, one
transaction commits handler execution, idempotency record, database change and replication
outbox together. Ids from `ids.next()` are recorded with the request, so a retry of the same
request id and payload returns the previous result — same room id included; the same id with
different input is `IdempotencyConflict`; beyond the retry horizon, `RequestExpired` — old work
is never executed as new.

**A correction is a write, not a pipeline.** When the office must fix data — a price below the
floor, an entry from a revoked device — it does not judge a proposal; it writes, and says why:

```ts
server.api.products.update(
  { id: productId, priceCents: floor },
  { reason: "That price is below the allowed minimum" },
);
```

The reason is the only extra argument, and it rides the event. Nobody supplies an operation id
— a maintenance job knows the **row** it is fixing, not which write broke it — and nobody needs
to: the log already knows which operation's values this write overwrites, so the engine derives
the link. The displaced operation reports `correction: { by, reason }` (§6) — the author's
device renders the why; everyone else simply folds the new value — and the original intent
stays in history.
`server.api` is the same procedure surface bound to the server's own principal, whose writes
authority rules make win. Run it from a maintenance job, an admin app calling an authority mutation,
or by hand — it is ordinary in every way except who signs it.

**There is no effects registry.** A server that wants to react to data — index into search,
fire a webhook — is a node with queries: subscribe to the query and feed the job queue the app
already has. The one rule worth stating is about the outside world, not about syncmesh: an
external action retried against a provider needs the provider's idempotency, because no local
transaction can promise exactly-once email.

An authority call from a device addresses a **service and scope** and may travel
A → B → server, authenticated end to end; forwarding never lets B impersonate A.

The escape hatch is explicit and server-composed: `systemProcedure({ reason })` grants
`context.systemDb`, which bypasses scope and policy, has no capture or replication promise, and
cannot be requested by a wire argument or route. It exists for operators; an uncaptured SQL
write is not a syncmesh write. Relaying is a role every node already plays (§11). And there is
no sharding story coming, because there is nothing to shard: **scale is more scopes, never
more writers per scope** — deciding doesn't commute, so each scope
names exactly one deciding server in `trust` (per-scope entries when scopes live on different
machines), and moving a scope is an operational handoff: snapshot, then a signed epoch bump in
the scope's policy so the old authority's post-handoff signatures are refused everywhere. No
directory service, no leader election, ever — a scope that needs two writers is two scopes.

## 11. Relaying is a role, not a tier

There is no `createRelay`, no relay fleet, no third construct. Two facts make one redundant:

**The server is the relay.** The relay role is "an always-on peer that holds everything and
exchanges with everyone" — which is `createServer`, already. Nothing extra is deployed,
configured, or named. When a phone that syncs at 2 AM and a phone that syncs at 9 AM have
"exchanged through the relay", they exchanged through the server.

**Every peer is a carrier.** The same exchange and custody receipts that put phone A's events
on the server put them on phone B first, when B is the one in BLE range: B verifies the
envelope and A's grant, stores the events, issues the receipt (`remoteCopies: 1`, §6) — and
hands them to the server whenever *B* next connects. A → B → server, with nobody configured as
anything. Forwarding budgets and grants bound it: a peer carries only scopes it is granted,
and custody is never acceptance — a carried write reports `syncOf: "delivered"`, nothing more.

**There is no broadcast.** A node never sends anything "to everyone"; it answers each open
connection's gap. Its state is signed events keyed `(author, seq)` plus, per connected peer,
that peer's cursors. When a new event arrives on any link, it checks every *currently open*
link: whoever's cursor shows the gap gets it pushed now; whoever is offline gets nothing — the
event sits in custody until their next cursor exchange claims it. "Everyone eventually has
everything" is not a broadcast primitive; it is the emergent sum of pairwise gap-filling,
which is why one code path serves the live case (both phones connected at once) and the
2 AM/9 AM case (never co-present) with no special mode.

**On the server, the wake signal is the fold's own commit — no message bus exists.** The
server is a node with many links: a fold transaction commits into Postgres, the same
**in-process** post-commit signal that invalidates live queries and wakes watchdogs also wakes
the session layer, and each open session pushes its peer's gap — connected phones see the
event milliseconds after commit, absent phones find it in the log later. There is no Redis and
no pub/sub service, because there is no publish: only sessions answering gaps off one shared
log. The single topology that needs a cross-process wake — several WebSocket-terminating
processes over one Postgres — uses **Postgres `LISTEN/NOTIFY`**, carrying no payload beyond
"a partition advanced": each process wakes, reads the log it already shares, pushes gaps as
before. A missed notification is healed by the next cursor exchange, because the log is the
truth and the wake is only latency. A second stateful service for signaling is a NEVER: it
would duplicate the bus the database already is. Tapping Postgres **logical replication**
(a slot on our own tables, Zero-style) is equally a NEVER: the WAL is Postgres's private
event log and ours is the application's — a slot would deliver, through a singleton consumer
with WAL-retention risk, news of commits the fold itself just made, and could never serve the
SQLite side of the mesh anyway. If the NOTIFY commit lock ever binds, the escalation is
short-interval head-polling of the log, not a slot.

A pure-custody box — the clinic's LAN relay, an untrusted regional host — is not a future
tier: it is `createServer` given the schema's manifest half and no `handlers`, no `watchdogs`,
no `auth`. Nothing remains to build for it, so nothing is deferred. And a partition declared
`sealed: true` (§3) is end-to-end encrypted: every carrier including the server's custody role
holds ciphertext; folding into Postgres, watchdogs and corrections are *structurally*
unavailable for that scope (a judge cannot read), while `*.server` calls still work, sealed to
the service. Sealing is the stated trade — operator-proof custody in exchange for server-side
judgment — chosen per partition, finally, here.

## 12. Collections

```ts
const products = createCollection(
  syncmeshCollection(client.products.list({ shopId: selectedShop.id }), {
    onInsert: ({ transaction }) => client.products.create(rowOf(transaction)).committed,
  }),
);
```

The adapter opens `~mesh` like every adapter: `key` is the collection identity (new input ⇒ new
collection — dynamic scope falls out for free), `live()` is the sync source with §5's keyed
diffs and row-identity preservation, `coverage()` gates the ready state. Row identity defaults
to the schema's primary key, `getKey` overrides for joins. Mutation handlers are explicit
bindings to procedures and **non-optimistic passthroughs** returning `.committed`: the local
commit is already the fast path, and layering TanStack's optimistic overlay on a local-first
store is where phantom rollbacks come from. Per-row sync state rides the rows themselves — a
query that selects `syncOf` carries it into the collection as an ordinary column.

## 13. Blobs and diagnostics

**Blobs: cheap refs replicate eagerly; bytes move on demand, observably.** What lives in a row
is a branded `BlobRef` — `{ hash, byteLength, hints }` — small, replicating with the document,
sufficient to render filename/size UI and start a fetch before a single payload byte arrives.
(Ditto's token-in-document pattern, kept; its forgeable structural token replaced by a brand,
which deletes their invalid-token error class at compile time.)

```ts
const put = await client.$blobs.put(fileOrBytes, { hints });   // → Result<BlobRef, …>
const fetch = client.$blobs.get(ref, { onProgress?: (got: number, total: number) => void });
const done: Result<Blob, BlobDeleted | BlobTransferFailed> = await fetch; // PromiseLike + events
fetch.release();                                    // one verb: cancels in-flight, releases held
client.$blobs.stream(ref): ReadableStream<Uint8Array>;  // no whole-buffer forcing on RN video
client.$blobs.retain(ref); client.$blobs.release(ref);  // refcounted local presence for bytes
```

One tagged terminal instead of Ditto's three channels (throw vs rejection vs sentinel `null`):
`BlobDeleted` — every replica released the blob before a full copy arrived — is a named error
*with evidence* (`bytesReceived`), not a `null`. A fetch pins bytes locally; `retain`/`release`
refcount them; an unreachable blob never completes and is visible in `$inspect` until released.

**`$inspect` has teeth.**

```ts
client.$inspect.operation(id);      // the full trace an operator pastes into a bug report
client.$inspect.handles();          // { observers, subscriptions, operations, fetches, links } —
                                    // live counts; chaos asserts all zeros after every scenario
client.$inspect.exportLogs(path);   // per-INSTANCE bounded flight recorder: always-on at debug,
                                    // JSONL-gz, size- and age-capped — noise is evidence
client.$inspect.storagePath;        // the resolved path, whatever sugar configured it
```

The flight recorder and leak counters are Ditto's two best ops ideas (`getBridgeLoad`, the
15 MB/15-day debug ring buffer) with their process-global, last-instance-wins disease removed:
everything here is per-instance and dies with `$close()`.

## 14. Honest barriers, and storage that sheds whole partitions

```ts
const drained = await client.$flush();   // Result<FlushReport, FlushError>: failed jobs named
const closed = await client.$close({ within: Temporal.Duration.from({ seconds: 5 }) });
// stop admitting work, establish a barrier, drain what started, close stores, release the
// directory lock — never wait forever for remote delivery, never claim more than committed
```

Normal termination is not required for durability — every acknowledged write already committed.
Boot and shutdown bracket the same lock: opening takes it exclusively (`StoreLocked` for a
second opener, §1), `$close()` releases it.

**Storage pressure: partitions detach wholly; there is no row eviction.** A device sheds
storage the way the architecture sheds everything — whole partitions, whole files. Detaching
closes the replica and deletes its file (the same gesture as leaving a scope); re-attaching
later is a grant plus checkpoint + tail, converging like any newcomer. Local forgetting, never
deletion: every other holder keeps the data. Two guards, absolute: a partition holding
**unacknowledged local intent refuses to detach** (the refusal reports what is unsent), and
compaction floors remain protocol. The automatic variant is a budget —
`sqlite({ budget: { maxBytes, detach: "suggest" | "lru-idle" } })` — that sheds
least-recently-used *idle* partitions, never guarded ones. Row-level eviction would create
partial partitions, which is §4's rejected projection wearing a storage hat; "the phone filled
up" is answered with the same knife as every scaling question: finer partitions, granted
precisely. **Forgetting** remains a separate destructive action that reports pending work
before deleting anything; retention and migration rules are protocol, not API
(`proposed-node-api-and-recovery.md` §13).

## 15. The rules behind the shapes

1. One noun. The client is the api; machinery is `$`-surface on it; there is no second handle.
2. One definition. Tables and procedures are declared once and serve device SQLite, server
   Postgres, HTTP and OpenAPI; the schema value derives its own artifacts — nothing generated,
   never a connection.
3. Scope is input. Construction names no tenant; IDs are data; per-scope storage is internal.
4. Adapter machinery rides `~mesh`. A read's public surface is `then`, alone; what lives on
   this device is decided by grants over partitions, never by a descriptor.
5. Writes are statements. Effects are watched reactively; the operation record is orthogonal
   axes that survive restart; nothing conflates delivered with accepted.
6. No string coordinates. Row facts (`syncOf`, `operationOf`) are columns the
   query selects; hooks take one descriptor built from typed references — a procedure call, a
   table object, an operation ref — never a name the type system already knows.
7. Every read answer carries coverage; empty is never silently authoritative.
8. The caller comes from `auth` — construction on a device, per-request on a server — and no
   call site ever picks one. Server bodies are a typed mirror of the router's `.authority()`
   leaves — a missing body is a compile error; a correction is an ordinary authoritative write
   with a reason, not a review pipeline; a rule that must gate a write is an authority
   mutation, not an engine mode.
9. Reaching a peer is routing, not configuration; recovery is automatic, with a small door for
   operators; every barrier tells the truth about what it drained.
10. Presence is per-partition and whole: grants decide what lives on a device, every holder of
    a partition folds identical state, and rendering pulls nothing. Partial partitions do not
    exist — not for replication, not for storage.
11. Live queries keep four promises: first delivery async, first delivery complete, coalesced
    latest-wins always, unchanged rows keep identity with keyed diffs.
12. Every handle is `Disposable`, idempotent to cancel, never GC-coupled; `$inspect.handles()`
    returns to zero in every chaos epilogue.
13. Every failure is a `TaggedError` with typed fields and its `cause` kept; handling is
    exhaustive by compilation — no code strings.
14. Admission shapes topology and fails closed; grants and `allow` rules shape data — two
    doors, never interchangeable.
15. Cheap descriptors (blob refs, peer metadata) replicate eagerly; payloads move on demand
    with observable progress and one tagged terminal.

## 16. The surface, complete

Every export of the new version, by package — if it is not on this list, it is not public:

| Package | Exports |
| --- | --- |
| `@syncmesh/schema` | `syncSchema`, `drizzleTable`; a schema value exposes `tables`, `rows`, `inputs`, `manifest` — derived at construction, nothing generated |
| `@syncmesh/procedures` | `query`, `mutation` — kind first; the terminal decides: `.handler(fn)` runs at the replica, `.output(schema).authority()` declares the authority's half |
| `@syncmesh/result` | the in-repo better-result: `Result`, `Result.try`, `Result.tryPromise`, `TaggedError`, `matchError` — the error catalog (`StoreLocked`, `Unreachable`, `BlobDeleted`, `HistoryUnavailable`, …) is built on it, each class declared in the package that owns the failure; there is no separate errors package |
| `@syncmesh/client` | `createClient` → procedures at the top level plus `$operations`, `$can`, `$recovery`, `$transports`, `$peers`, `$routes`, `$status`, `$auth`, `$grants`, `$drafts`, `$presence`, `$blobs`, `$inspect`, `$flush`, `$close`; the columns `syncOf`, `operationOf`, `increment`; `sqlite()` |
| `@syncmesh/server` | `createServer` → the same surface plus `server.api`, `server.fetch`, `server.openapi`; `AuthorityHandlers<R>`; `watch`; `systemProcedure`; `postgres()` |
| `@syncmesh/react` | `useQuery`, `useOperation`, `useCan` |
| `@syncmesh/tanstack-db` | `syncmeshCollection` |
| `@syncmesh/transports` | `ble`, `lan`, `awdl`, `wifiAware`, `webSocket`, `http`, `webSocketListener`; the `TransportAdapter` SPI |
| shared types | `Query`, `Write`, `OperationStatus`, `CustodyReceipt`, `Coverage`, `RecoveryIssue`, `Milestone`, `BlobRef`, `SessionAsk`, `TransportSource`, `TransportCondition` |

Implementation order is `ultimate-spec.md` Part IV (phased, gated): durability first, recovery
second, this surface third, radio pragmatics after — a beautiful API over a log that loses
writes is furniture.
