# From syncmesh-v2 to the v3 surface: keep, refine, build

The concrete map from what exists (audited 2026-09-08: 630 green tests — 371 core, 259
transport) to what `api-v3-surface.md` specifies. Every subsystem gets a verdict:

- **KEEP** — carries over as-is; the v3 surface is a facade over it, not a replacement.
- **REFINE** — the mechanism is right, the shape or one property is wrong; the delta is named.
- **BUILD** — genuinely new; the interface is shown here and the mechanism is concrete.
- **CUT** — exists today, not carried forward; each cut names its replacement.

File paths refer to today's packages. Target interfaces use the surface doc's names.

---

## 1. The server wake ladder — SETTLED

How a fold's commit reaches connected peers, decided and recorded in surface §11:

1. **In-process post-commit signal** (canonical, single process): the same signal that
   invalidates live queries (`engine.onFoldBatch`, which `createLive` already consumes) wakes
   the session layer; each open session pushes its peer's gap. No SQL, no bus.
2. **Postgres `LISTEN/NOTIFY`** (the one multi-process topology — several WebSocket-terminating
   processes over one Postgres): `pg_notify('syncmesh_advance', scopeId)` inside the fold's own
   transaction. Delivered at commit, deduplicated per transaction, carrying a hint and never
   data. A missed notification is healed by the next cursor exchange.
3. **Head-polling the log** (emergency only, if the NOTIFY commit lock ever binds): worse
   latency, identical correctness.

**NEVER**: Redis (a second stateful bus duplicating the database), logical-replication slots
(subscribing to the shadow of our own log to learn about commits the fold itself made).

The plug point already exists: `packages/relay/src/fanout.ts` defines a 3-method `Fanout` port
with `memoryFanout()` as default and `redis-fanout.ts` as one 74-line injectable. The ladder's
rung 2 is a new implementation of that same port:

```ts
// packages/server/src/postgres-fanout.ts — replaces redis-fanout.ts, same port
interface Fanout {
  readonly connect: (room: RoomId) => FanoutLink;
}
interface FanoutLink {
  readonly publish: (frame: Uint8Array) => void;    // fire-and-forget; the log is the truth
  readonly close: () => void;
}

const postgresFanout: (listen: PgListenConnection) => Fanout;
// publish → SELECT pg_notify('syncmesh_advance', room) piggybacked on the fold transaction;
// notification handler → each process re-reads the shared log and pushes gaps, exactly as if
// the event had arrived on one of its own links. Dropped NOTIFY = latency, never a hole.
```

`redis-fanout.ts` is **CUT**, replaced by `postgresFanout`; `memoryFanout()` stays the default.

---

## 2. Kernel — KEEP, one strategy added

**Keep as-is** (`packages/kernel/src`): `SyncEvent` keyed `(peerId, seqNum)`, the HLC with
drift clamp, `(hlc, peerId)` stamp total order, and `applyChange`/`mergeRecord` — the pure
lattice join that makes fold-not-replay true today. Receivers already never re-run handlers.

**Refine — `counter` joins `Strategy`** (`kernel/src/strategy.ts`, today `lww | max | min`):

```ts
// a counter cell is not a value but a per-author sum of increments
type CounterCell = ReadonlyMap<PeerId, number>;   // author → running contribution

const counter: Strategy<CounterCell> = {
  // join is per-author max of contributions (each author's log is ordered, so the
  // latest contribution per author subsumes earlier ones); the readable value is the sum
  join: (a, b) => unionByAuthorMax(a, b),
  read: (cell) => sumValues(cell),
};
```

Writes are `set({ stock: increment(-2) })` — the event carries `{"stock": {"+": -2}}`, the
fold accumulates into the author's slot. Concurrent +1/+1 folds to 2 on every holder.
`engine/src/__tests__/atomic-cells.test.ts` currently pins whole-cell-wins for all types; that
test is amended to exempt `counter` columns — the red test that starts the work. The stale
`counter`/`set` mentions in `schema/src/convert.ts` and `kernel/src/apply.ts` become true
instead of dead. Wire tags 3–5 in `wire/src/event-codec.ts` are already reserved for this.

