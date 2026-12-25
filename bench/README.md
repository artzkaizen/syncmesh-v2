# bench

Benchmarks that back the numbers quoted in the RFCs and decisions. `bun run bench` at the root runs
`storage`; `scale` is the gate `bun run ci` runs; add one script per benchmark here.

## scale (`src/scale/`) — the one that fails the build

Every other benchmark here **reports**. This one **refuses**: `bun run --cwd bench scale` exits
non-zero when a hot path stops holding the shape it declared.

It exists because the test suite cannot find these bugs. The suite runs on 120 seeded issues,
where an O(n) fold and an O(n²) fold cost the same; the bugs live at half a million rows. Every
scale problem this repo has had passed types, passed lint, passed review and passed all 60 tests.

**The assertion is on the curve, not the clock.** Each path is measured at three sizes, each 4×
the last, and the check is the _ratio_ between them — `constant` claims a per-call cost that does
not move as the data grows, `linear` claims it moves no faster than the data does. A ratio on one
machine in one run cancels the machine out, which is what an absolute budget in microseconds can
never do: it varies threefold across hardware, so it is either too loose to catch anything or too
tight for a busy runner, and either way it gets deleted. A `budget` is accepted _as well_, for the
other question — `counts` is allowed to be linear, but linear with no index behind it is linear
and far too slow. **The class catches the wrong algorithm; the budget catches the missing index.**

Each path carries a `because`: the sentence quoted back when it fails, so a regression reads as a
diagnosis rather than as two numbers that disagree.

Adding one is a `path({ name, growth, because, sizes, prepare, run, budget?, release? })` in
`src/scale/index.ts`. Put everything but the single call under test in `prepare`; a `run` that
returns a promise is timed to its settlement, and `release` closes what `prepare` opened.

### How it stays quiet on a shared runner

The gate flaked on CI (`engine · memory store lastSeq`, 0.01 → 0.03 µs read as 1.8×), and a gate
that cries wolf gets turned off. What changed (gaps U8):

- **Rounds are timed, not counted.** Each size's call count is doubled until a round lasts
  about 10 ms, so a timer read or one preemption is a small fraction of it. A three-call probe
  used to size a 10 ns call's rounds at a tenth of that.
- **Sizes are interleaved.** Seven rounds, each timing every size once, and the fastest kept per
  size: a burst of load lands on every size alike instead of on whichever was running.
- **A collection before every round.** Untimed, so a round over the largest fixture does not
  pay for collecting a heap that grows with the size — which reads exactly like growth.
- **A noise floor.** Ratios are taken over costs raised to 0.25 µs. Below that two sizes are the
  same cost as far as a loop can tell; the regressions this exists for are tens of µs.
- **The step and the whole curve.** A path fails its class only when its worst step and its
  first-to-last growth (against the claim compounded over the steps) both break it. One fast
  outlier at a middle size inflates the step after it and leaves the whole curve alone; a wrong
  algorithm breaks both.
- **A failure is walked again.** A path that fails is measured twice more from fresh fixtures and
  regresses only if every walk fails. A wrong algorithm fails every time; a noisy neighbour does
  not land on the same path three times running.

### Every path holds, and `bun run ci` runs the gate

Apple M-series, bun 1.4.4, fastest of five rounds — 2026-11-07. Before is `main` at `638eed6`; the
growth column is the two consecutive 4× ratios.

| path                                      | claim                     | before                          | after                         |
| ----------------------------------------- | ------------------------- | ------------------------------- | ----------------------------- |
| `kernel · applyChange`                    | constant in live rows     | 4.96 → 58.2 µs (**2.6×, 4.5×**) | 0.45 → 0.53 µs (1.2×, 1.0×)   |
| `kernel · mergeRecord` (snapshot, repair) | constant in live rows     | 3.17 → 34.0 µs (**3.5×, 3.1×**) | 0.37 → 0.37 µs (1.2×, 0.9×)   |
| `engine · memory store lastSeq`           | constant in log length    | 4.58 → 69.7 µs (**3.8×, 4.0×**) | 0.01 → 0.01 µs (1.0×, 1.1×)   |
| `wire · encodeCbor`                       | linear in bytes, ≤ 200 µs | **3,767 µs** at 256 KiB         | 37 µs at 256 KiB (3.3×, 4.2×) |
| `wire · sealPayload`                      | linear in bytes           | 3.7×, 3.6× — holds              | 3.4×, 3.9× — holds            |
| `kernel · mergeCells`                     | constant in columns       | 0.39 → 1.19 µs (**1.4×, 2.1×**) | 0.66 → 0.42 µs (0.7×, 1.0×)   |

