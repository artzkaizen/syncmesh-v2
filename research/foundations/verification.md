# Verification of protected workspaces and live reads

Base revision `6e638173` with the changes in this worktree. The Vite+ shim used for the measurements reports Bun 1.4.0 on macOS arm64 with PostgreSQL 18.6. A separate user installation reports Bun 1.4.5. The 22 native and workspace tests also passed with that binary. Check the selected binary with `which bun` and `bun --version`. All data was synthetic. The benchmark entry points check the resolved package paths against this checkout. The source condition loads workspace TypeScript, including the local client harness. The repository test run also exercised built packages. No sibling repository is a dependency.

## Reproduction and safety checks

First ran the four unsealed modes on the starting revision with local imports. The raw readers retained the earlier row after the signed withdrawal. The ordinary relay delivered a later edit. The ports of the host-side controls isolated the effects of masking, disconnect and a separate notice. The permanent [native test](../../bench/src/foundations/native.test.ts) exercises the new APIs and keeps those controls.

| Mode | Device learns cutoff | Protected reads | Later edit reaches device | Raw row after reopening |
| --- | --- | --- | --- | --- |
| Control | Data channel | Raw reads stay open | Yes | after |
| Session only | Data channel | Locked | No, dedicated transport removed | active |
| Relay only | No | Raw reads stay open | No | active |
| Combined | Separate signed notice | Locked | No | active |

The native fixture uses real file-backed SQLite stores, loopback WebSockets, and two relay hosts in the combined case. Both hosts consult the same authority in one Bun process. The adversarial control ignores the close reason and keeps trying. A separate cooperating client receives a policy close, stops redial, locks and uses a loopback HTTP route to recover the encrypted, signed withdrawal. That test compacts the log, restarts the authority, advances the device clock past its authority grant, discards the first successful HTTP answer and refreshes the validating credential. A follow-up exchange forces the archive read to fail once. The endpoint returns 503, the client retries with a fresh request and the duplicate notice causes no second fold. Captured GETs are rejected after consumption, handler replacement and expiry. The combined case explicitly reissues and verifies catch-up after reconnect. Bad proofs, proof reuse, signature tampering, an unrelated device, another partition, a business event, duplicates, older notices, grant replay, late reads, idle expiry, explicit reissue and another removal are covered. The HTTP fixture uses a single known target and no TLS. Production routing, fleet replication, encrypted volumes and OS keystores require host integration.

A [separate fleet test](../../bench/src/foundations/fleet.ts) runs two Bun relay processes with independent logs and a third process that makes the authority decision. An atomically replaced file in a private temporary directory carries a short-lived decision. The test joins both hosts over authenticated WebSockets, checks both disconnect and deny reconnect, kills and restarts one relay, checks denial again, explicitly readmits the device and then removes the decision file. Both hosts fail closed. This models trusted decision delivery on one machine. It does not test a distributed consensus service or a production network partition.

Other checks cover queued relay output, an outstanding blob response and presence, a resumed socket, authority failure, encrypted catch-up and live traffic, SQL results already in flight, grants, retries, membership, policy changes, actor isolation, rollback, repeated keys, moves, deletion, missing keys and shared references. A separate three-worker experiment sequentially reopens the same SQLite store, tests an offline edit, invalidates a delayed reply and verifies that a persisted revocation blocks the next generation. Protected document tests use both the operation-log adapter and real Loro. They check the signed log and outbound hub, then restore pending updates locally after manual, native and external locks, including races with flush and close. A Chromium worker with SQLite on OPFS blocks its event loop past the permission deadline and checks the snapshot before timers run. This simulates delayed timers, not an operating-system suspend. The hosted relay tests drive Durable Object eviction and Rivet withdrawal and restart with the adapter test harnesses. They assert the close reason and verify that the denied edit stays out of both another reader and a fresh joiner’s history. They do not deploy either platform. The local protection tests use a test secret store and inspect database values, including the still-readable unprotected row.

A separate WebSocket test pairs the Rust Tokio driver with a TypeScript relay and peer under Bun. Both directions exchange edits with ordinary v3 links and with a v4 link using a TypeScript issuer’s wrapped epoch key. The Rust room test checks that the log remains opaque, that a keyless reader cannot acknowledge a page, and that SQLite can reopen signed content with the provisioned history. The tests use the shared join and sealing vectors. The workspace regressions also cover a device two seconds behind its issuer, excessive skew, renewal, a cutoff that arrives after a later reissue, independent lock causes, failed initialization and a membership table in another partition. A recovering relay authority first lacks a decision and then throws before granting access. The client retries without invoking notice recovery.

## External SQL permission test

