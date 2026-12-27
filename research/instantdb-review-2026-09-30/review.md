# Syncmesh compared with InstantDB

Reviewed 2026-09-30. Syncmesh worktree: `/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce`, HEAD `638eed6`, including the existing modified and untracked source files. Instant source cloned to `/tmp/instant-syncmesh-review-20260930`, commit `b97a1164fdc51f13498df68c3188801576c7b27d`.

**Verdict:** Syncmesh has a distinct, implemented peer-to-peer design and substantial correctness infrastructure. Instant is a useful reference for application ergonomics, permission transactions, subscription handling and cache lifecycle. Syncmesh should not yet be presented as equally vetted: this review reproduced arrival-order divergence under ownership policies, SQL permission mismatches and a validation overlay inconsistency; its existing scale benchmark also fails. Preserve the mesh architecture, but resolve those issues before expanding its surface further.

**Status (2026-09-30, same day, after fixes in the worktree):** the SQL parity finding is fixed in both compilers (`read-filter.ts` and `rls.ts`) and the evaluator now defines a missing column of a held row as null; the driver suite carries a nullable column and null-aware rules on SQLite and Postgres. The overlay tombstone is fixed with unit tests. The scale gate passes all four paths (persistent maps in the kernel fold, a byte-buffer CBOR writer) and is wired into the root `ci` script. The colliding-insert divergence is a design decision and is written up as RFC-0025 with the opposite-order case pinned as a todo test; nothing about admission order changed. The "docs package" sentence below is wrong: `@syncmesh/docs` is CRDT document references, not documentation.

This is a targeted source and executable review, not an exhaustive audit or a production load comparison. No implementation files were changed. Existing worktree changes were preserved. Reproduction scripts use absolute paths to the reviewed worktree.

## How the two systems work

| Concern | Instant implementation | Syncmesh implementation | Consequence |
|---|---|---|---|
| Authority | Postgres stores triples; Clojure handles queries and transactions | Local event log, row state and signed author feeds; authority is a configured peer | Syncmesh must make admission as well as merge converge without a central serialization point |
| Offline writes | Reactor persists pending mutations, overlays them on query results and sends them to the server | Devices author events locally and exchange history over transports | Local success, receipt and authority acceptance require distinct meanings |
| Permissions | Server checks existing and resulting data inside a database transaction | Signed grants, replicated policy documents, local validators, SQL read predicates and Postgres RLS | Multiple policy implementations need semantic parity; replica state can change the admission result |
| Reads | InstaQL relational result shapes, filtering, ordering and pagination | Local SQL/Drizzle, reactive reads and authority/RPC paths | Syncmesh offers SQL integration; Instant provides a more uniform app-facing query surface |
| Replication scope | Client query/subscription caches | Full partitions; interests narrow partitions, not individual rows | Partition size and confidentiality are application design constraints |
| Reactivity | WAL changes become topics; affected subscriptions are marked stale and refreshed | Local state/query notifications and transport propagation | Evaluate joins, invalidation fanout and rendering on realistic app workloads |
| Identity | Auth APIs are integrated into the backend product | Device identities, account links, grants and bring-your-own auth | More transport independence, but more setup and lifecycle decisions for an app author |
| Persistence/recovery | IndexedDB cache versions, migration, metadata and mutation replay | Durable event/state stores, quarantine, snapshots, compaction and recovery APIs | Syncmesh exposes richer replica diagnostics; those paths need fault tests beyond happy-path synchronization |
| Presence/documents | Room presence and topics; streams are also present in the repository | Presence topics, multiple transports and a document engine integration, including current uncommitted work | Similar feature names do not establish identical semantics or maturity |

Instant's concrete write path is `Reactor.pushTx → pushOps → persisted pendingMutations → server permissioned transact! → transact-ok/error → query recomputation`. On mutation error, Reactor removes the optimistic mutation and notifies subscribers. On the server, `permissioned_transaction.clj` loads entities, performs pre-checks, transacts, and performs post-create checks using the same database transaction connection.

Syncmesh's path is `local transaction/event → validation → durable history and fold → transport exchange → receiver admission → merge/state projection`. Quarantined events are excluded from accepted history and retried later. The kernel's max-based joins provide order-independent merging of an admitted event set; they do not prove every receiver admits the same event set.

## Prioritized findings

### P1: ownership admission makes replicas diverge on colliding inserts — reproduced

Location: `packages/engine/src/ruling.ts:189`, with `admit.ts` and `overwrite.test.ts`.