Three more hot paths, added 2026-11-09 (gaps U8), same machine:

| path                                      | claim                              | measured                             |
| ----------------------------------------- | ---------------------------------- | ------------------------------------ |
| `engine · receive one event`              | constant in rows held, ≤ 1,000 µs  | 47 → 48 µs (1.0×, 1.1×)              |
| `wire · encodeEventCore (changes)`        | linear in changes, ≤ 5,000 µs      | 17 → 228 µs (3.5×, 3.7×)             |
| `relay · fan-out one event (subscribers)` | linear in subscribers, ≤ 10,000 µs | 628 → 1,146 µs at 1,024 (1.1×, 1.6×) |

The fan-out is timed from the author's frame to the last subscriber's send, over in-process
sockets: verifying the signature and appending to the log once are most of it, so the curve is
flat and the budget is the sharper claim. A room that scanned every client per subscriber went to
1.3 s at 1,024 and failed both.

What fixed them:

- **The fold** writes through `withEntry` (`packages/kernel/src/persistent-map.ts`), a persistent
  `ReadonlyMap` over one native `Map` per lineage: the newest version reads the `Map` directly,
  older versions are one-entry diffs that reroot onto it when read. `applyChange` and
  `mergeRecord` still return a new state and leave the input untouched, iteration order is still
  a `Map`'s, and a write costs one entry at each level — tables, rows, cells. A plain `Map` (a
  state loaded at boot) is copied once, on its first write.
- **The CBOR writer** fills one `Uint8Array` that doubles when full, and copies byte strings and
  text with `set` instead of spreading them. The bytes are the same; the conformance vectors say so.
- **The memory event store** keeps the highest sequence per author as it appends, so `lastSeq` —
  asked on every write — stops walking the log.

`engine · fold`, `installSnapshot` and repair all fold through `applyChange`/`mergeRecord`, so the
first two paths cover them. `tableDigests` and `stateSnapshot` scan the whole state, but once per
call rather than per change, which is their honest shape. The `localStorage` event store rewrites
its whole key per append — documented on the store, and bounded by compaction rather than here.

## scale-tenant (`src/scale-tenant/`): the ten-million-row tenant

`bun run --cwd bench scale-tenant -- --rows 10000000 --backend sqlite|pglite|postgres [--url …] [--budget-minutes 100]`

A Company OS-shaped tenant: `issues`, `messages`, `contacts`, `deals` and `activity`, 256 team
partitions and 16 authors. Each event is one team's burst of 10 changes, so ten million rows is a
million events. The run folds the tenant into an authority through `receiveBatch` with durable
stores and `atomic`. It reads the materialised tables back through plain SQL (point lookup, team
inbox page, board counts, pipeline sum; 30 samples, p50/p99). It reopens the authority from
persisted state. A device on 4 teams then joins over a filtered catch-up and adopts the scoped
coverage, as the relay session does. The tenant drifts by 1% while the device is offline, the
device catches up, and the run checks that device and authority digest the same over its teams.
The device is always SQLite; the authority is the backend under test. Signatures are not part of
these events: `join` measures verification.

The budget stops only the fold. A fold still running at the deadline is `abandoned` with the
rows it reached, and every later phase runs on what was loaded. The JSON in `.bench/` is
rewritten after every phase, with the phase in progress marked `running`, so a run the OOM
killer stops still says how far it got. It exits non-zero unless every phase is `ok` and every
invariant held. `bench/src/__tests__/scale-tenant.test.ts` runs it at 2,000 rows on SQLite and
PGlite on every push. The ladder up to 10M runs nightly (`.github/workflows/nightly.yml`).

### First runs: Apple M4 Pro, bun 1.4.4, 2026-11-07

**10 million rows does not hold today.** On SQLite the fold reached 795,000 rows (79,500 events)
in its 30-minute budget and was abandoned there. It started near 2,300 rows/s and was down to
about 170 rows/s by 250,000 rows, with RSS swinging between 1.5 and 3.6 GB. That run shared the
machine with test runs for its first stretch, so read the curve, not the absolute rate. The
uncontended 200k run below shows the same shape: 13,657 → 1,514 rows/s across its ten tenths.
That is the per-change cost growing with the live table: the `kernel · applyChange` row of the
scale table above, now visible end to end. A sibling fix owns it.