[External control](../../bench/src/foundations/external.ts) uses a real restricted PostgreSQL role and a separate writer. A test driver sends application SELECTs to that role. The RLS predicate denies missing actor settings and a wrong partition. A separate [compiler regression test](../../adapters/postgres/src/__tests__/rls.test.ts) runs the generated policy with a required owner, negated nullable comparison, transaction-local scope and missing settings on PGlite. Unrestricted policies can still admit anonymous reads. Require positive authorization in protected policies. For each of 100 teams per reader, fresh restricted SQL and both live readers are compared with an independent authorized join. Eight concurrent updates, reassignment, deletion, external ACL removal, a terminated reader, two offline updates and a missed wakeup are exercised.

With an out-of-band ACL edit, both caches retained the old result while fresh SQL returned no row. Invalidation masked the caches. Rebinding and loading the durable version restored the authorized view. The harness forces an immediate PostgreSQL restart and starts a second Bun process. Version 3 survives, the log reopens with 13 events, and the next update makes 14. This control explicitly invokes invalidation. It measures neither native revocation delivery nor a production notification service.

## Matched performance

The [protected scale trial](../../bench/src/foundations/scale.ts) uses one partition, a signed editor grant, a restricted read rule, a single Bun process and a PostgreSQL connection. All subscriptions are distinct ordered queue queries. These are subscriptions in one process. There is one row per queue at startup, with an index on team and ID. Both readers use the workspace guard. The separate external SQL control uses a restricted database login.

Each run starts from an empty database. A fixed clock, identity and schedule make the signed events reproducible. The harness signs and verifies each outbound event. It compares SHA-256 across modes after seeding, four warmups and 32 measured edits, then again after moving one row, deleting another and making two concurrent writes. The final signed revocation is counted separately from those digests. Every measured edit includes a read barrier and is followed by a check of every snapshot outside the latency timer. Each mixed step compares all snapshots against fresh, scoped SQL. Revocation must mask every view in both modes.

The table reports two trials in run order. Each p50 and p95 is over 32 status updates. The p95 is the 31st ordered sample (nearest rank). Mixed times include SQL comparisons. Revocation includes synchronous disposal. Release times in the raw data measure idempotent release afterwards. Differences between runs, particularly the stock tail at 10,000, warrant caution about absolute times.

| Views | Mode | SQL probes | p50 ms | p95 ms | Mixed ms | Revoke ms |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | stock | 3,200 | 29.37 / 25.26 | 40.08 / 29.03 | 149.92 / 96.98 | 3.43 / 3.70 |
| 100 | selective | 32 | 3.10 / 2.84 | 5.16 / 4.23 | 16.75 / 14.38 | 2.76 / 2.86 |
| 1,000 | stock | 32,000 | 251.94 / 249.87 | 270.86 / 324.49 | 1,037.32 / 1,261.58 | 4.11 / 4.51 |
| 1,000 | selective | 32 | 2.47 / 3.21 | 4.63 / 6.54 | 15.08 / 23.73 | 3.29 / 4.62 |
| 10,000 | stock | 320,000 | 2,653.46 / 2,733.07 | 5,549.69 / 7,720.59 | 10,248.59 / 20,856.45 | 15.05 / 17.04 |
| 10,000 | selective | 32 | 2.79 / 3.48 | 5.34 / 6.65 | 72.48 / 78.83 | 14.91 / 18.02 |

[Two protected trials with CPU, memory, startup, release and hashes](authorized.jsonl). CPU is process time per edit including verification and snapshot checks. PostgreSQL CPU comes from the connection backend alone, sampled by `ps` with coarse resolution. RSS is an end sample in MiB. Startup covers subscribing and awaiting initial answers. [Earlier unguarded measurements](postgres.jsonl) isolate routing and predate the protected benchmark.

Both signed digests match across all four runs for each size. A [separate run including restart](reopen.jsonl) restarts PostgreSQL immediately after the paired trials. Fresh Bun processes verify the persisted withdrawal, try the old grant, explicitly readmit with a later issue time, and compare every reopened subscription with fresh scoped SQL. They disconnect the SQL connection and explicitly lock, then verify every snapshot is masked. Reopening 10,000 views including the full comparison took 3.16 seconds stock and 3.30 seconds selective. This test exercises host-triggered lock after disconnect. A lost SQL connection alone does not revoke a signed grant.

The [fourth run after the review fixes](revalidation.jsonl) checked the updated workspace API, clock and invalidation logic. It repeated the full scale, restart and external ACL sequence. For 100, 1,000 and 10,000 subscriptions the ordinary reader made 3,200, 32,000 and 320,000 probes. The selective reader made 32 in each case. At 10,000 subscriptions, ordinary p50 and p95 were 2,523.27 and 3,407.20 ms. Selective p50 and p95 were 4.15 and 6.54 ms. Other validation tasks ran on the machine during this check. Use the paired trials above for timing comparisons.