The existing message schema allows a member to insert a message whose sender is their account, but reserves updates for moderators. Alice and another valid member can each create `m1` while apart; both local inserts succeed. A receiver that sees Alice first keeps Alice and quarantines the later member's insert as an unauthorized update. A receiver that sees the other member first keeps that member. Retrying quarantine does not restore agreement.

Observed outputs from `reproduce-collision.ts`:

```
Alice then Mallory: sender=acct_alice, body=hello, quarantine=[PolicyDenied]
Mallory then Alice: sender=acct_mallory, body=other, quarantine=[]
```

The second order also illustrates why merely retrying is insufficient: Alice's older cells lose the merge, so the insert can be admitted without replacing the other member's row. One receiver permanently excludes the winning event while the other includes it.

This reproduction uses the engine admission API and the repository's identity/grant/test helpers; it does not claim an end-to-end encrypted transport exploit. Both writers use validating engines and valid member grants. Random generated keys reduce accidental collisions but do not prevent a writer choosing a known key.

**Required outcome:** choose and document a convergence-preserving ownership/key model: for example, enforce creator-namespaced keys, reserve contested identities through an authority, or introduce deterministic conflict adjudication with the necessary refolding/correction behavior. Sorting an individual received batch cannot repair decisions made before other events arrived. Add opposite-order, split-batch, restart and snapshot permutations to regression coverage.

### P1: SQL read predicates disagree with the policy evaluator — reproduced

Location: `packages/storage/src/read-filter.ts:100`, `:121`, `:131`, `:147`; reference `packages/policy/src/evaluate.ts`.

With rows `nil.value = NULL` and `yes.value = 'x'`, `reproduce-policy-overlay.ts` runs the actual compiler against Bun SQLite:

| Rule | TypeScript evaluator selects | Compiled SQL selects |
|---|---|---|
| `ne('value', null)` | yes | nothing |
| `not(rowIs({value: 'x'}))` | nil | nothing |
| `isIn('value', [null])` | nil | nothing |

`compare` returns NEVER for a null comparison operand, even for `ne`. Membership drops null elements. `not` uses SQL NOT on predicates that can yield UNKNOWN, whereas the evaluator uses two-valued booleans. `claimHas` similarly drops nulls. A mismatched-type `ne` also deserves coverage: the evaluator can return true while the compiler constant-folds to false.

The reproduced cases deny rows the evaluator permits; they do not establish an unauthorized disclosure. They still break the stated guarantee that SQL reads and permission checks agree, and can make permitted data disappear.

**Required outcome:** define nullable and missing-value semantics explicitly; make leaf predicates produce a two-valued SQL result and preserve null membership. Differentially test every AST node, nested negation, nullable columns, mixed scalar types and both SQLite/Postgres. The current portable driver test uses non-null sample values and does not include the compare/isIn nodes.

### P2: validation overlay reads through a delete — reproduced

Location: `packages/engine/src/overlay.ts:53`.

`delete` records a present map entry with `undefined`. A following update uses `held.get(id) ?? before.row(...)`, which cannot distinguish that tombstone from an untouched key. The old row reappears in the overlay, including its old owner. The reproduction prints an absent row after delete and `{owner:'old', body:'new'}` after update.

This proves an overlay inconsistency, not by itself a committed unauthorized write. The kernel can merge a later update against retained cells, so the intended delete/update permission semantics must be specified before fixing this. The overlay should represent those semantics explicitly and agree with the actual fold; currently its own row lookup and update path disagree about the deleted row.

### P1 for large replicas: the existing scale gate fails — measured

Command: `bun run --cwd bench scale`. Exit status 1; one of four paths passes. See saved log.

- `applyChange`: 5.07 → 19.78 → 94.07 μs at 1k → 4k → 16k live rows. `withRecord` copies the whole table per change, making growing-log replay quadratic.
- `encodeCbor`: approximately 3,028 μs at 256 KiB, over its declared budget. The measured curve is roughly linear; this is primarily a budget failure, not evidence of a superlinear encoder.
- Wide-row merge: 0.40 → 0.68 → 1.22 μs at 8 → 32 → 128 columns; unrelated columns increase the cost.
- `sealPayload` passes its growth check.

The repository already documents these problems in `bench/README.md`; this review verifies they remain present in the reviewed checkout. The scale command is absent from root CI. Do not describe these measurements as an Instant-versus-Syncmesh benchmark: Instant was not executed.

## Product and architectural gaps worth addressing