---

## 3. Wire — KEEP, checkpoints get signed

**Keep as-is** (`packages/wire/src`): canonical CBOR with unknown-key tolerance, Ed25519
`[core, sig]` envelopes preserving exact arrival bytes (relays never invalidate signatures),
hash-chained feeds with per-run certificates, grant/row/record/presence/snapshot codecs.

**Refine — the checkpoint gains what the tail already has.** Today the tail is verified
(feeds + certificates) but `snapshot-codec.ts` carries no proof, which is why snapshot
installs are honestly flagged `provisional`. Surface §9 promises "verified checkpoint + tail":

```ts
// packages/wire/src/checkpoint.ts — the missing half
interface CheckpointCertificate {
  readonly partition: PartitionKey;
  readonly stateHash: Uint8Array;         // hash over the canonical snapshot encoding
  readonly coverage: CoverageMap;         // author → seq folded into this state
  readonly issuedAt: Temporal.Instant;
  readonly issuer: PeerId;                // the authority
  readonly sig: Uint8Array;               // Ed25519 over all of the above
}
```

A newcomer verifies the certificate against the trust config's issuer before adopting;
`provisional: true` disappears from the snapshot path. Device-to-device snapshots below the
compaction floor relay the authority's certificate — a peer cannot mint one.

---

## 4. Storage — KEEP, plus the durability tables

**Keep as-is** (`packages/storage/src`): the 4-call SQLite binding with bun/node/expo/
cloudflare-DO adapters, the Postgres dialect, event store keeping signed core bytes,
projection into app tables in the same transaction, content-addressed blobs, the persisted
grant store, RLS compiled from the policy AST (property-tested against `evaluate()`), and the
`driver-tests/` conformance suite — any new table below enters that suite, not a bespoke test.

**Build — Phase 1's two tables.** The audit's biggest structural gap: no durable record of a
write's journey. Two tables, same shape both dialects:

```sql
CREATE TABLE operations (          -- one row per Write, from birth to terminal state
  op_id      text PRIMARY KEY,     -- client-generated; the same op_id events carry
  created_at timestamptz NOT NULL, -- author clock
  procedure  text NOT NULL,        -- label only; never re-executed (§10)
  status     text NOT NULL,        -- 'committed'|'replicated'|'corrected'|'blocked'
  target     jsonb NOT NULL,       -- replication target for waitFor/targetMet
  detail     jsonb                 -- blockers, correction linkage (derived, §6)
);

CREATE TABLE receipts (            -- custody receipts: who acknowledged holding what
  op_id     text NOT NULL,
  holder    text NOT NULL,         -- peer that acked the event durably
  seq       bigint NOT NULL,
  acked_at  timestamptz NOT NULL,
  PRIMARY KEY (op_id, holder)
);
```

The concrete mechanism is **promotion, not invention**: `client/src/sync-state.ts` already
derives `local | delivered | remote` from ack cursors, and `delivered.ts` already resolves
promises against them — those computations stay, but they now *write receipts* instead of
living only in memory, which is what makes `Write.status` survive a restart (Phase 1's gate:
kill -9 at every commit boundary, every acknowledged write reopens intact).

**Build — lock-on-open** (Phase 0): a lockfile beside each replica; a second open of the same
store fails with `StoreLocked{ path }` instead of racing.

---

## 5. Policy — KEEP untouched

`packages/policy/src` needs nothing: the closed data AST (syncs as a `_policy` row), the pure
total evaluator, reuse as the RLS source and as predicates. The one *consumer-side* change:
per surface §4 (rewritten), the interest system stops using the AST's `where` for
row narrowing — see §6 below. The AST itself is unchanged; it still serves `allow`, RLS, and
`can`.

---

## 6. Engine — KEEP the core, three refinements

**Keep as-is** (`packages/engine/src`): coverage chains (`adopt` raises-never-lowers, refuses
gaps), the admission ladder (grant → device → revocation → grace → partition → schema →
policy) with quarantine that parks instead of skips, compaction floors (`ackFloor`,
`clampToPersisted`), digest repair, the fold→persist→notify seam.

