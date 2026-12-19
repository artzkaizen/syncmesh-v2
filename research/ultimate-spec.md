# The ultimate spec: syncmesh, next few months

Status: rationale + roadmap. **Parts I and II are now folded into `api-v3-surface.md` itself**
— the surface is self-contained and is the normative document; this file remains the record of
*why* (the SDK-study reasoning, the Ditto citations, the rejected alternatives) and Part IV,
the build order. Reading order: `api-v3-surface.md` holds the API shapes (final),
`api-v3-walkthrough.md` the worked app, `ditto-comparison.md` the platform gap analysis. This
document is the layer above: **Part I** amends the surface with what the Ditto JS SDK 5.1.0
study proved out (full mirror at `ditto-js-sdk-5.1.0/`), **Part II** designs the seven gaps so
nothing remains "listed, not specced", **Part III** adds the new invariants, **Part IV** is the
build order. Everything here is IN or NEVER; "later" does not appear.

The one-sentence summary of the SDK study: Ditto's *architecture seams* keep validating our
choices (their docs admit DQL typing is unchecked; their write metadata is bolted onto read
objects; their config mutability breeds freeze/copy APIs) — while their *decade of radio and
ops pragmatics* (transport diagnosis codes, admission gating, subscription identity,
backpressure, leak counters) is exactly what we adopt below.

---

## Part I — Amendments to the surface (adopted from the SDK study)

### A1. Errors are better-result `TaggedError`s — no code map, no error class of our own

`Result`, `Result.try`, `Result.tryPromise`, **and the errors themselves** come from
better-result — which `@syncmesh/result` already is (the in-repo adaptation of it). There is no
`ERROR_CODES` table and no `MeshError` base class — a stringly code map is Ditto's design
(every error flattened to code + message), and better-result's `TaggedError` is strictly
stronger: each error is a real `Error` subclass with a literal `_tag` and **typed fields**,
narrowed exhaustively by the compiler.

```ts
// every failure the system can name, one class each, typed payloads — declared in the
// package that owns the failure; there is no separate errors package
import { TaggedError } from "better-result";

export class StoreLocked extends TaggedError("StoreLocked")<{
  readonly path: string;
}> {}
export class Unreachable extends TaggedError("Unreachable")<{
  readonly service: string;
  readonly triedRoutes: number;
}> {}
export class BlobDeleted extends TaggedError("BlobDeleted")<{
  readonly bytesReceived: number;
}> {}
export class HistoryUnavailable extends TaggedError("HistoryUnavailable")<{
  readonly operationId: OperationId;
  readonly sourcesTried: readonly SourceId[];
}> {}
// … one class per failure; the catalog grows with implementation

// domains are unions, not string prefixes:
export type StoreError = StoreLocked | StoreBackend;
export type SyncError = Unreachable;
// CallError / WriteError / WaitError in the surface doc are such unions
```

Consequences, each replacing something Ditto (or an earlier draft) did worse:

- **Typed payloads instead of message archaeology**: `BlobDeleted` *carries* `bytesReceived`;
  Ditto's equivalent event has zero fields. `HistoryUnavailable` carries the sources tried.
- **Exhaustive handling is `matchError`**, not `switch (error.code)` with a forgotten case:
  better-result's `matchError`/`matchErrorPartial` and `TaggedError.is()` are the only
  matching machinery, and adding an error variant breaks every non-exhaustive match at
  compile time. Coarse domain handling is a union type guard, not `code.startsWith("store/")`.
