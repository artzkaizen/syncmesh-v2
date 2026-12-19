# Convergence audit: where two devices can disagree, or lose bytes

Audited 2026-10-02 against the worktree at HEAD `638eed6` plus uncommitted work (E29 waves 1 to 3).
Read-only. Commissioned after RFC-0025 showed that the admission ladder judges an event against
what the local device holds, so arrival order can change a verdict.

**Owner requirement.** Every device that eventually receives the same set of events holds the same
rows and the same refusals, regardless of arrival order, time offline, restarts, or peer behaviour.
No admitted or author-side data may be silently lost. Corruption is out of scope and gets a
wipe-and-rejoin path instead.

**Verdict.** The kernel fold is order-free and proven (D04, RFC-0014 §1). The admission ladder is
not: ten of its inputs are read from local state at arrival time. The quarantine is in memory,
bounded at 128 per bucket, and parked events are not forwarded to peers, so a refusal on one
device changes the *set* of events a device behind it ever sees. Nine findings diverge forever
today. RFC-0025 option A (stamp-ordered per-key refold) fixes most of them if its trigger includes
late reserved rows and if the non-log inputs (grants, clock) become stamp-indexed.

## Part 1. Ladder rungs that read local state

| # | Rung | Reads | Scenario | Severity | A fixes |
|---|---|---|---|---|---|
| 1 | Policy: insert onto a held row judged as the update it would be | held row (`ruling.ts:57,64-70,110-157,192-208`; `admit.ts:71,85`) | Alice and Mallory insert key K. Alice-first peers refuse Mallory as an unauthorised update. Mallory-first peers admit Mallory and fold Alice as a no-op on stamp. | diverges forever | yes (this is what A is for) |
| 2 | Policy: update judged against a row held as deleted | tombstone read as `NO_ROW` (`ruling.ts:61-62,90-96,206`; `kernel/state.ts:24-28`) | Delete at t2, concurrent update at t3. Update-first peers keep the edit (RFC-0014's intended answer). Delete-first peers judge the update against an empty row, `owner()` fails, parked forever. | diverges forever | yes |
| 3 | Policy and grace: `_policy` as held at arrival | held `_policy` row (`rules.ts:22-74`; `author.ts:82-101`) | Write under old rules while dark; authority tightens policy. Policy-first peers refuse, write-first peers keep. Loosening heals via retry, tightening never. | diverges forever | yes, if the refold reads `_policy` as of the event's stamp |
| 4 | Grants: registry as held now | `NoGrant`, `GrantStale`, `PartitionNotGranted` (`author.ts:41-63`; `wire/grant-registry.ts:46-73`; `client/grants.ts:111-122` deletes expired grants at boot) | (a) Event stamped inside validity arrives after expiry. (b) Re-issued grant with narrower partitions or role. | (a) until renewal, forever if the device left; (b) forever | only with a stamp-indexed grant history; grants are not in the log |
| 5 | Revocation: stamp-ordered, but never un-folds | `author.ts:122-141` | Revocation at `at`, write at `at+1`. Write-first peers keep, revocation-first peers refuse. | diverges forever | yes, if a late `_revocations` row triggers refold of other keys |
| 6 | Partition: first-seen partition sticks | `validate.ts:153-157`; `kernel/apply.ts:61` keeps `current.partition` | Two inserts to one natural key under P1 and P2. Each peer keeps whichever landed first. Digests disagree; repair cannot fix because the join keeps the current partition. | diverges forever | yes |
| 7 | Clock: receiver's wall clock | `validate.ts:186-200` | Stamp four minutes ahead. A fast-clock peer admits, an exact-clock peer parks `ClockAhead`. Heals on the next local fold after drift elapses. | bounded, with eviction caveat | not needed if retry fires on time |
| 8 | Account link: `_links` as held, and unlinked author admitted *without rules* | `author.ts:39-40`; `accounts.ts:168-182,303-312`; `ruling.ts:56`; `keys.ts:24` | Peer holding Alice's link for device D refuses D's insert with `sender = bob`. Peer without the link yet has `author === undefined`, skips the policy and key rungs, admits. | diverges forever | yes, if author is resolved from `_links` as of the stamp |
| 9 | `via`: parent row held or not | `ruling.ts:69,236-251`; `overlay.ts:63-68` | Child before parent heals on retry. Parent, parent delete, then child: `via` reads undefined, refused forever; a peer that saw child before the delete keeps it. | heals / diverges forever | yes |
| 10 | Schema: depends on the receiving build, not order | `columns.ts:34-54` | Old build omits a column the new build declares NOT NULL. Not order-dependent; D31 territory. Violates D22's "same events, same parked set". | build-dependent | no |

Order-free rungs, confirmed: `checkKey` (`keys.ts:19-39`), digest-keyed `_links` check (`accounts.ts:64-66,259-288`), authorship (`validate.ts:213-239,313-324`).

## Part 2. The quarantine

| # | Finding | Where | Consequence |
|---|---|---|---|
| 11 | Peer re-offers never reach the ladder | bridge advertises `engine.ahead()` (`transport/outbound.ts:100-105`) so peers do re-send, but `createHoldback.through()` counts parked seqs (`holdback.ts:17-22`) and `put` drops `seq <= through` (`:34`). Re-judging happens only on a local fold with `folded > 0` (`quarantine.ts:341-345`), on grant registration (`:263-272`), or operator `retryQuarantined`. | A verdict reversed by a fact outside the event stays parked until some unrelated fold happens on this device. Contradicts `engine.ts:126-134`. |
| 12 | Only the `refused` bucket is retried | `quarantine.ts:229-233` | Retry re-runs the same ladder against the same state, so findings 1 to 6, 8, 9 are not healed by it. |
| 13 | Eviction: 128 per reason, insertion order | `quarantine.ts:127,147-164` | The `refused` bucket mixes recoverable (`NoGrant`) with permanent (`PolicyDenied`). 128 forged events evict a legitimate one awaiting its grant. Cursor stays below, so peers re-send if any still holds the bytes. |
| 14 | Nothing persists the quarantine | `quarantine.ts:134-139`; no `QuarantineStore` in `packages/storage` or `adapters/` | Restart empties it on every store. Survives only in peers' logs. |
| 15 | A parked event below an adopted coverage is orphaned | `coverage.ts:64-70,87-91`; `quarantine.ts:177-179`; `snapshot.ts:128-132` | After a snapshot install claims past a parked seq, the hole is reported covered. The event is invisible to peers and gone on restart. Row reflects the sender's verdict. |

## Part 3. Holdback and cursors

| # | Finding | Where | Consequence |
|---|---|---|---|
| 16 | A parked event does not skip later events, but a hole that never existed stalls an author forever | `holdback.ts:17-22,69-83`; `local-storage.ts:112-128` saves the head before the log | A quota failure on `saveLog` leaves the mark raised and the entry absent. The author's next write is numbered past a seq no peer ever receives. Every later event from that author buffers to `gapLimit` 512 then resync, forever, on every peer. |
| 17 | Cursor ahead of fold on scoped catch-up is intentional (D23) | `relay/catchup.ts:25-33,118`; `session.ts:130-144` | Computed from the scanned run, so consistent. No new order dependence. |

## Part 4. Compaction and snapshots

| # | Finding | Where | Consequence |
|---|---|---|---|
| 18 | After compaction the events are gone | `store.ts:82-86,137-153`; `storage/event-store.ts:150-176`; `compaction.ts:87-123`; relay `retention.ts:19-45`, `catchup.ts:100-103` | State is the only copy. A relay `retention` refusal closes the socket and the client does not request a snapshot (`session.ts:259-262` handles only `version`). |
| 19 | When bytes are lost everywhere | `compaction.ts:68-85,118-123` | Refuser forgotten by `forgetPeersAfter`, author compacts, refuser evicts or restarts. The event exists nowhere. Refuser rejoins from a snapshot carrying the sender's verdict. |
| 20 | A snapshot joiner inherits the sender's verdicts and bypasses the ladder | `snapshot.ts:104-135` (`mergeRecord`, no validation); `transport/join.ts:208-244` | Sender folded Mallory first; joiner installs Mallory's row; Alice's history then arrives and is refused. A history-folding peer disagrees forever. RFC-0025 concedes this. |
| 21 | Digest repair converges rows by join, laundering refusals | `digest.ts:159-172`; no production caller | If wired, rows converge to the union while quarantines and histories differ. A different definition of converged, not a fix. |
| 22 | Snapshot install persists rows before adopting coverage | `snapshot.ts:123` then `:128`; `boot.ts:53-55`; `kernel/strategy.ts:133-147` | A crash between the two replays `allSince(oldCoverage)` over rows whose `counter` cells already include those increments. LWW is idempotent; counters double-count. Not order-dependent, crash-dependent. No test covers counters here. |

## Part 5. Delete versus update

| # | Finding |
|---|---|
| 23 | The kernel is order-free (`apply.ts:33-76`, `record.ts:55-60`, `overlay.ts:48-59`). Across batches the policy rung breaks it: finding 2. |

## Part 6. Event stores and dropped bytes

| # | Finding | Where |
|---|---|---|
| 24 | Durability by store: memory (opt-in only), `localStorage` whole-log rewrite with head-before-log, SQL durable, DO SQLite, relay SQLite. Relay rooms verify, dedup, append, forward, never refuse on policy. | `store.ts:100-170`; `local-storage.ts:107-129`; `event-store.ts:104-110`; `relay/ingest.ts:37-46` |
| 25 | Paths that discard before the log: signature or decode failure (dropped, reported), own unsigned entry, already-stored id, holdback overflow (resync re-requests). None drops an admitted event after fold. | `bridge.ts:210-213`; `admit.ts:76-78`; `holdback.ts:40-43`; `fold.ts:63-89` |
| 26 | Propagation is verdict-dependent through device carriers | `engine.ts:369`; `interest.ts:160-168` | `eventsSince` reads the log; a parked event is not in it. A Bluetooth-only peer behind a carrier that refused never receives the event. Two peers behind different carriers receive different *sets*. |

## What the plan already decided, and left open

- **D04 / RFC-0014 §1.** Field-level LWW, tombstones, lattice joins. "Any order converges" is stated for the fold, not admission. Open: insert×insert, how long a revoked key's events stay accepted offline, whether quarantined events live in the store or a sidecar.
- **D13.** Additive-only schema; contiguous cursors are the prerequisite for parking; parked bytes verbatim; `unknownHandling` per mesh.
- **D22.** Rule: two peers with the same events park the same set. Not met across orders (1 to 9) or builds (10).
- **D24.** Governing principle: a verdict may never depend on something only one peer holds. Option B (devices author, authority corrects) deferred.
- **D15 / RFC-0015.** Ack-floor compaction; `forgetPeersAfter` has data-loss teeth. Open: signed checkpoint.
- **RFC-0019.** Snapshot join and vouching. Open: marking provisional state.
- **D32 (draft).** Signed refusal receipt, information-only, notes the quarantine is memory.
- **RFC-0024 §5.4, §5.5.** Stamp rule for removal, cursor rule for lost devices, rooms accept expired grants for seven days. None implemented in `author.ts` or `grant-registry.ts`.
- **RFC-0025.** B built. A needs `EventStore.remove`, a `(table, key)` event index, a snapshot boundary, shrink-aware fold notifications.
- **plan/api-gaps.md:52-70.** "A fold-time veto is divergence."

## Minimal mechanisms for an order-independent fold

Admission must become a pure function of the event, the stamp-ordered set of events touching the same key and the reserved rows that govern it, and a stamp-indexed view of the non-log inputs.

1. **Keep every verified event, forward every verified event.** The log holds admitted and refused events alike, with the verdict as a status beside the entry rather than a separate in-memory store. Peers receive the bytes regardless of this device's verdict. Closes 11, 13, 14, 15, 19, 26.
2. **RFC-0025 A.** Index stored and parked events by `(table, key)`, add `EventStore.remove` or a verdict flip, and on any late arrival (including a late `_policy`, `_revocations` or `_links` row for the partition) refold the affected keys from empty in stamp order, with fold notifications that can shrink a record. Closes 1, 2, 3, 5, 6, 8, 9.
3. **Stamp-indexed non-log inputs.** Judge grants at the event's stamp: carry grants as stamped history and stop deleting expired ones at boot (RFC-0024 §5.4, §5.5). Treat `ClockAhead` as a parking condition revisited by time, not by fold. Closes 4, 7.
4. **Deterministic partition.** Earliest stamp, not first arrival. Closes 6 with item 2.
5. **Snapshot boundary.** The voucher's verdicts stand and the authority is the only voucher. Once admission is deterministic the authority's verdicts equal a history-folder's, so 20 closes. D24-B corrections for keys the authority refused.
6. **Two durability bugs, independent of the above.** Persist adopted coverage in the same commit as snapshot rows (22). Append the `localStorage` log before raising its head (16). Request a snapshot on a relay `retention` refusal (18).

What no mechanism fixes: a write that never left the author's device before that device was lost. That is surfaced through custody (D27), not repaired.