|                             | SQLite, 200,000 rows                   | PGlite on disk, 50,000 rows  |
| --------------------------- | -------------------------------------- | ---------------------------- |
| fold                        | 41.7 s; 13,657 → 1,514 rows/s by tenth | 32.2 s; 1,846 → 1,057 rows/s |
| peak RSS (fold / whole run) | 965 MB / 3.1 GB                        | 2.5 GB / 3.0 GB              |
| storage                     | 319 MB, 1,593 B/row                    | 68 MB, 1,370 B/row           |
| point lookup p50 / p99      | 0.24 / 2.2 ms                          | 0.11 / 0.74 ms               |
| team inbox page p50 / p99   | 7.5 / 121 ms                           | 1.7 / 4.9 ms                 |
| board counts p50 / p99      | 3.8 / 96 ms                            | 0.7 / 8.3 ms                 |
| boot from persisted state   | 3.4 s, all 200,000 rows in memory      | 5.9 s                        |
| join, 4 of 256 teams        | 1.2 s, 312 events                      | 1.5 s, 79 events             |
| catch-up after 1% drift     | 85 ms, 4 events                        | 23 ms, 2 events              |
| convergence                 | ✓                                      | ✓                            |

What the numbers say, besides the fold:

- **Memory is the whole replica.** Boot holds every row in the engine. At about 15 KB of peak
  RSS per row on SQLite, ten million rows would not fit in a CI runner's 16 GB even with the fold
  fixed.
