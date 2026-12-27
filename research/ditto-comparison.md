# Ditto Edge Sync vs the v3 surface: comparison and gaps

Sources: ditto.com/platform/edge-sync, docs.ditto.live (mesh networking, syncing data,
authentication & authorization), Big Peer release notes. Compared against `api-v3-surface.md`
and `api-v3-walkthrough.md`. Ditto is the closest commercial analog to what syncmesh is going
for: offline-first, multi-transport P2P mesh (BLE, LAN, P2P Wi-Fi, WebSockets) with a cloud
peer, CRDT merge, and query-driven sync.

## 1. Capability by capability

| Capability | Ditto | Syncmesh v3 | Verdict |
| --- | --- | --- | --- |
| Transports | BLE, LAN (mDNS), P2P Wi-Fi (AWDL/Wi-Fi Aware), WebSockets; browsers WebSocket-only | `ble`, `webSocket`, `http`, adapter SPI; browsers get OPFS replica + WebSocket | **Gap: LAN + P2P Wi-Fi adapters** (§2.1) |
| Parallel transports | "Rainbow connection": multiplexer runs transports in parallel, switches without duplicating data, fragments/reassembles | Route scorer picks links per message class; `(author, seq)` dedupes at receiver; BLE fragmentation exists | **Partial gap: same-peer parallel use + mid-transfer switchover** (§2.2) |
| Mesh self-management | Aggressive discovery → efficiency phase; anti-islanding via density + random connection churn | Link admission budgets (E28) exist; no islanding/churn policy | **Gap: mesh shaping** (§2.3) |
| Multi-hop routing | Presence graph = live routing guide, shortest path, reroute on drop | 1-hop bridge/courier specced; `$routes.to`; bounded forwarding named but not specced | **Gap: N-hop route discovery** (§2.4) |
| Sync model | Subscription queries sync a filtered subset; version vectors; causal consistency; field-level delta sync | Per-author logs + cursor exchange; cell-level events; scope = unit of replication; `retain()` pins | **Gap: query-scoped partial replication** (§2.5); deltas/causality at parity |
| Merge types | LWW registers, add-wins maps, counters, attachments | `merge: "lww"` per column; `$blobs` = attachments (content-addressed, on-demand) | **Small gap: `counter` merge type** (§2.6); maps ≈ per-column independence |
| Permissions | Query-based per user, **but only on the immutable `_id` field** — access-controlled fields must be modelled into the document id; enforced by server and mesh peers | `allow` rules over roles/owner/columns, enforced at every fold; grants signed by issuer; per-device revocation | **Syncmesh stronger** — this is Ditto's weakest point and our moat |
| Auth | Playground token; JWT webhook → server-issued X.509 + JWT, peer-key challenge, refresh near expiry; offline shared key (TLS 1.3, no per-user, no single-device revocation) | `auth` session provider + `$grants` (issuer-signed, per-device, revocable) + `trust` config | Parity on flows; **syncmesh stronger offline** (grants vs shared-key-or-nothing) |
| Cloud peer | Big Peer: HTTP API (DQL), CDC → Kafka/webhooks, MongoDB connector, managed cloud / K8s / Edge Server box | `createServer`: folds into **your Postgres directly**, typed procedures + OpenAPI, watch + outbox for integrations; LAN box = same server, fewer options | Parity+; their connector catalog vs our "Postgres *is* the store" |
| Server business logic | None in the sync path (permissions only); logic lives in your backend off the CDC stream | `*.server` gates, watchdogs, corrections-with-reasons, operation records | **Syncmesh stronger** |
| Write lifecycle | Fire-and-forget into the store; no per-write journey | `Write` handle, custody receipts, `syncOf` column, `$operations`, `$recovery` | **Syncmesh stronger** |
| Local eviction | `EVICT` removes locally, remote stores keep it; TTL patterns | `retain()` pins; quotas decline custody; no local-evict verb | **Gap: local eviction** (§2.7) |

## 2. The gaps to fill