- **`cause` is kept** at every boundary: `Result.try`/`Result.tryPromise` wrap drivers,
  `JSON.parse`, and third-party promises into the named tagged error with the original as
  `cause` — never a hand-rolled try/catch returning ok/err, never a swallowed underlying
  error (Ditto's `DittoError` has no `cause`).
- **Exactly one `Internal`** (Ditto ships `internal` *and* `unknown` with identical
  messages), and it exists only for the genuinely impossible — everything nameable gets its
  own class.

### A2. Live-query invariants (the `~mesh.live` contract)

Four promises, written into the descriptor's contract and tested in chaos:

1. **First delivery is always asynchronous** — never during subscribe (no zalgo).
2. **The first delivery is the complete current result set.**
3. **Delivery is coalesced, latest-wins, always** — a slow consumer never queues snapshots;
   backpressure is the *only* mode, not a `signalNext` opt-in. (React's scheduler and
   `for await` loops are natural ready-signals; the raw `Live<T>` iterator form gets the same
   semantics for free.)
4. **Unchanged rows keep object identity across deliveries**, and each delivery exposes a
   **keyed diff** — `{ added, removed, changed }` by primary key — computed inside the
   subscription layer where consecutive snapshots already live. This is what makes React memo
   work and what the TanStack adapter feeds from; Ditto's positional, stateful, bolt-on
   `Differ` is the counterexample.

### A3. Handles are `Disposable`, never GC-tied

Every handle — an `OperationRef`, a watch registration, any observer — implements
`Symbol.dispose`, has an idempotent `cancel()`, and **its lifetime is never coupled to garbage
collection**. Ditto's generic `Observer` stops observing when collected — a silent
subscription death they document instead of fixing. We fix it: dropping a reference leaks a
subscription loudly (A9's leak counters see it) rather than killing it quietly.

### A4. `$status` becomes per-source diagnosis, snapshot + stream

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
client.$status.subscribe(listener): () => void;
```

Ditto's condition vocabulary is diagnosis-grade — "Bluetooth is off, turn it on" versus a red
dot — and splits central/peripheral BLE permissions because platforms do. We adopt the
vocabulary but ship the **accumulated snapshot** (theirs is a change-stream that makes every
consumer re-derive state). Process-lifetime rule, stated once: active subscriptions and
transports keep a Node process alive; `$close()` is how a process ends deliberately.

### A5. `$blobs`: branded refs, one tagged terminal, progress, streams

```ts
/** What lives in a row: replicates with the doc, sufficient to render UI and start a fetch. */
type BlobRef = Brand<{ hash: BlobHash; byteLength: number; hints: Readonly<Record<string, string>> }>;

const fetch = client.$blobs.get(ref, { onProgress?: (got: number, total: number) => void });
// PromiseLike — await it; the GC race is a named tagged error carrying evidence (A1):
const done: Result<Blob, BlobDeleted | BlobTransferFailed> = await fetch;
fetch.release();                                  // one verb: cancels in-flight, releases held
client.$blobs.stream(ref): ReadableStream<Uint8Array>; // no whole-buffer forcing on RN video
```

Adopted from Ditto: the dual surface (awaitable + progress events), lazy-by-default bytes with
eagerly-replicating metadata, and the honest `Deleted` terminal. Fixed from Ditto: their three
error channels (throw vs rejection vs sentinel `null`) collapse into one tagged Result; their
forgeable structural token becomes a branded ref (killing the `attachment-token-invalid` class
at compile time); their missing release/eviction becomes our retain/release refcount; in-flight
fetches are listed by `$inspect`.

### A6. `$auth`: reasons, deadlines, ordered sign-out

```ts
type SessionAsk = {
  readonly reason: "initial" | "refresh" | "expired";  // one callback covers all three — Ditto's
  readonly deadline: Temporal.Instant | null;          //   real insight, kept; bare seconds, not
};                                                     //   (Temporal, per house rule)
// the provider given to createClient IS the handler — no setExpirationHandler to forget,
// so Ditto's `expiration-handler-missing` crash-at-sync-start is unrepresentable here
client.$auth.status(): { readonly principal: Principal | null; readonly expiresAt: Temporal.Instant | null };
await client.$auth.signOut({ then?: async (client) => void });
// `then` runs after sync stops and before credentials drop — Ditto's cleanupFn ordering, kept
```

Denials are structured data (the grant set or a typed reason), never a JSON string to parse and
pray over.

### A7. The admission gate (new construction option, client and server)

```ts
admission?: (ask: {
  readonly peer: PeerId;
  readonly transport: TransportSource;                 // per (peer, transport): allow LAN, deny BLE
  readonly metadata: Readonly<Record<string, unknown>>;   // self-asserted (A8) — never a security input
  readonly vouched: Readonly<Record<string, unknown>>;    // carried by the grant — the trusted channel
}) => Promise<"allow" | "deny">;
```

Semantics, all three adopted from Ditto: fires once per (peer, transport-type); a slow or
throwing handler **denies** (fail-closed, bounded by a `Temporal.Duration` timeout); a deny is
retry-after-backoff, so policy changes heal the mesh without a rendezvous. Stated plainly in
the doc comment: admission shapes **topology**, never data access — grants and `allow` rules
remain the only data authority. Absent, the mesh self-optimizes (the default).

### A8. Peer metadata: two channels, two trust levels

`client.$presence.self.set(metadata)` — self-asserted, ≤ 4 KB JSON, eventually consistent
(may lag a peer's first appearance). Vouched claims ride the grant (signed by the issuer) and
are what admission and UI may *trust*. Every peer in the graph exposes both, labeled. The
telemetry split is kept too: whether diagnostics are *collected* locally and whether they
*sync* are separate switches.

### A9. `$inspect` grows teeth

```ts
client.$inspect.handles(): Readonly<Record<"observers" | "subscriptions" | "operations" | "fetches" | "links", number>>;
// chaos harness asserts all zeros after every scenario — Ditto's getBridgeLoad, generalized
client.$inspect.exportLogs(path): Promise<Result<number, LogExportFailed>>;
// per-INSTANCE bounded flight recorder: always-on at debug, JSONL-gz, size- and age-capped —
// Ditto's 15 MB/15 d ring buffer, minus their last-instance-wins global Logger disease
client.$inspect.storagePath: string;  // the resolved path, whatever sugar configured it
```

### A10. Boot takes the lock

Opening a client takes an exclusive lock on its data directory; a second open fails **now**
with `store/locked` — never silent corruption, never last-writer-wins. `$close()` releases it.

### A11. Rendering never widens replication

`useQuery`/`useLiveQuery` observe the **local** store only, and pull nothing. What lives on a
device is decided at one place: **grants over partitions** (G5) — a device holds, wholly, the
partitions its grants name, and every holder of a partition folds the same events to the same
state. Ditto keeps subscribe-for-sync separate from observe-for-UI for the same underlying
reason — a screen must never silently change the replication set — but where Ditto's
replication unit is a query, ours is the partition, so there is no per-query interest surface
at all.

---

## Part II — The seven gaps, designed

### G1. `lan()`, `awdl()` and `wifiAware()` transports

```ts
lan({ id: string, mdns?: boolean, multicast?: boolean })  // discovery toggles are separate from
awdl({ id: string })                                      //   the transport toggle — Ditto's split
wifiAware({ id: string })
```

AWDL (Apple's proprietary peer-to-peer Wi-Fi) and Wi-Fi Aware (the NAN standard; Android 8+,
iOS 26+) are **two adapters because they are two protocols that do not interoperate** — one
umbrella `p2pWifi` would let an iPhone and an Android both "run it" and never link.
Unsupported platforms fail construction with a typed error naming the platform. Both report conditions
into `$status` per source (`lan` and `mdns` are distinct sources). BLE stays the
low-power/high-reach fallback it is — Ditto's own docs concede BLE handles "a few concurrent
connections… several seconds" to initiate; LAN and P2P Wi-Fi are where offline rooms feel
instant.

### G2. The peer session (Ditto's multiplexer, named honestly)

One **session per peer** owns every open link to that peer as a set:

- One logical cursor exchange per session, not per link — a frame is *planned* onto exactly
  one link (bulk prefers bandwidth, control/recovery prefers latency); `(author, seq)` dedup
  remains the backstop, never the plan.
- A transfer interrupted by a link drop **resumes by cursor** on a surviving link — never
  restarts. (This falls out of the exchange being cursor-driven; the session spec makes it a
  tested guarantee.)
- Fragmentation/reassembly stays a per-transport concern (BLE already does it); the session is
  above frames, below the exchange.

### G3. Mesh shaping

```ts
transports: [...],
mesh?: {                      // all defaults tuned; a fleet config, not an app decision
  group?: number,             // Ditto's syncGroup: topology segmentation for fleets.
                              // AN OPTIMIZATION, NOT A SECURITY CONTROL — dial-out bypasses it,
                              // grants and allow rules are the only data isolation. (Their
                              // disclaimer, baked into our doc comment.)
  maxLinks?: Partial<Record<TransportSource, number>>,  // battery budget per medium
  churn?: Temporal.Duration,  // periodic random re-peering — anti-islanding
}
```

Behavior: aggressive discovery burst on start, then an efficiency phase that declines
redundant links; density target + random churn prevent islands (two techniques, straight from
Ditto's field experience). Existing link-admission budgets (E28) become one input to this
policy rather than the whole policy.

### G4. N-hop routing

Signed route advertisements: `{ service|scope, nextHop, hopCount, expiresAt }` — hop-limited,
staleness-expired, forwarding-budgeted, re-advertised on change. `$routes.to({ service, scope })`
answers with the chosen path and hop count; a mid-request hop failure re-routes if any path
remains, else fails typed. Deliberately **not** a general DHT: a room, a building, a convoy —
bounded advertisement radius, no global lookup. The presence graph (A8/G3's shaped mesh) is
the routing substrate, exactly as Ditto uses theirs.

### G5. Query-scoped replication — resolved as **NEVER**; the partition is the knife

The gap dissolves under the system's own invariant. The whole design is: a partition's event
log streams to peers; every holder folds the same events to the exact same state; catch-up is
checkpoint + tail. A device holding a query-*filtered projection* of a log no longer replays
the same events to the same state — which is why this "gap" priced out into scoped
checkpoints, causal closure, and subset-exit semantics. That is not a feature waiting to be
built; it is the invariant being dismantled.

The tell: **Ditto needs query subscriptions because Ditto has no partitions** — one database
per app, so the query is their only way to cut data down. Syncmesh's cut is the schema:
`partition: "shop"` already exists, and "a 1 GB catalog on a clerk's phone" means the
partition is drawn too coarse — a partition per shop, per ward, per region, granted precisely.
The presence rule is then one sentence: **a device holds, wholly, the partitions its grants
name.** The grant is the declaration of what lives where — no `retain()`, no `$offline`
registry, no subscription surface, no second concept. Genuinely-global reference data lives in
global partitions; if one of those is too big for edge devices, it is authority-`query` territory
or, again, drawn finer.

### G6. `merge: "counter"`

Per-column PN-counter: writes are increments (`db.update(...).set({ stock: increment(-2) })`),
the fold sums per-author contributions, concurrent +1/+1 is 2. Reads are plain numbers.
`lww` remains the default; the schema names the exceptions, as with everything else.

### G7. Storage pressure — partitions detach wholly; there is no row eviction

A device sheds storage the way the architecture already sheds everything: **whole partitions,
whole files**. Detaching a partition closes its replica and deletes its file — the same
gesture §12 of the surface names for leaving a scope — and re-attaching later is a grant plus
checkpoint + tail, converging like any newcomer. Local forgetting, never deletion: every other
holder keeps the data.

Two guards, absolute: a partition holding **unacknowledged local intent refuses to detach**
(the refusal reports what is unsent), and compaction floors remain protocol. The automatic
variant is a budget that suggests or performs detachment of least-recently-used *idle*
partitions, never guarded ones:

```ts
storage: sqlite({ budget?: { maxBytes: number, detach: "suggest" | "lru-idle" } })
```

Row-level eviction does not exist — it would create partial partitions, which is G5's rejected
projection wearing a storage hat. "The phone filled up" is answered with the same knife as
everything else: finer partitions, granted precisely.

---

## Part III — New invariants (additions to surface §13)

10. Presence is per-partition and whole: grants decide what lives on a device, every holder
    of a partition folds identical state, and rendering pulls nothing. Partial partitions do
    not exist — not for replication (G5), not for storage (G7).
11. Every handle is `Disposable`, idempotent to cancel, and never GC-coupled; `$inspect.handles()`
    must return to zero in every chaos scenario's epilogue.
12. Every error is a better-result `TaggedError` with typed fields and its `cause` kept;
    handling is `matchError`/union guards, exhaustive by compilation — no code strings.
13. Admission (topology) and authorization (data) are different doors: the admission handler
    fails closed and can never grant data access; grants and `allow` rules can never be
    bypassed by an allowed connection.
14. Live queries: first delivery async, first delivery complete, coalesced-latest-wins always,
    unchanged rows keep identity, diffs are keyed.
15. Facts that render before bytes arrive (blob hints, peer metadata) replicate eagerly and
    cheaply; payloads move on demand with observable progress and a tagged terminal.

## Part IV — Build order (the next few months)

Gates carry over from `proposed-node-api-and-recovery.md` §16 — each phase has a demonstration,
not a date promise. Sequencing (roughly month-scale each, overlapping where independent):

| Phase | Work | Gate |
| --- | --- | --- |
| 0 | The TaggedError catalog on `@syncmesh/result` (our better-result; each class declared in the package that owns the failure — no separate errors package); Disposable handles + `$inspect.handles()`; store lock-on-open; failure reproductions preserved | every failure path returns a named TaggedError with `cause`; chaos epilogue asserts zero handles; double-open fails typed; every existing incident has a red test |
| 1 | Durability: operation records, outbox/inbox, custody receipts, `Write` handle, read-your-own-writes | kill -9 at every commit boundary; every acknowledged write reopens intact |
| 2 | Recovery + corrections: fixed-point retry, `$recovery`, authority corrections with reasons, watchdogs | update-before-insert, grant-after-event, route-change scenarios converge or report a stable cause |
| 3 | The typed surface: the `query`/`mutation` builders with `.handler()`/`.authority()` terminals, `createClient`/`createServer`, `AuthorityHandlers`, hooks, TanStack adapter, `syncOf`/`operationOf` columns | the walkthrough app compiles and runs against the real engine |
| 4 | Transports: `lan` + `awdl` + `wifiAware` adapters, peer session (G2), mesh shaping (G3), `$status` diagnosis (A4) | thirty simulated peers in one room: no islands, budgets hold, transfers survive link swaps |
| 5 | Presence graph + admission gate + N-hop routing (A7, A8, G4) | A→B→C→server round trip survives B leaving mid-request |
| 6 | Partition lifecycle: detach/re-attach + storage budget (G7), `merge: "counter"` (G6), blob progress + streams (A5) | a device detaches an idle partition under pressure and re-attaches from checkpoint + tail, converging; detach refuses while unsent intent exists; concurrent +1/+1 folds to 2 |

Phases 0–3 are the engine and the API you type against — the walkthrough compiling is the
midpoint milestone. Phases 4–6 are the radio pragmatics and scale features the Ditto study
priced out. Nothing in 4–6 changes a signature from 0–3; that is what Parts I–II were for.