**Write outcomes:** `packages/client/src/sync-state.ts` explicitly says a receiver's refusal is not reported to the author and is indistinguishable from a write still in flight. Instant has a concrete mutation error/rollback path. Syncmesh should expose accepted-locally, received-by-peer and adjudicated-by-authority as separate outcomes where applicable. A random peer's refusal should not automatically roll back a valid write on other peers; an authoritative signed refusal/correction can have different semantics.

**Confidentiality boundaries:** `packages/engine/src/interest.ts` deliberately requires full partitions. A local SQL read filter cannot hide bytes already replicated onto an untrusted device. Teach app authors when they need separate partitions or authority-visible tables, and test that prohibited bytes never arrive. This is a design boundary, not a demonstrated leak in this review.

**Permission lifecycle testing:** the chaos harness uses real engine/relay/transport code, but its README and world setup explicitly pre-distribute grants. Extend fault coverage to delayed grants, expiry, revocation, policy changes, rejoin after compaction and crash during snapshot installation. A pure policy evaluator being deterministic for identical inputs does not prove replicas have identical inputs.

**API and onboarding:** Instant's React example needs init, useQuery and transact. Syncmesh has substantial client and React APIs, but setup still spans storage, schema, identity/grants and transport choices. The docs package is currently an empty export. Prioritize one complete, documented browser/React flow and one Expo flow, including permissions, durable offline writes and observable failure states. Keep transport and recovery controls available as advanced APIs.

**Replication economics:** full-partition replication is appropriate for shared working sets, but large organizations need partition sizing, growth limits and predictable storage pressure. Run realistic join, pagination, count and live-query workloads with large event histories; measure bytes, memory, startup and subscriber work, not only function timings.

## What is already strong in Syncmesh

- Runtime-neutral core packages and explicit runtime adapters provide a credible portability architecture.
- Signed event envelopes, author feeds/certificates, frozen vectors and TypeScript/Rust conformance address byte-level interoperability directly.
- Quarantine, export, stranded-write diagnostics and vouched snapshot recovery acknowledge real replica failures instead of relying on a reconnect spinner.
- Portable storage/driver acceptance suites and seeded chaos infrastructure provide reusable verification seams.
- Local SQL/Drizzle integration and serverless/direct transport options support a different application class from a central backend.

These are implemented design strengths, not proof that every deployment path has been exercised or that Syncmesh outperforms Instant.

## Validation and limits

Fresh direct runs: policy **23 pass**, storage **72 pass**, engine **275 pass**: **370 total, zero failures**. Logs are alongside this report. These tests use the checkout's existing workspace dependency resolution/build outputs; the source-targeted reproduction scripts exercise the reviewed compiler, overlay and engine source directly.

The initial Vite task run replayed cache hits. Fresh Bun tests were run afterward. An attempted `vp run ... --force test` was rejected by the task runner and is not counted as validation. No full CI, Rust suite, native-radio testing, Instant server tests or cross-system load comparison was performed. No dependency installation was needed for these available test commands.

## Suggested work order

1. Decide the key/ownership convergence model and add the reproduced collision case as a regression specification.
2. Restore SQL/evaluator parity, then settle overlay/delete semantics with actual-fold comparison tests.
3. Fix copy-per-change behavior and encoder allocation costs; enable the scale gate once it passes.
4. Add permission lifecycle and authoritative outcome fault tests.
5. Ship the two complete onboarding flows and benchmark their realistic working sets.

## Instant source references

All links are pinned to the reviewed commit:

- [Architecture and example](https://github.com/instantdb/instant/blob/b97a1164fdc51f13498df68c3188801576c7b27d/README.md)
- [Client mutation/cache lifecycle](https://github.com/instantdb/instant/blob/b97a1164fdc51f13498df68c3188801576c7b27d/client/packages/core/src/Reactor.js)
- [Transactional permission checks](https://github.com/instantdb/instant/blob/b97a1164fdc51f13498df68c3188801576c7b27d/server/src/instant/db/permissioned_transaction.clj)
- [WAL-driven invalidation](https://github.com/instantdb/instant/blob/b97a1164fdc51f13498df68c3188801576c7b27d/server/src/instant/reactive/invalidator.clj)
- [IndexedDB persistence and migrations](https://github.com/instantdb/instant/blob/b97a1164fdc51f13498df68c3188801576c7b27d/client/packages/core/src/IndexedDBStorage.ts)
- [Query types and pagination](https://github.com/instantdb/instant/blob/b97a1164fdc51f13498df68c3188801576c7b27d/client/packages/core/src/queryTypes.ts)