**Refine 1 — interest becomes partition-granular** (surface §4, rewritten). Today:

```ts
interface Interest {              // today: engine/src/interest.ts
  readonly partitions?: readonly PartitionKey[];
  readonly tables?: readonly TableName[];      // CUT
  readonly where?: PolicyNode;                 // CUT
}
```

Target: `interface Interest { readonly partitions: readonly PartitionKey[] }` — a request for
which granted partitions to transfer now, never a permission and never sub-partition. The
careful machinery `tables`/`where` needed (predicate-column matching, scoped coverage keyed by
serialized interest, `narrows()` answering false when unsure) is deleted with it — that
complexity existed to keep filtered cursors honest, and partition granularity makes the whole
problem vanish. The relay's scoped catch-up (`relay/src/catchup.ts` D23 scoped coverage)
simplifies the same way.

**Refine 2 — authority verbs stop being free functions.** `authority.ts` exports
`setPolicy(engine, …)`, `correct(engine, …)`, `revokeDevice(engine, …)` — correct mechanisms,
no owner. They become methods on the object `createServer` returns (server §10) and the
`correct` path is what a watchdog's correction calls. No behavior change; the one-signed-event
shape (fix + `_corrections` row with reason in one event) is exactly what surface §10 specifies
and carries over byte-for-byte.

**Refine 3 — sealed partitions get their key layer.** Today the only encryption is BLE link
level. `sealed: true` (surface §3) needs per-partition content keys distributed inside grants,
with the custody path (server included) holding ciphertext. New code, but it slots into the
existing grant wire format (unknown-key-tolerant CBOR was built for exactly this kind of
addition) and the event store already stores opaque core bytes.

---

## 7. Procedures — REBUILD the shell, keep the spine

Today two parallel systems exist (`orpc/src/api.ts` hand-rolled builders; `withMesh` real
oRPC) and every error flattens to `CallError = Error`. Both are replaced by the one grammar
of surface §3 — but the *spine* underneath (Standard Schema validation, `handle.onCommit`
capture inside one `db.transaction`, the `Api<R>` mapped-type walk) carries over.

```ts
// the two roots, two terminals (surface §3)
const list = query.input(ByShop).handler(({ db, input }) => /* un-run Drizzle */ …);
const setPrice = mutation.input(SetPrice).handler(({ tx, input }) => …);
const reserveName = mutation
  .input(ReserveName)
  .output(z.object({ roomId: z.string() }))
  .errors({ NAME_TAKEN: { message: "That name is already reserved" } })
  .authority();                       // typestate: no .handler exists after this

// the server's typed mirror of the .authority() leaves
const handlers = { rooms: { reserveName: async ({ input, db, ids, errors }) => … } }
  satisfies AuthorityHandlers<typeof router>;
```

**The error seam is the point of the rebuild.** The mechanism that preserves tags across the
wire: an authority handler's declared `.errors()` and any thrown `TaggedError` serialize as
`{ _tag, ...fields }`; the client boundary revives them into the same classes and types the
call as `Promise<Result<Out, DeclaredErrors | Unreachable>>`. `taggedCause()` (today's
archaeology helper digging `_tag` out of stringified causes) and the `"PolicyDenied"` string
match in `withMesh` become deletable — the tag never leaves the type system.

**CUT**: the `authority.input().returns<T>()` bodiless builder (replaced by `.authority()`),
`withMesh`/the second oRPC path (one system remains), `createApp` (replaced by
`createClient`/`createServer`).

---

## 8. Client — REFINE into one constructor, BUILD the Write handle

**Keep underneath**: `boot.ts` store resolution, `can.ts` (policy row else manifest),
`grants.ts` (issue/expiring/renew, persisted+reverified), `flush`/`stop` ordering, telemetry
union, `history.ts`.

**Refine — one constructor, grouped options.** `createMesh` (25 flat fields, four mutually
exclusive storage paths arbitrated by `panic`) and `createApp` collapse into surface §1's
`createClient`, whose option groups are discriminated unions so invalid combinations fail in
the type system, not at boot:

