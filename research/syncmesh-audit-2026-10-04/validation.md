# Validation, release gates, and migration order

This document turns the findings into things a machine can check. Each invariant names the finding it guards, the test kind that establishes it, and the gate it belongs to. The reproductions in [reproduce.test.ts](reproduce.test.ts) assert today's broken behaviour; repairing a finding means inverting its reproduction and moving it into the owning package's `src/__tests__`.

## 1 · Invariants

| ID | Invariant | Guards | Established by |
| --- | --- | --- | --- |
| I1 | For any set of signed events and any delivery schedule (order, batching, duplication, delay, restart), the durable admitted set and the final projection are identical. | F01, F11, F12 | property test over permutations and batch partitions; chaos schedule C1 |
| I2 | Installed coverage, scope, projection version and page set equal the verified signed manifest, field by field. Any unsigned field mutation is refused. | F02 | mutation test over every manifest field; join vectors |
| I3 | After any crash point, the recoverable generation's rows, cursors, operations and projection version are mutually consistent; replaying held events into it is idempotent. | F03, F04, F07 | crash-point injection at every persistence boundary; counter/set/document columns |
| I4 | A `tx` that returns `Err` leaves no observable write: no row, cursor, feed event, undo entry, operation row, or telemetry "committed". | F04 | injected failure at each of: log append, operation insert, state commit, cursor commit, transaction commit, post-commit notify |
| I5 | A provider result from an older auth generation never changes principal, status, or writer actor. | F05 | sequence tests: initial-after-signOut, refresh-after-switch, expiry offline, three refresh cycles, concurrent 401s, provider throw/reject |
| I6 | Same idempotency key with a different input digest or a different verified subject never returns a cached answer. | F06 | cross-subject/key/route/body collisions; concurrent servers; crash after commit before response |
| I7 | A sequence number is never consumed without a durable event occupying it, or the hole is represented and recovered. | F07 | failure on every `setItem`; corrupt values; reload |
| I8 | Decoding any byte string either returns a value within declared budgets or a `MalformedCbor` Result; it never throws and never exceeds depth/item/byte/work budgets. | F09 | fuzz (fast-check) on JS and Rust decoders with differential comparison |
| I9 | `blobs.put` on a durable store returns a content reference without any transport; transfer is a separate operation with its own status. | F10 | no-transport and upload-incapable-transport tests |
| I10 | An event references the grant hash and policy version it was admitted under; admission re-evaluates against that evidence regardless of receiver wall time or newest live grant. | F11 | delayed-grant, revoked-after-write, boot-after-expiry schedules |
| I11 | A row's `(scope, table, key)` never changes after creation; an event naming another scope for an existing key is refused. | F13 | kernel apply tests; mixed-scope snapshot input |
| I12 | A peer that cannot prove the mesh's required protocol profile is refused before any event is accepted for folding. | F14 | handshake tests; Rust client against a `"full"` mesh |
| I13 | A client behind the retention floor recovers through verify/install/replay-pending with no local pending write lost. | F15 | relay retention test with pending local intent |
| I14 | `complete-as-of` is emitted only when the named source answered this query's predicate under this policy version and generation. | F16 | transport without `caughtUp`; reconnect mid-query; policy doc arrival |
| I15 | `detachScope` succeeds only when signed custody receipts satisfy the stated requirement; otherwise local intent is preserved. | F17 | receipts from untrusted holders; race between eligibility check, new write, close, delete |
| I16 | A rule combination the RLS generator cannot express refuses to enable `rls`; every enabled combination behaves identically in SQL and in the engine on real Postgres as a non-superuser. | F18 | Postgres container tests with `FORCE ROW LEVEL SECURITY`, pooled connections, transaction-local identity |
| I17 | Every document edit has a durable status; a failed save never discards the editing copy. | F19 | journaled edit crash tests; aggregate save with one failure |
| I18 | Presence frames outside a topic's visibility mode are never readable by the relay; stale `(session, generation, seq)` frames are dropped; reconnect replays active topics. | F20 | relay observation test; reconnect test |
| I19 | CDC apply is idempotent per `SourceTransaction` and never emits a partition's rows before the transaction's identity is durable. | F21 | failover timeline, slot loss, large transaction, DDL, delete tests |
| I20 | Two individually authorised devices that have never seen each other's grants can introduce themselves fully offline and via a relay within capability limits. | F22 | first-contact tests, mismatched issuers, revoked invitation |
| I21 | Every advertised transport reports implementation availability separately from hardware availability; an unimplemented lifecycle is `unavailable`, not `needs-pairing`. | F23 | status tests per medium; hardware runs |

## 2 · Fault schedules for `chaos`

Add as named scenarios beside `revocation`:

| Scenario | What it does | Oracle |
| --- | --- | --- |
| C1 `admission-permutation` | Same events, every pairwise order and batch split, with losing inserts, deletes, related-row rules, policy doc changes, equal-stamp ties | I1 |
| C2 `crash-everywhere` | Kill the process at each persistence boundary while writing counters, sets, documents | I3, I4 |
| C3 `forged-manifest` | Valid certificate, mutated manifest fields; replayed certificate; rotated authority key | I2 |
| C4 `auth-churn` | Sign out with pending initial result; switch account mid-refresh; expire offline; three refresh cycles with late responses | I5 |
| C5 `retention-floor` | Relay compacts past a client with pending local intent | I13 |
| C6 `background-resume` | Long sleep, half-open socket, expired credential on resume (PowerSync #1077) | I5, I14 |
| C7 `pull-timeout` | Abort every in-flight pull page while local commits continue (LiveStore #1652) | I4, I14 |
| C8 `first-contact` | Two strangers offline, then through a relay | I20 |
| C9 `flush-order` | CDC flush acknowledgement before commit-fragment bookkeeping (Electric #4058 as corrected) | I19 |
| C10 `custody-detach` | Detach while receipts arrive from untrusted and trusted holders; new write during eligibility check | I15 |

Existing chaos assertions that pin known divergence must be listed in an **expected-failure inventory** (`chaos/EXPECTED.md`) with the finding each one tracks. A green run means "nothing outside the inventory diverged", and the inventory must shrink to zero before gate G3.

## 3 · Release gates

| Gate | Claim it permits | Requires |
| --- | --- | --- |
| G0 (now) | "Experimental. Local-first editing with signed events. No convergence or durability promise under adversarial or crash conditions." | README wording; `vp test` fixed or removed from docs (F24) |
| G1 | "Durable local writes." | I3, I4, I7 green on every adapter that advertises `durability: "transactional"`; C2 |
| G2 | "Authenticated recovery and checkpoints." | I2, I5, I13 green; C3, C4, C5 |
| G3 | "Convergent replicated writes under the deterministic rule subset." | I1, I10, I11, I12 green; C1; expected-failure inventory empty; policy vectors shared with Rust or Rust constrained by profile |
| G4 | "Commands with durable outcomes." | §5 of [api.md](api.md) implemented; I6 green; outbox tests |
| G5 | "Complete queries, custody, files, documents, presence." | I9, I14, I15, I17, I18 green |
| G6 | "Production SQL policy, CDC, radios." | I16 on real Postgres; I19; I21 with hardware runs for each medium |

One CI command runs every gate's tests. Today that is `bun run test` (which is `vp run --concurrency-limit 2 -r test`); the root `ci` script already chains check, build, typecheck, test, consumer verification and the scale bench. `vp test` must either be wired to the Bun suites or removed from AGENTS.md's checklist.

## 4 · Compatibility and migration

Compatibility is a rollout protocol, not a type change (Zero's expand/contract sequencing; PowerSync's schema runbooks).

1. **Wire.** Add `policyVersion`, grant hash, and protocol profile as optional envelope fields; old peers ignore them, new peers defer events that lack them when the mesh requires `"full"`. Freeze vectors before any client ships.
2. **Storage.** Add the generation pointer and operation-status columns with an idempotent migration; a store without them opens in `"best-effort"` and says so in status.
3. **Schema.** Compile-time refusal of non-deterministic rules outside `authority(...)` ships behind a flag for one release so existing apps see the error list before it blocks.
4. **Authority.** Deploy handler-ordering and the transactional idempotency store before any client uses `.command()`.
5. **Client.** Ship `TxReceipt.waitFor`, `QueryCoverage`, generation-fenced auth, and `commands`; keep `delivered`, `received`, `flush`, `settled`, and today's `ReadCoverageView` as wrappers.
6. **Rust.** Ship profile negotiation first; a Rust peer declares `relay-only` or `custodian` until the admission ladder and shared vectors land.

## 5 · Ordered implementation

The order follows dependency and risk, not severity alone:

1. Staged generations in the engine (I3, I4) — everything durable depends on it.
2. Checkpoint verified fields and atomic install (I2) — unblocks recovery work.
3. Auth generations (I5) — small, isolated, high value.
4. Decoder budgets (I8) — small, isolated.
5. Deterministic rule subset and `policyVersion` (I1, I10) — the owner's decision; largest design change.
6. Row identity (I11) and inbox (I12 adjacency) — kernel and engine together.
7. Idempotency binding and `.command()` (I6, §5) — authority side first.
8. Query coverage and `waitFor` (I14) — client ergonomics on top of the above.
9. Custody requirement and detach (I15).
10. Files, documents, presence (I9, I17, I18).
11. Profile negotiation and Rust constraint (I12).
12. Real Postgres RLS, CDC contract, radio status (I16, I19, I21) — infrastructure-bound, run last but tracked from the start.

## 6 · What this document does not claim

No test listed here has been written beyond the ten reproductions. Passing every gate establishes the invariants under the schedules described, on the adapters exercised; it does not prove the absence of other defects, and it does not make the library "unhackable". It makes the promises the README can honestly print match the behaviour the suite enforces.