The [post-schema validation run](schema-validation.jsonl) used PostgreSQL 17.11 and checked the authorization path again
after the peer cutoff, grant renewal and table identity changes. All six signed-stream and mixed
workload digests matched the earlier trials. The 100, 1,000 and 10,000 subscription pairs made
3,200, 32,000 and 320,000 ordinary SQL probes versus 32 selective probes at each size. Both
modes passed restart, and the separate external ACL phase passed before and after restart.
This run overlapped other local checks, so its timings include competing work. The separate
[qualified-table test](../../bench/src/foundations/schemas.ts) exercises two schemas at small
scale. The timing trial still uses one flat table.

### Cost of the session guard

The [SQLite guard trial](../../bench/src/foundations/guard.ts) compares the same scoped selective queries with and without a protected session. Each sample reads 10,000 cached answers across the named subscriptions. Times are divided by the number of calls. One native revocation per mode measures the SQLite mutation plus any synchronous teardown. The protected session releases its references during revocation. A raw scoped view remains readable. These numbers include neither a transport nor a host ACL lookup.

| Views | Raw p50 / p95 ns per read | Protected p50 / p95 ns per read | Raw / protected revocation ms |
| ---: | ---: | ---: | ---: |
| 100 | 11 / 12 | 1850 / 1961 | 2.27 / 1.77 |
| 1,000 | 9 / 22 | 2180 / 2343 | 1.52 / 2.68 |
| 10,000 | 17 / 20 | 2326 / 2733 | 1.64 / 14.67 |

[Raw guard results including setup and cleanup](guard.jsonl)

These costs cover cached snapshots only. In a separate exploratory review with 1,000 SQLite views, ordinary refresh p50 rose from 33.0 to 41.3 ms with the guard. The reviewer found no measurable difference for selective refresh. That single comparison is outside the recorded benchmark trials.

## Reproduction commands

Run from the repository root with Vite+, Bun, Node and local PostgreSQL tools available. The PostgreSQL script creates and removes its own temporary cluster. The served-read suite uses a randomly selected password-protected loopback port. Other runs use a private Unix socket. The optional served-read setup also uses Python 3 and OpenSSL.

```sh
vp install
export PLAYWRIGHT_BROWSERS_PATH="$PWD/node_modules/.mesh-playwright"
(cd adapters/browser && vp exec playwright install chromium --only-shell)
vp run -r build
vp check
vp test
vp run -r typecheck
vp run ci

bun --conditions=@syncmesh/source test bench/src/foundations/native.test.ts
bun --conditions=@syncmesh/source test packages/client/src/__tests__/{workspace,documents,local-protection}.test.ts
bun --conditions=@syncmesh/source test packages/drizzle/src/__tests__/window.test.ts
bun --conditions=@syncmesh/source test adapters/{cloudflare-do,rivet}/src/__tests__/host.test.ts
bun --conditions=@syncmesh/source test packages/relay/src/__tests__/{cursors,secure}.test.ts
bun --conditions=@syncmesh/source test examples/src/__tests__/workspace.test.ts
bun --conditions=@syncmesh/source test conformance/src/__tests__/relay-vectors.test.ts
cargo test -p syncmesh-core --test frame_vectors
cargo test -p syncmesh-core --lib typescript_key_wrap_and_sealed_core_are_byte_identical
cargo test -p syncmesh-client --features sqlite,tokio --test relay_link --test interop
bun run --cwd examples workspace
bun --conditions=@syncmesh/source bench/src/foundations/fleet.ts
bun --conditions=@syncmesh/source bench/src/foundations/handover.ts
bun --conditions=@syncmesh/source bench/src/foundations/guard.ts
export PATH=/opt/homebrew/opt/postgresql@18/bin:$PATH
TRIALS=2 sh bench/src/foundations/postgres.sh
sh bench/src/foundations/postgres.sh 100
sh bench/src/foundations/postgres.sh schemas
sh bench/src/foundations/postgres.sh contracts
sh bench/src/foundations/postgres.sh served
```

The Vite+ built-in `vp test` runs Vitest. It failed during collection in 441 files because the runner could not import `bun:test` or `bun:sqlite`. No test bodies ran with that command. The project CI script uses the package-specific test runners, including Bun and Cargo. The final `vp run ci` exited successfully, including packaged Node and Bun consumer checks and all nine scale checks. The recursive typecheck also passed. A separate source run of the 11 focused test files passed 140 tests with 513 assertions. After tightening late-cutoff and notice handling, the 100-view PostgreSQL trial, restart, external ACL, two-process relay and three-worker handover checks passed again. The extra real database runs passed 288 PostgreSQL adapter tests and 71 served-read tests. `vp check` reported 98 warnings and zero errors.
