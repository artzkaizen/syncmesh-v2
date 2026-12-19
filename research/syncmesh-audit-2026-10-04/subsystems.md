# Subsystem review

One row per package, adapter, runtime, app, and tooling area in the workspace. **Assessment** says how the row was reviewed: *detailed* means the critical paths were read and, where a finding exists, reproduced; *structural* means module boundaries and contracts were read but execution was not exercised beyond the existing suite; *not exercised* means the row was inventoried only. A row with no finding is not a row that was certified.

The workspace is `packages/*`, `adapters/*`, `apps/*`, `native/*`, `tooling/*`, `conformance`, `crates/*`, `examples`, `chaos`, `bench` (root `package.json`).

## Core packages

| Package | Role | Assessment | Findings | Keep | Needs |
| --- | --- | --- | --- | --- | --- |
| `packages/kernel` | Field-merge kernel, row/partition keys, counters, HLC stamps | detailed | F13 (first-arrival partition) | small kernel, frozen merge vectors | immutable `(scope, table, key)`; `mergeRecord` refuses scope change |
| `packages/wire` | CBOR, envelopes, checkpoints, grants, identity, feeds | detailed | F02 (checkpoint fields), F09 (decoder budget), F11 (grant registry currency) | signed origin envelopes, canonical vectors, Rust/JS parity on wire | verified fields not booleans; depth/byte/item budgets; hash-addressed evidence |
| `packages/engine` | Mutate, fold, admit, overlay, quarantine, snapshot, author checks | detailed | F01 (batch-dependent admission), F03 (snapshot coverage), F04 (memory not rolled back), F11, F12 | explicit admission ladder, operation IDs, boot refusal when history is compacted | staged generations; deterministic rule subset; durable inbox |
| `packages/schema` | `syncSchema`, columns, tables, partitions, documents, owned keys | detailed | F13 (natural keys acknowledged order-sensitive) | module-const schema, Standard Schema, owned-key format (RFC-0025) | `policyVersion`; compile-time refusal of non-deterministic rules outside `authority(...)` |
| `packages/policy` | Rule combinators and evaluation | detailed | F01 (evaluated against mutable held state) | combinator vocabulary | deterministic/authority split; equivalence matrix for SQL |
| `packages/storage` | SQL drivers, scoped stores, RLS, writer, detach, operation store, blob store, localStorage | detailed | F07 (sequence holes), F10 (blob ordering), F17 (detach evidence), F18 (SELECT-only RLS) | scoped stores, arrival-based retention, two-file log/state (RFC-0022) | transactional contract per adapter; custody requirement; RLS refusal for inexpressible rules |
| `packages/transport` | Join exchange, gate, custody receipts, interest | detailed | F02 (join adopts manifest coverage), F17, F22 (requesting corridor unwired) | trusted join rejects unvouched by default; custody receipts exist | canonical signed manifest; first-contact corridor; typed `reset-required` |
| `packages/relay` | Sessions, rooms, retention, presence fan-out | detailed | F15 (retention floor recovery), F20 (presence confidentiality) | retention by arrival time, resume vectors | `reset-required` with checkpoint metadata; presence visibility modes |
| `packages/client` | `createMesh`, handles, auth, grants, operations, recovery, coverage, status, documents, blobs, presence, drafts | detailed | F05 (auth lifecycle), F10, F16 (coverage/flush), F19 (document drafts), F20 | one constructor; status that explains itself; recovery view; leak counters | generation-fenced auth; `TxReceipt.waitFor`; `commands`; per-query coverage; trust surfaces |
| `packages/orpc` | Procedures, HTTP handler, idempotency, queued link, server, contract/OpenAPI | detailed | F06 (idempotency not bound to subject/input) | oRPC as the only procedure model; contract JSON; `withMesh` pins caller | authenticate before lookup; transactional store; `.command()` descriptor |
| `packages/cdc` | Capture, apply, backfill from a source database | structural | F21 | partition-per-event apply | `SourceTransaction` identity; bounded buffering; authority-owned tables only |
| `packages/loro` | Loro CRDT document engine binding | structural | F19 (shared with client) | kept behind `DocumentEngine` seam | peer binding for inner ops; compaction frontier; runtime gate |
| `packages/ble` | BLE dial rule, fragmenting, session handshake over virtual air | structural | none beyond F23's adjacency | bounded partial assemblies and message bytes; virtual air in tests | real-device cycles (one-radio tests exist) |
| `packages/transports` | WebSocket, LAN, p2p, native stream paths | structural | F22 | transport seam as object literal | capability matrix per transport (`caughtUp`, upload, custody) |
| `packages/react` | Hooks over handles and presence | structural | F16 (readiness inference) | thin over client | expose `coverage()` on every live hook |
| `packages/tanstack-db` | TanStack DB collection adapter | structural | F16 (readiness after rejected readiness) | validated in `research/tanstack-db-validation.md` | same coverage distinction |
| `packages/drizzle` | `fromDrizzle` table import | structural | none | one definition for app and mesh | none beyond schema changes |
| `packages/devtools` | Inspector surface | structural | F24 (contract drift) | `research/devtools-contract.md` | regenerate from `MeshSchema` and new status states |
| `packages/result` | `Result`, `TaggedError` | structural | none | matches better-result | none |
| `packages/temporal` | Temporal polyfill re-export | structural | none | no bare numbers for time | none |
| `packages/docs` | Documentation package | not exercised | F24 (entry is `export {}`) | scaffold exists | generated API contracts and runnable examples |