```ts
const client = await createClient({
  schema, procedures: router,
  storage: sqlite({ path }),                      // one storage value, not four fields
  auth: sessionProvider,                          // §7 — new; today identity is caller-built
  trust: { issuer, authority },                   // five sibling fields become one group
  transports: [ble(), webSocket({ url })],
  admission: gate,                                // §7 — see transports below
});
```

**Build — `Write<T>` over the promoted receipts** (surface §6). The non-thenable statement:

```ts
interface Write<T> {
  readonly id: OperationId;
  readonly committed: Promise<Result<T, WriteError>>;   // local durability — same tick reads
  readonly waitFor: (m: Milestone) => Promise<Result<void, WaitError>>;
  readonly status: () => OperationStatus;               // receipts, targetMet, blockers,
  readonly subscribe: (fn: (s: OperationStatus) => void) => Disposable;  // correction linkage
}
```

Mechanism: `mutation.…handler()` runs in one transaction that also inserts the `operations`
row (§4 above); `committed` resolves on that commit; `waitFor("replicated")` and `status()`
read the `receipts` table fed by the ack cursors `delivered.ts` already tracks. `syncOf`
becomes a selectable column (`syncOf(tables.products)` in a handler's own `select`) computed
from the same stamp+ack data `sync-state.ts` computes today — the calculation keeps, the
call-shape changes. **CUT**: `mesh.syncOf(table, key)` the method, `useSyncOf` the hook.

**Keep verbatim**: the live-query stack (`drizzle/src/live.ts` — exact `tablesOf`
invalidation, one-in-flight coalescing, `replaceEqualDeep` row identity, refcounted sharing)
and `react/src` hooks `useLiveQuery`/`useCan`/`usePresence` with structural-slice inputs.
These are the finished parts; v3's `useQuery` is `useLiveQuery` with the surface's naming.

---

## 9. Transports — KEEP the stack, BUILD the session and two adapters

**Keep as-is**: the `Transport`/`FrameLink` SPI + shared conformance suite (3-peer chain),
the entire BLE stack over virtual-air, the WS relay client (resume-by-cursor at reconnect,
version refusal, jittered backoff), cursor frames with the `ahead` map, the tag-ordered
outbox (grant < cursors < event < presence < digest < snapshot), holdback with
quarantine-aware `through()`, divergence's three-precondition fingerprint check, the route
scorer, N-hop store-and-forward (A→B→C→D with end-to-end signatures — already proven).

**Build — `PeerSession`, the multiplexer** (surface §9; Ditto's "rainbow connection"). Today
two links to one peer are two unrelated `Bridge`s that converge only by engine dedup:

```ts
// one session per peer, owning its links as a set
interface PeerSession {
  readonly peer: PeerId;
  readonly links: ReadonlySet<ScoredLink>;        // BLE + LAN + WS to the same peer
  readonly attach: (link: FrameLink, via: TransportId) => void;
  readonly detach: (link: FrameLink) => void;
  // one outbox and one holdback for the SET: control frames ride the low-latency link,
  // bulk rides bandwidth, and a transfer continues on link-drop from the shared cursor —
  // resume is free because progress is cursor state, not link state
}
```

Mechanism: `Bridge` stops being per-link and becomes per-peer; a link is demoted to a dumb
frame pipe. The existing outbox/holdback/coverage code moves inside unchanged — they were
always keyed by peer/author, never by link; today's shape just instantiated them per link.

**Build — `lan()`, `awdl()` and `wifiAware()` adapters** (zero code exists): `lan({ id })` =
mDNS discovery + TCP/QUIC frames; `awdl` = Apple's proprietary peer-to-peer Wi-Fi (Apple ↔
Apple only); `wifiAware` = the NAN standard (Android 8+, iOS 26+) — two adapters because the
two protocols do not interoperate. Pure adapter
work against the kept SPI — the conformance suite is the acceptance test, and virtual-air's
pattern (in-memory medium with range/loss) is the template for their test harnesses.

**Refine — admission becomes a gate, fail-closed** (surface §7). Today
`transport/src/admission.ts` + `client/src/admission.ts` are a *budget enforcer* that fails
open (a transport lacking `reaches`/`maxLinks`/`drop` is skipped). The budget/hysteresis/
anti-clique-rotation math keeps — it becomes the default policy *inside* the gate:

```ts
type AdmissionGate = (candidate: {
  readonly peer: PeerId;
  readonly transport: TransportId;
  readonly claims: PeerClaims;                    // self-asserted channel
  readonly vouched: GrantFacts;                   // grant-vouched channel (§7)
}) => AdmissionDecision;                          // deny is retryable-typed, default DENY

// no gate configured ⇒ grant-holders only; a transport that cannot enforce is not skipped —
// it is refused links. Fail-closed is the difference between a budget and a door.
```

---

## 10. Relay & server — KEEP the machinery, reframe the owner

`packages/relay` is a real server (paged catch-up, retention floors advertised in `hello`,
grant cache surviving idle eviction, blob channels, rate limits, epoch lineage) — all KEEP.
What changes is who owns it: surface §11 says the relay is not a tier, so `startRelay`
disappears as a public entry and the same machinery becomes `createServer` given the
manifest half and no `handlers` — the pure-custody configuration. One codebase, one server,
two configurations. The `Fanout` port stays (§1 above); catch-up simplifies with interest
(§6); retention keeps its honest typed `retention` refusal.

`createServer` itself (surface §10) is **BUILD**, but thin: `createHandler`'s fetch surface,
`withMesh`'s context binding, `authority.ts`'s verbs, relay's rooms, and the CDC package
already exist as parts — `createServer` is the object that owns them plus the two genuinely
new pieces: **watchdogs** (`watch(server.api.…, fn)` — a live query subscription on the
server's own engine, feeding `correct()`; zero engine changes, the live-query stack §8 keeps
is the detection mechanism) and the `AuthorityHandlers` mirror (§7).

`packages/cdc` — **KEEP** unchanged: inbound external-DB→mesh capture with watermarks and
ack-after-durable-write is the integrations story §10 references.

---

## 11. The cut list, complete

| Cut | Replaced by |
| --- | --- |
| `createMesh` + `createApp` (two constructors) | `createClient` (§8) |
| hand-rolled `api.ts` builders + `withMesh` (two procedure systems) | `query`/`mutation` with `.handler()`/`.authority()` (§7) |
| `authority.input().returns<T>()` bodiless builder | `.authority()` terminal |
| `CallError = Error`, `taggedCause()`, `"PolicyDenied"` string-match | tagged errors over the wire (§7) |
| `Interest.tables` / `Interest.where` + `narrows()` machinery | partition-granular `Interest` (§6) |
| `redis-fanout.ts` | `postgresFanout` on the same `Fanout` port (§1) |
| `startRelay` as public entry | `createServer` with no `handlers` (§10) |
| `mesh.syncOf()` method + `useSyncOf` hook | `syncOf` selectable column (§8) |
| per-link `Bridge` instantiation | `PeerSession` owning links as a set (§9) |
| fail-open budget as the only admission | fail-closed `AdmissionGate`, budget as inner policy (§9) |
| `provisional: true` snapshot installs | `CheckpointCertificate` (§3) |

## 12. Phase map, restated against this document

| Phase | Carries over | This doc builds |
| --- | --- | --- |
| 0 | result/TaggedErrors, conformance suites | lock-on-open (§4), error catalog in owning packages |
| 1 | ack cursors, sync-state math, outbox ordering | `operations`/`receipts` tables, `Write<T>` (§4, §8) |
| 2 | corrections, quarantine, digest repair | watchdogs, `$recovery` surface (§10) |
| 3 | live-query stack, hooks, schema, spine of api.ts | `createClient`/`createServer`, builders, tagged wire errors (§7–§8) |
| 4 | SPI, BLE, WS client, scorer, virtual-air pattern | `PeerSession`, `lan()`, `awdl()`, `wifiAware()`, `$status` (§9) |
| 5 | presence topics, N-hop forwarding | reachability graph, route ads, fail-closed gate (§9) |
| 6 | partitions, compaction, blob store | `counter` (§2), detach/budget, sealed keys (§6), blob streams |