1. **LAN and P2P Wi-Fi transports.** BLE tops out at a few slow connections (Ditto's own docs
   admit "a few concurrent connections… several seconds" to initiate); the offline meshes that
   feel magical run on LAN (mDNS discovery on shared Wi-Fi) and AWDL/Wi-Fi Aware. The SPI is
   ready; the adapters are not: `lan({ id })` (mDNS + TCP/QUIC), `awdl({ id })` (Apple ↔
   Apple) and `wifiAware({ id })` (the NAN standard; Android 8+, iOS 26+) — two P2P-Wi-Fi
   adapters, not one, because AWDL and Wi-Fi Aware do not interoperate. The inventory grows
   by three entries; nothing else changes — which is the SPI doing its job.
2. **Same-peer parallel transports.** Two links to one peer must behave as one connection:
   never send the same frame twice by *choice* (dedup is the backstop, not the plan), continue
   a transfer when the fast link drops mid-stream (resume by cursor, not restart), prefer
   bandwidth for bulk and latency for control. Our route scorer chooses per message; the
   missing spec is the per-peer session that owns links as a set — Ditto's multiplexer,
   named.
3. **Mesh shaping.** With >2 peers the questions Ditto answers must be answered: how many
   links a battery device maintains (budget: have), when to decline redundant links
   (efficiency phase), and how islands are prevented — periodic random re-peering plus
   density targets. Small spec, big real-world effect in a room of thirty phones.
4. **N-hop routing.** The bridge is specced for one hop. A→B→C→server needs what the node doc
   sketches: authenticated route advertisements with hop limits, staleness expiry and
   forwarding budgets, so `$routes.to({ service })` can answer "via B, via C, 3 hops" and
   reroute when B leaves. Ditto's presence graph is exactly this; ours must stay
   budget-bounded (no general internet DHT — a room, a building, a convoy).
5. **Query-scoped partial replication.** Ditto syncs the subset matching a subscription; we
   replicate whole scopes and pin with `retain()`. For big scopes (a chain's product catalog
   on a clerk's phone) subset sync is the difference between usable and not. This is the one
   *hard* gap: it needs scoped checkpoints (coverage per query, not per scope — §4's coverage
   type already fits), dependency closure (a row's causal parents come along), and
   deletion/revocation semantics inside a subset. The node doc (§7) names these requirements;
   the surface addition is small (`retain` becomes the subscription boundary); the protocol
   work is the real cost.
6. **`merge: "counter"`.** Inventory quantities and tallies merge wrong under `lww`
   (concurrent +1/+1 must be 2, not 1). One more merge type in `drizzleTable`, folded like the
   rest.
7. **Local eviction.** The inverse of `retain()`: drop unpinned, folded-and-replicated data
   from *this* device without deleting it anywhere — with the retention floor rules (never
   evict unacknowledged local intent, never below the compaction floor). `client.$evict(query)`
   or a storage budget that evicts LRU-unpinned; either way, specced, since "the phone filled
   up" is not an edge case in the field.

## 3. Where v3 is already ahead — keep these

- **Permissions with teeth**: column/role/owner rules enforced at every fold, versus Ditto's
  "model your access control into the `_id`". This is the single biggest design win; nothing
  in the gap list may compromise it.
- **Typed procedures end to end** (contracts, `AuthorityHandlers`, OpenAPI) versus a query
  language and an untyped HTTP API.
- **The write's journey as a first-class object**: custody receipts, `syncOf`, operation
  records, recovery with named issues, corrections that carry reasons. Ditto writes vanish
  into the store and hope.
- **The server as a real participant**: folds into your own Postgres, gates, watches,
  corrects — versus a hub you bolt logic onto through a Kafka stream.
- **Events as the one async channel** (request rows, not queued RPCs) — simpler than the
  Big-Peer HTTP + CDC + connector constellation.

## 4. Bottom line

(Superseded in part: every gap below is now designed in `ultimate-spec.md` Part II, and the
SDK-level lessons from the mirrored API reference are folded in as Part I amendments.)

The topology, offline story, trust model and developer surface of v3 match or beat Ditto's.
What Ditto has that v3 lacks is a decade of **radio pragmatics**: more transports, and the
unglamorous mesh hygiene that makes thirty devices in one room behave — plus query-subset
sync for big scopes. Gaps 1–4 and 6–7 are additive (adapters, session spec, shaping policy,
routing spec, a merge type, an evict verb) and change no existing surface. Gap 5 is the one
that earns a design round of its own before implementation.