- **The team-scoped SQL scans.** `tableDdl` constrains only the key (D20), so
  `WHERE _partition = ?` reads the whole table. The inbox p99 is 121 ms at 200k rows and grows
  linearly with the table. An index on `_partition` (and the app's own sort column) is the
  missing piece.
- **About 1.6 KB per row on SQLite.** The log keeps each event's core, the sidecar keeps every
  record and stamp, and the app's table keeps the row, so a row is stored about three times.

## one-copy (`src/one-copy/`): a server whose database is its only store

`SYNCMESH_PG_URL=postgres://… bun run --cwd bench one-copy` runs the two trials of
plan/api-redesign.md 15.1 that are measurements, on that Postgres server, each phase in its own
process and each database made for the run and dropped after it. It writes `.bench/one-copy.json`.
`-- --rows 10000,100000,1000000 --events 20000` are the defaults.

- **T4, memory after start.** `seed.ts` fills a database through the path a server takes rows by
  (signed events of ten rows, judged, stored and folded in batches, 100 organizations). `start.ts`
  then opens a server on it in a fresh process and reads resident memory before, after the start
  and after one more batch.
- **T5, throughput.** `throughput.ts` times what a room does with an arriving event, from the
  signed bytes to the commit its acknowledgement follows: the signature is checked, the event is
  handed to the room's log, and the server's engine judges it against the rows it reads for it,
  stores it and folds it in one transaction. No socket, and no reader to send it on to. Four
  devices an organization, each with 64 events in flight; inserts first, then an update of each
  row, whose rule reads the row.

### First run: Apple M4 Pro (14 cores, 24 GB), bun 1.5.0, PostgreSQL 17.11 on the same machine, `fsync` and `synchronous_commit` on, 2026-12-20

| rows      | events  | start  | resident before | after start | after one more batch | rows in memory |
| --------- | ------- | ------ | --------------- | ----------- | -------------------- | -------------- |
| 10,000    | 1,000   | 113 ms | 45.6 MB         | 50.5 MB     | 51.3 MB              | 0              |
| 100,000   | 10,000  | 140 ms | 45.5 MB         | 50.6 MB     | 51.0 MB              | 0              |
| 1,000,000 | 100,000 | 247 ms | 45.8 MB         | 50.9 MB     | 51.3 MB              | 0              |

| organizations | devices | inserts, events a second | updates, events a second |
| ------------- | ------- | ------------------------ | ------------------------ |
| 1             | 4       | 1,757                    | 1,616                    |
| 100           | 400     | 1,569                    | 1,498                    |

20,000 events a phase, none refused. One run on one machine with the database beside the
process: read it as that, and not as what a server on another machine does. Where the time goes
inside a transaction has not been profiled.

### Document trial on 2026-12-21

The same machine and database settings ran the startup trial twice per size. The second
table has one document per row. Each fresh process opened the server, stored one more
batch and, for the document table, read a checkpoint by key. Both tables held zero
application rows in memory at startup.

| Rows      | Plain startup | Plain RSS | Document startup | Document RSS | One checkpoint |
| --------- | ------------- | --------- | ---------------- | ------------ | -------------- |
| 10,000    | 105 ms        | 53.2 MiB  | 114 ms           | 53.0 MiB     | 21 ms          |
| 100,000   | 139 ms        | 52.8 MiB  | 126 ms           | 51.9 MiB     | 15 ms          |
| 1,000,000 | 228 ms        | 53.2 MiB  | 204 ms           | 53.8 MiB     | 14 ms          |

The original post-start edit reused the first operation number. The measured 39-byte
snapshot therefore held only one word. The startup readings precede that edit and remain
valid. The benchmark now generates consecutive operations and checks that both words are
in the snapshot. The table records the original run. A separate 10,000-document check
with Bun 1.4.5 on PostgreSQL 17.11 produced an 82-byte snapshot and read both words.

The throughput phase accepted all 20,000 inserts and 20,000 updates in each configuration.
The window was 64 per device. With 400 devices the queue kept throughput high while median
latency exceeded six seconds.

| Organizations | Inserts/s | Updates/s | Insert p50 | Update p50 |
| ------------- | --------- | --------- | ---------- | ---------- |
| 1             | 1,682     | 1,578     | 136 ms     | 146.2 ms   |
| 100           | 1,520     | 1,442     | 6,504.4 ms | 6,766.1 ms |

### Throughput with per-room counters

On 2026-12-21 the same machine ran the throughput phase with the database trigger that
counts committed events for each room. Bun 1.4.5 and PostgreSQL 17.11 ran locally with
`fsync` and `synchronous_commit` on. Each device kept up to 64 events in flight.
Both configurations accepted all 20,000 inserts and all 20,000 updates.

| Organizations | Devices | Inserts/s | Updates/s | Insert p50 | Update p50 |
| ------------- | ------- | --------- | --------- | ---------- | ---------- |
| 1             | 4       | 1,713     | 1,615     | 133.7 ms   | 142.9 ms   |
| 100           | 400     | 1,563     | 1,463     | 6,279.9 ms | 6,684.6 ms |

With 400 devices the 99th percentile reached 10.37 seconds for inserts and 9.83 seconds
for updates. This trial measures the time from submitting signed bytes to a committed
write. It excludes socket delivery and fan-out. The earlier run used a different Bun
version, so the two runs cannot isolate the cost of the trigger.

### Throughput with every write checked against its run

On 2026-12-22 the throughput phase ran six times on the same machine with Bun 1.5.0 and PostgreSQL
17.11, three with the check of D55 in every write's transaction and three without it
(`BENCH_UNCHECKED=1`), in turns. The check is one more statement a transaction. Means of the three:

| Organizations | Check   | Inserts/s | Updates/s | Insert p50 | Update p50 |
| ------------- | ------- | --------- | --------- | ---------- | ---------- |
| 1             | without | 1,690     | 1,594     | 135.4 ms   | 144.9 ms   |
| 1             | with    | 1,635     | 1,521     | 140.0 ms   | 152.2 ms   |
| 100           | without | 1,491     | 1,408     | 6,622.9 ms | 6,947.0 ms |
| 100           | with    | 1,429     | 1,385     | 6,945.6 ms | 7,058.2 ms |

That is 2 to 5% fewer events a second. Runs of one kind differ by up to 10% from each other, so read
it as small and not as a figure. Nothing was refused. The database was beside the process: with a
network between them one more round trip costs what that network's does.

## storage (`src/storage.ts`)

Apple M4 Pro, bun 1.4.0, `bun:sqlite` on disk with WAL and `synchronous = NORMAL` — 2026-08-25.

| benchmark                                                         | avg            |
| ----------------------------------------------------------------- | -------------- |
| append 1,000 events — `append()`, one call per event              | 35.0 ms        |
| append 1,000 events — `appendBatch()`, one transaction            | 12.9 ms (2.7×) |
| boot, 20,000 events behind 5,000 live rows — refold the whole log | 469 ms         |
| boot, 20,000 events behind 5,000 live rows — open persisted state | 79 ms (5.9×)   |

RFC-0004's 450–650× for batching was measured with the default journal mode, where every implicit
transaction pays an fsync; WAL + `NORMAL` already removes that, and what is left is statement
overhead. The boot gap is the one that matters: refold is O(events) for the life of the app, open
is O(live rows).