## Adapters

| Adapter | Runtime | Assessment | Findings | Needs |
| --- | --- | --- | --- | --- |
| `adapters/browser` | Leader election, host worker, broker, advisory caches | detailed | F08 (stale advisory cache) | generation on `asked`; Web Locks election retained |
| `adapters/sqlite-wasm` | OPFS/wasm SQLite with worker pool | structural | F04/F07 adjacency (transactional contract unverified under real OPFS) | real-browser crash-ordering tests; `durability` advertisement |
| `adapters/sqlite-bun`, `sqlite-node` | Native SQLite | structural | none | advertise `durability: "transactional"`; crash-at-boundary tests |
| `adapters/sqlite-expo` | Expo SQLite | structural | none | same, on device |
| `adapters/postgres` | Postgres driver, RLS tests | structural | F18 (RLS tests on PGlite/unit level) | non-superuser, `FORCE ROW LEVEL SECURITY`, pooled connections, transaction-local identity on real Postgres |
| `adapters/cloudflare-do` | Durable Object host, resume, socket | structural | F15 adjacency | `reset-required` path; DO storage transaction semantics documented |
| `adapters/relay-node`, `lan-node` | Node relay and LAN discovery | structural | none | profile in handshake |
| `adapters/react-native` | BLE, LAN, p2p, crypto, foreground, entropy | structural | F23 adjacency | real-device runs for every medium; background behaviour measured |

## Native

| Module | Assessment | Findings | Needs |
| --- | --- | --- | --- |
| `native/rn-nearby/ios/WifiAwareEngine.swift` | detailed | F23 (skeleton: `connect` unsupported, `stop` empty) | report implementation availability separately from hardware availability; mark unavailable until the full lifecycle exists |
| `native/rn-nearby` (AWDL, LAN, BLE paths) | not exercised | — | independent assessment per medium on hardware |

## Rust crates

| Crate | Assessment | Findings | Needs |
| --- | --- | --- | --- |
| `crates/syncmesh-core` | structural; 161 Rust test passes recorded | none at wire level | shared behavioural vectors beyond merge/wire |
| `crates/syncmesh-client` | detailed (`engine.rs` contract: "No validator yet"; `room.rs` presence one-frame-per-peer) | F14 | implement the admission ladder or constrain to `relay-only`/`custodian` profile; presence parity |

## Apps and examples

| Area | Assessment | Notes |
| --- | --- | --- |
| `apps/issues` | structural | Exercises schema, procedures, seeds, allow tests. Good fixture for the §3 deterministic-subset compile error and §5 commands. |
| `apps/issues-native` | not exercised | Pending real-device runs. |
| `apps/rounds-web` | not exercised | — |
| `examples` | not exercised | Should become the runnable examples F24 asks for. |

## Tooling, verification, and operations

| Area | Assessment | Findings | Needs |
| --- | --- | --- | --- |
| `conformance` (16 vector files, generators, interop relay peer) | structural | F14 (vectors do not cover policy) | admission/behavioural vectors; profile vectors |
| `chaos` | structural; README read; some assertions pin known divergence | F24 | expected-failure inventory; schedules in [validation.md](validation.md) |
| `bench` | not exercised | — | — |
| `tooling/verify-node-consumer`, `create-package` | not exercised | — | — |
| Root scripts (`ci`, `test`, `vp test`) | detailed | F24 (`vp test` loads Vitest against `bun:test` suites) | one documented command; `vp test` either wired or removed from docs |
| `research/rfcs` 0001–0025 | read for intent | design intent is ahead of source in places (custody wiring, CDC watermark) | mark each RFC section as intent / implemented / tested |

## Cross-cutting matrix: which guarantee each layer actually provides today

| Guarantee | Kernel | Engine | Storage | Transport/Relay | Client | Rust client |
| --- | --- | --- | --- | --- | --- | --- |
| Origin authenticity | — | verifies | — | forwards signed envelope | — | verifies |
| Deterministic merge of admitted events | yes (vectors) | yes | — | — | — | yes (vectors) |
| Deterministic **admission** | — | **no** (F01) | — | — | — | **none** (F14) |
| Atomic durable write | — | **no** (F04) | per adapter, unverified under crash | — | — | — |
| Checkpoint frontier bound to signature | — | — | — | **no** (F02) | — | — |
| Durable command outcome | — | — | — | — | **absent** (§5) | — |
| Per-query completeness | — | — | — | — | **no** (F16) | — |
| Session continuity | — | — | — | — | **no** (F05) | — |

The table is the shortest statement of why the README says the system should not yet promise secure, convergent, durable end-to-end synchronisation: the bottom six rows are where the promise lives, and none is currently established.
