# Rivet Actors: should syncmesh build on them?

> Written 2026-10-30. The question: should syncmesh build deeply on Rivet Actors
> (rivet.dev, RivetKit), or add a thin host, or skip them?
> **Source read:** `github.com/rivet-dev/rivet` at commit `4a58441c50d1ce20d8803cfb1ab7c3285a5141d6`
> (2026-10-29), shallow clone in `/tmp/rivet-20261030/rivet`. Paths below written
> `rivet:<path>` are in that clone. RivetKit now lives in this monorepo
> (`rivetkit-typescript/`, `rivetkit-rust/`). The old `rivet-dev/rivetkit` repo has been
> reused for an unrelated project ("Tiny, fast, Linux-compatible sandboxes"), so don't follow
> old links to it.
> **License:** Apache-2.0 (`rivet:LICENSE`, `rivetkit-typescript/packages/rivetkit/package.json`).
> **Version at that commit:** `rivetkit` 2.3.31. `v3.0.0-preview.2…4` shipped between
> 10-26 and 10-29.
> **syncmesh:** HEAD `638eed6` plus a dirty tree. The cloudflare-do line numbers below come
> from the working tree on 2026-10-30, which another agent is editing (the wake-replay fix),
> so they will drift.

## TL;DR

**Build a thin adapter (E25's open "Rivet actor" task). Don't integrate deeply yet.** Rivet
is option D09-C (one actor per room), the same slot the Durable Object adapter fills, and
D09 already says it should be "a host, not a rewrite". The thing that blocked it, an async
driver port (D05), is gone: `SqlDriver` is async (`packages/storage/src/driver.ts:36-40`).
`createRelayHost().acquire` (`packages/relay/src/host.ts:98`) and
`RelayConnection.resume` (`packages/relay/src/connection.ts:65`) already carry the
hibernation work. Rivet does add real things over the DO: it is self-hostable, it runs
Node/Bun natively, it has real async SQLite transactions, durable schedules, and
gateway-side inbound replay across sleep. It does not take away the three hard problems we
already have on the DO, and one of them (reading the whole log on every wake) costs more
on Rivet, because its SQLite pages are fetched over the network.

## What Rivet actually is (from source, not the site)

The marketing describes "lightweight libraries for edge platforms". The current tree is a
**platform**:

- **Three parts** (`rivet:docs/general/content/architecture.mdx`):
  - *Actor nodes*: your process, `registry.start()`, with an outbound connection to the
    control plane.
  - *The control plane* (the Rust `engine/`): it places actors, wakes them, and proxies
    HTTP/WS through a gateway.
  - *Storage*: replicated disks and object storage.
- **Even local development needs the control plane.** "RivetKit starts a local control plane
  during development". The old in-process memory and file-system drivers are gone as
  user-facing options. One leftover log line remains: `rivet:rivetkit-typescript/packages/rivetkit/src/utils/node.ts:86`.
- **Self-host stack:** the engine binary plus UniversalDB on **Postgres or a file-system
  (RocksDB) backend**. FileSystem is the default (`rivet:engine/packages/config/src/config/db/mod.rs:12-20`).
- **The actor core is Rust** (`rivetkit-rust/packages/rivetkit-core`, ~23.5k lines in
  `actor/` + `registry/`). TypeScript reaches it through NAPI on Node/Bun or wasm elsewhere
  (`rivet:docs/actors/content/docs/wasm-vs-native-sdk.mdx`).
- **"Rivet on Cloudflare" is no longer DO-backed.** It is a Worker acting as a wasm node
  that talks to a Rivet control plane over `RIVET_ENDPOINT`
  (`rivet:rivetkit-typescript/packages/cloudflare-workers/README.md`). On wasm, SQLite runs
  on the control plane, with a hard **256 MiB database cap**
  (`rivet:docs/actors/content/docs/limits.mdx:87`).

### The actor model, point by point

| Concern | What the source says | Where |
|---|---|---|
| Definition | `actor({ state, createState, createVars, db, actions, onWebSocket, onRequest, onBeforeConnect, createConnState, onConnect, onDisconnect, onWake, onSleep, onDestroy, run, options })`; `setup({ use })` | `rivet:docs/actors/content/docs/lifecycle.mdx` |
| `c.state` durability | In memory. Saves on a **1 s throttle, not tied to action boundaries**. Flushed on sleep. A crash loses up to `stateSaveInterval` of acknowledged mutations unless `c.saveState({ immediate: true })` is called | `rivet:docs/actors/content/docs/state.mdx:149` |
| `c.db` durability | Per-actor SQLite over a custom VFS. "Every committed write is replicated before it is acknowledged". No local files ever. Pages are read lazily from the hot tier | `state.mdx:240`; `rivet:engine/packages/depot/CLAUDE.md:11-13` |
| `c.db` API | `execute(sql, ...args)` returns row **objects**. `transaction(async tx => …)` is a real async transaction: other SQL queues FIFO behind it, with a 60 s timeout. The experimental `includeState` commits actor and conn state atomically with the SQL | `rivet:rivetkit-typescript/packages/rivetkit/src/common/database/config.ts:31-46,203-224` |
| SQLite limits | 128 MiB of changed pages per transaction. 128-op queue behind an open transaction. 256 MiB database cap only on remote SQL | `limits.mdx:84-88` |
| KV | Deprecated; 128 KiB values | `rivet:docs/actors/content/docs/kv.mdx` |
| Addressing | `(name, key[])`. Key ≤ 1 KiB serialized. `get`/`getOrCreate` resolved by the gateway (`/gateway/{name}?rvt-key=…&rvt-method=getOrCreate`) or by actor ID | `rivet:docs/api/content/actor-routing.mdx`; `limits.mdx` |
| Single writer | "Pegboard exclusivity (lost-timeout + ping protocol)… never two writers on the same database". A node is declared lost after 40 s and its actors are rescheduled. SQLite writes must reach the control plane, so a partitioned node cannot commit | `depot/CLAUDE.md:11`; `limits.mdx:131` |
| Sleep | Idle means: no HTTP, no non-hibernatable conns, no `keepAwake`, no running WS handlers. **Timers and outbound fetch/WS do not count.** `sleepTimeout` 30 s, grace 15 s. `noSleep` exists for always-on actors | `lifecycle.mdx` (Sleeping); `rivet:rivetkit-typescript/packages/rivetkit/src/actor/config.ts:1312` |
| WS hibernation | **"In beta and disabled by default"** (`canHibernateWebSocket`). The limits page says the opposite: "WebSocket connections close when the actor sleeps" | `rivet:docs/actors/content/docs/websocket-handler.mdx:191`; `limits.mdx:35` |
| Scheduling | `c.schedule.after/at` and `c.cron.set/every` (interval ≥ 5 s). Durable across sleep, crash and deploy, and they wake the actor | `rivet:docs/actors/content/docs/schedule.mdx` |
| Actor → actor | `c.client()`, typed RPC to actions and event subscriptions. No shared state | `communicating-between-actors.mdx` |
| Auth | Gateway tokens/JWT pick which actor a client may reach. Inside the actor: `onBeforeConnect`/`createConnState` throw to reject; actions check permissions themselves; `canPublish`/`canSubscribe` booleans | `rivet:docs/actors/content/docs/permissions.mdx` |
| WS limits | Incoming 64 KiB soft / 16 MiB hard. Outgoing 1 MiB soft / 16 MiB hard. 15 s open timeout | `limits.mdx:31-33` |
| Versions | Node version numbers; newer versions get new actors; optional drain on upgrade | `rivet:docs/general/content/versions.mdx` |

### Hibernation, read in the code

This decides everything about fit, so here is the actual path:

1. **What is kept per hibernatable connection:** `{gateway_id, request_id,
   server_message_index: u16, client_message_index: u16, path, headers}` plus params,
   `conn.state` and subscriptions (`rivet:rivetkit-rust/packages/rivetkit-core/src/actor/connection.rs:44-51,357-399`).
   There is no 16 KiB attachment ceiling like the DO's `serializeAttachment`. It is
   ordinary persisted actor data.
2. **Every inbound message is acknowledged.** `persist_and_ack_hibernatable_actor_message`
   (`registry/websocket.rs:744-759`) records the index, *requests* a throttled save
   (`actor/context.rs:1285-1288`, fire-and-forget), and acks right away. The **ack is not a
   durability promise**: anything the app needs to survive a crash must be in `c.db`.
3. **The gateway holds unacked frames and replays them** to the next instance, up to
   128 MiB / 65 535 frames per socket. A frame unacked for 30 s, or a socket with no ping
   for 90 s, is garbage-collected (`rivet:engine/packages/pegboard-gateway3/src/shared_state.rs:905-912,2340-2378`;
   `engine/packages/config/src/config/pegboard.rs:271-274,331-338`). The DO has no
   equivalent.
4. **On wake, every hibernating socket is rebound eagerly, not lazily.**
   `restore_hibernatable_connections` (`actor/context.rs:1434-1458`) hands every persisted
   socket to the envoy. `handle_hws_restore` then calls the websocket callback **once per
   socket, before the actor reports Running** (`rivet:engine/sdks/rust/envoy-client/src/actor.rs:227-241,904-974`).
   - For Rivet's own action protocol, the restored conn skips `onConnect`: `on_open` is
     `None` when restoring (`registry/websocket.rs:250-253`).
   - For a **raw `onWebSocket`**, which is what syncmesh would use, `on_open` is always
     `Some` (`registry/websocket.rs:669`). So the user's `onWebSocket(c, ws)` runs again for
     every socket on every wake, with `c.conn.state` restored. The docs put it as "`open`
     only fires once… use `c.conn.state`" (`websocket-handler.mdx:199`).

**What this means for the bug we just found** (every DO wake replays every socket's join,
which is the `restore` loop at `adapters/cloudflare-do/src/host.ts:192-223`): Rivet has
**the same shape**. Waking N sockets runs N callbacks, and per-socket session state comes
back from storage. It differs in three ways:

- **Easier:** the per-socket store is unbounded `conn.state` instead of a 16 KiB attachment,
  so `resume.ts`'s grant trimming (`adapters/cloudflare-do/src/resume.ts:11,92-106`) goes
  away.
- **Easier:** the gateway's replay of unacked frames closes the gap between a frame
  arriving and the object waking.
- **Not fixed:** "rebind every socket silently instead of replaying its join" is still our
  job. The in-flight fix, `conn.resume(frames)` (`packages/relay/src/connection.ts:65`, used
  at `host.ts:223,261`), is host-neutral and carries over unchanged. Rivet doesn't make the
  fix unnecessary. It makes the stored state cheaper to keep.

## The syncmesh seam Rivet would plug into

- **D09:** core against ports. DO and Rivet are named together as option C
  (`plan/decisions/D09.md:17`). "Rivet is blocked on D05 being async" (`D09.md:21`) is now
  **stale**, because D05 decided B (async ports) and the port is async.
- **E25:** `- [ ] Rivet actor — needs the async driver port (D05)` (`plan/epics/E25.md`).
  Done-when: "a phone cannot tell which one it is talking to".
- **The ports a host implements:**
  - `RelaySocket {send → "sent"|"buffered"|"dropped", close}`: `packages/relay/src/sender.ts:12-15`.
  - `RoomStore {store, epoch, blobs?, identity?, release}`: `packages/relay/src/host.ts:42-54`.
  - `RelayHost.acquire` is meant for hosts that bind their own (hibernating) connections:
    `host.ts:98`.
  - `RelayRoom.connect(socket, {challenge, offer, session, onSecured})`,
    `.sweep()` (written for "a host whose scheduler is the platform's"), and `.close()`:
    `packages/relay/src/room.ts:108-140`.
  - `SqlDriver {dialect, log, run, all, transaction?, close?}`: `packages/storage/src/driver.ts:20-42`.
  - `BlobStore`: `packages/storage/src/blob.ts:67-97`.
  - `Fanout`, unused in an actor shape: `packages/relay/src/fanout.ts:15-23`.
- **The DO adapter** (`adapters/cloudflare-do/src`) is 614 source lines:
  - `driver.ts` (101): `ctx.storage.sql` as a driver; `log: "inline"`; **no transaction**,
    because `exec` refuses `BEGIN` and `transactionSync` can't be awaited (`driver.ts:67-75`).
  - `socket.ts` (41).
  - `host.ts` (262): gate / join / message / leave plus the wake `restore`.
  - `resume.ts` (202): per-socket script codec, trimmed to 16 KiB.
  - Tests are ~750 lines on a `bun:sqlite` structural fake, 1 363 lines with source.
- **The authority** (`apps/issues/src/server/authority.ts:104-112`) is a full mesh node,
  `createServer({ handlers, storage: sqlite|postgres, transports: [relayTransport(…)] })`,
  that *dials* the relay like any device. `packages/orpc/src/server.ts` /
  `custody.ts` can also host custody inline (relay plus authority in one process), but
  only on Bun.

## Mapping

| syncmesh | Rivet | Why |
|---|---|---|
| Room (one log, one name) | **One actor**, `name: "room"`, `key: [roomName]` | Same as the DO: the platform routes every socket for a key to one instance, so no `Fanout` (E25 "Watch out") |
| Room log (`syncmesh_events`) | **`c.db`**, `log: "inline"` | The only Rivet store whose ack means replicated. `c.state`'s 1 s throttle breaks "ack after append" |
| Epoch, room identity (D36 key) | `c.db` via the existing `relayEpoch`/`relayIdentity` (`host.ts:163`, `room-store.ts`) | Already SQL-backed; unchanged |
| Blobs (D18) | `c.db` via `sqlBlobStore` on the native runtime; **external (S3/R2) on wasm** | 256 MiB cap on remote SQL vs. `DEFAULT_MAX_BLOB_BYTES` = 1 GiB (`packages/relay/src/retention.ts:70`) |
| Grant cache | **Move to `c.db`**, not `conn.state` | Today it is memory, rebuilt from per-socket scripts (`packages/relay/src/rooms.ts:24-39`). A durable table removes the whole "grants on the resume script" problem. That holds on the DO too |
| Presence | Memory (`c.vars`), lost on sleep | Ephemeral by design; clients republish |
| Per-socket link state (nonce/offer/session, join) | **`c.conn.state`** | Survives sleep, no size trim |
| Retention sweep | `c.cron.every({ interval: sweepEvery, action: "sweep" })` calling `room.sweep()` | Durable and wakes the actor. The DO adapter has no alarm wired today |
| Authority | **Stays external** in the thin adapter (dials `wss://gateway/…/room`) | See the deep options |

## What `adapters/rivet` would look like

It depends on `rivetkit` only structurally, the way `cloudflare-do` names
`DurableSqlStorage` rather than `@cloudflare/workers-types`. Then the tests run under
`bun:test` with no engine.

```ts
// driver.ts (~60 lines): c.db as the SqlDriver
export function rivetSqliteDriver(db: RivetRawAccess): SqliteDriver {
  return {
    dialect: "sqlite",
    log: "inline",                     // same reason as the DO: one database, no second file
    run: async (sql, params = []) => void (await db.execute(sql, ...params.map(toRivet))),
    all: async (sql, params = []) => (await db.execute(sql, ...params.map(toRivet))).map(Object.values).map(fromRivet),
    transaction: (fn) => db.transaction(() => fn()),   // the one thing the DO driver cannot offer
  };
}
```

There is one wrinkle here: `RawAccess.transaction` hands a `tx`, and outer `c.db` calls made
inside it **wait behind it and deadlock until the 60 s timeout** (`sqlite.mdx`,
Transactions). `@syncmesh/storage`'s `inTransaction` calls `driver.run` from inside `fn`, so
the driver has to swap to `tx` while the transaction is open (an async-local "current
handle"). The other choice is to drop `transaction` and depend on per-statement commits,
which is the DO's weaker position. The lower-level `query()` → `{columns, rows: unknown[][]}`
(`config.ts:17-19`) returns positional rows directly and is the better target if the
adapter can reach it.

```ts
// host.ts (~180 lines): the actor body, mirroring relayDurableHost
export const relayActor = (options: RelayActorOptions = {}) => ({
  db: db({ onMigrate: async () => {} }),           // the store's own ladder migrates; see "first step"
  options: { canHibernateWebSocket: true, maxIncomingMessageSize: …, maxOutgoingMessageSize: … },
  createVars: async (c) => ({ held: await host(c).acquire(key(c)) }),   // RelayHost.acquire, host.ts:98
  onBeforeConnect: (c, params) => gateRequest(c.request),               // RelayHost.gate's posture questions
  onWebSocket: (c, ws) => {
    const kept = c.conn.state as Resume;                                // restored on wake; empty on first open
    const conn = c.vars.held.room.connect(rivetRelaySocket(ws), linkState(kept));
    if (kept.join !== undefined) conn.resume([kept.join, ...kept.grants]);  // seat silently (connection.ts:65)
    ws.addEventListener("message", (e) => { /* open → replay → record into c.conn.state (as host.ts:248-268) */ });
    ws.addEventListener("close", () => conn.closed());
  },
  onWake: (c) => c.cron.every({ name: "sweep", interval: …, action: "sweep" }),
  onSleep: (c) => c.vars.held.release(),            // must close the room: its keepalive setInterval outlives sleep
  actions: { sweep: (c) => c.vars.held.room.sweep() },
});
```

- **`socket.ts` (~40 lines):** the same as `durableRelaySocket`, except Rivet's WS is
  WinterTC with a real `bufferedAmount` (`rivet:rivetkit-typescript/packages/rivetkit/src/registry/native.ts:2431`).
  That lets it report `"dropped"` above a high-water mark the way `relay-node` does
  (`adapters/relay-node/src/index.ts`, `HIGH_WATER_BYTES`).
- **`resume.ts`:** **not copied.** It shrinks to a `conn.state` shape and loses the
  16 KiB trimming. The parts shared with the DO (what a script *is*: link state + join +
  grants) belong in `@syncmesh/relay` so both hosts state them once.
- **Size:** ~280–350 source lines, against the DO's 614, plus ~500 test lines on a
  `bun:sqlite`-backed fake of `RawAccess`, a conn-state map and a WinterTC socket. About
  **3–5 days**, including a smoke test against a real local engine (`@rivetkit/engine-cli`)
  outside CI.

## Deeper integration options

**1. Actor = room + authority in one process (the strongest of the deep shapes).**
Run `createServer({ handlers, storage: sqlite({ driver: rivetSqliteDriver(c.db) }) })`
inside the room actor. It would link to the room in-process, not by dialling the relay,
and serve oRPC over `onRequest` → `server.fetch`.

- *Pros:*
  - One single-writer process per partition. `claimNumber`'s `max + 1` is serialized for
    free.
  - No authority fleet, and no authority that has to join every room.
  - Postgres becomes optional, because the actor's SQLite *is* the authority's store.
- *Cons:*
  - The authority is a full engine. Booting it on every wake is O(live rows) even with the
    persisted state store, on lazily-fetched pages.
  - The authority's outbound links don't keep the actor awake (`lifecycle.mdx`: "Outbound
    requests… do not count").
  - It needs an in-process engine↔room link that doesn't exist yet. `custody.ts` is
    Bun-specific.
  - Room log and authority state share one 128 MiB-per-transaction volume.
- *Verdict:* worth a spike **after** the thin adapter works. It is the one shape where
  Rivet beats "DO plus a separate authority box".

**2. oRPC procedures as Rivet actions.** *Reject.* That would be a second
procedure/RPC channel inside syncmesh ("procedures are oRPC"), and it would replace the
agreed procedure surface with Rivet's action surface. If oRPC needs to be served from an
actor, it goes through `onRequest`. Actions stay internal (`sweep`).

**3. syncmesh as the state layer for Rivet actors** (a Rivet user's actor holds a mesh, and
browsers sync to it). Technically this is option 1 with a different README. As
*distribution*, a "local-first tables for your Rivet actor" package reaches Rivet's
6.5k-star audience. As *design*, it flips syncmesh's thesis: Rivet's value is
server-held state, and syncmesh's truth is the device log ("Truth is the local log",
`research/fork-eval-livestore-zero.md`). Do it only as packaging on top of 1, never as a
rewrite toward Rivet's model.

**4. Rivet as the D09-B fleet (actors as a fan-out bus).** *Reject.* A room actor already
removes the fleet. Actor-to-actor RPC is not pub/sub, and E25 says "Do not add Redis to the
actor shape". The same goes for a Rivet bus.

## Fit problems

1. **The server keepalive and sleep conflict, on both hosts.**
   - The room sends a `ka` every `keepaliveMs` from a `setInterval` (`packages/relay/src/room.ts:246`).
   - The client hangs up after 2.5× of silence (`packages/relay/src/transport.ts:51,192`).
   - On Rivet, the timer **doesn't** hold the actor awake, so the actor sleeps after 30 s.
     The `ka` then stops (or worse, keeps firing in the Node process if the room isn't
     closed in `onSleep`), the client hangs up at 37.5 s, reconnects, and wakes the actor
     for a full join and catch-up. Hibernation buys nothing.
   - On the DO, the same timer is what keeps the object from hibernating.
   - The fix is in the protocol, not the host: client-driven liveness, with transport-level
     pings that Rivet's gateway already answers (`pegboard-gateway3/src/ping_task.rs`), or
     `noSleep: true` and accepting an always-on actor.
2. **Every wake reads the whole log.** `openLog` calls `store.all()` (`packages/relay/src/room.ts:158-159`)
   on each room open, so each wake costs O(log). On the DO that read is local disk. On
   Rivet it means lazily fetching every page from the control plane ("Lazy read only. No
   bulk pre-load", `depot/CLAUDE.md:13`). Rivet makes this **worse**. It needs a coverage
   table so the room opens in O(authors), which also helps the DO.
3. **Durability and log invariants.**
   - `c.db` gives "committed means replicated before ack", which meets the relay's
     ack-after-append rule (`packages/relay/src/ingest.ts`).
   - **`c.state` and the WS message ack do not**: 1 s throttle, and fire-and-forget saves.
     Nothing load-bearing may live in either.
   - Gateway replay is at-least-once. Events dedup, and joins are made safe by `resume`.
4. **Single writer** holds by construction (writes need the control plane). Failover takes
   up to 40 s (node-lost threshold), versus the platform-managed DO.
5. **Cross-actor fan-out.** It is the same as the DO: a device in k partitions holds k
   sockets, and an authority must be in every room it judges. That is the argument for deep
   option 1.
6. **Frame size.** syncmesh allows 8 MiB frames (`packages/relay/src/limits.ts:72-73`), and
   catch-up pages up to 2 000 events. Rivet's soft limits are 64 KiB in / 1 MiB out, so both
   must be raised explicitly. The hard ceiling is 16 MiB.
7. **Cost and latency.** Rivet's request path is client → gateway → envoy tunnel → node,
   and SQL page misses travel node → control plane. Compare client → edge → DO with storage
   co-located. I didn't read Rivet Cloud pricing and won't guess it. Self-hosting means
   running the Rust engine plus Postgres (or RocksDB single-node), against nothing extra
   for D09-A.
8. **Lock-in.** Low *license* lock-in (Apache-2.0, self-hostable). Moderate *operational*
   lock-in: there is no control-plane-free mode any more, even for development. The
   adapter's structural types keep `rivetkit` out of every other package.
9. **Maturity.**
   - The release cadence is very high: 31 patch releases on 2.3. The last few are 2.3.21
     (09-24), 2.3.22–23 (10-02), 2.3.24–27 (10-06…10-12) and 2.3.28–30 (10-20), then
     2.3.31 and **three v3 previews in four days**.
   - The Unreleased changelog removes `ctx.sql` and the typed error classes.
   - KV is deprecated. Hibernation is beta and off by default, and the docs contradict
     themselves about it (`limits.mdx:35` vs `websocket-handler.mdx:191`).
   - Issue tracker: 39 open issues, 25 opened and only 4 closed since 10-01. PRs: 329 open
     (152 older than June) and 47 merged in October, which looks like a stacked-PR
     workflow.
   - Bus factor: one contributor holds 3 577 commits, the next 1 261.
   - It is healthy, fast-moving and VC-paced. The surface we would depend on
     (raw-WS hibernation) is its least stable part.

## Against what we already have (the DO adapter)

| | Cloudflare DO (`adapters/cloudflare-do`) | Rivet actor |
|---|---|---|
| Routing to one instance per room | ✅ platform | ✅ gateway (`getOrCreate` by key) |
| Log durability | ✅ output-gated SQLite, local | ✅ replicated-before-ack SQLite, remote pages |
| Async transaction in the driver | ✗ (`driver.ts:67-75`) | ✅ `db.transaction` (with the `tx`-handle wrinkle) |
| Per-socket state across sleep | 16 KiB attachment, trimmed (`resume.ts:11`) | `conn.state`, no trimming |
| Inbound frames during wake | delivered as the wake event | ✅ gateway buffer + replay of unacked |
| Wake rebinds every socket | yes (`host.ts:197`) | yes (`envoy-client/src/actor.rs:904-974`) |
| Durable timer for retention | alarm (not wired) | ✅ `cron.every` |
| Runtime | workerd only | ✅ Node/Bun native, wasm elsewhere |
| Self-host | ✗ | ✅ Apache-2.0 engine |
| Multi-region | ✅ platform | regions/datacenters in the engine; self-host means running them |
| Stability of the relied-on feature | GA hibernation API | beta, off by default |
| Extra infrastructure | none beyond Workers | the control plane, always |

What Rivet **adds**: self-hosting, the Node/Bun runtime, real transactions, unbounded conn
state, gateway replay, and durable scheduling. What it **duplicates**: routing one actor
per room, the durable SQLite log, hibernation, and the wake-rebind problem. It
**doesn't replace** the DO: "Rivet on Cloudflare" is a wasm node with a 256 MiB remote
database, which is strictly worse as a room host than our DO adapter.

## Recommendation

**Thin adapter, `adapters/rivet`, as E25's Rivet task. No deep integration until it runs
and the two protocol-level fit problems (keepalive vs sleep, O(log) wake) are fixed. Those
fixes help the DO host as much as Rivet.**

Reasons:

1. D09 and E25 already name this slot. The ports are async (D05 B), and `acquire` plus
   `resume` carry the hibernation work, so it is ~300 lines and doesn't change a line of
   the room.
2. It gives syncmesh a **self-hostable, Node/Bun** version of D09-C, which the DO adapter
   can never be. That is the real reason to do it.
3. Deep integration either breaks agreed shapes (procedures as actions) or depends on
   pieces we don't have (an in-process authority↔room link). The best deep option,
   actor = room + authority, can be built on top of the thin adapter later without
   reworking it.
4. The feature we would lean on hardest (raw-WS hibernation) is beta, and the platform is
   mid-major (v3 preview). A thin adapter keeps that blast radius to one package.

**Biggest risk:** correctness rests on Rivet's least stable feature, in the middle of a
major-version churn. The per-wake rebind of every socket and the full-log open land on
network-backed SQLite. Without the keepalive fix, the actor sleeps and the client hangs up
in a loop.

**First concrete step (1 day, a spike):** write `rivetSqliteDriver` and run the shipped
`driverTests` suite (`@syncmesh/storage/driver-tests`) against a real `c.db` on a local
engine. That answers the SQL-surface questions the docs leave open:

- whether `PRAGMA user_version` and `ATTACH` work through the VFS (the depot tests open aux
  databases, `engine/packages/depot-client/tests/inline/vfs.rs:3811`, but "no local files"
  suggests they don't persist);
- whether blobs come back as `Uint8Array` or `ArrayBuffer`;
- bigint binding;
- the `tx`-handle deadlock.

If the suite passes, build the host. If it doesn't, the failures are the adapter's spec.
