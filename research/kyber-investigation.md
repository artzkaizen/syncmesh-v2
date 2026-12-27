# Kyber — what it is, what we can take, and whether it can be our backend

Read and run on 2026-12-17 against syncmesh at `b85a13c3` (branch `api-surface-d26`).

| | |
|---|---|
| Repo | https://github.com/reylosql/kyber — "Live queries for Postgres" |
| Commit read | `373b1bc1` (`v0.2.0` + 12 commits) |
| Clone | `/tmp/kyber-study/kyber` (shallow, 50 commits) |
| Versions | extension 0.2.0 · `kybersql` 0.2.0 · Python client 0.1.0 · Rust proxy 0.1.0 |
| Licence | MIT throughout, © 2026 Colin McDonnell (the author of Zod) |
| Size | 56K lines of C and headers in `extension/src` (one file, `worker.c`, is 20K), 9.8K lines of TypeScript driver, a 3.9K-line optional Postgres core patch |
| Run | `ghcr.io/reylosql/kyber:18` (Postgres 18.7), driven from Bun 1.4.5 with plain postgres.js |

How each claim below was established is marked: **[ran]** I ran it against the container,
**[code]** read from source at the commit above, **[docs]** the project's own statement,
**[gh]** GitHub's API on the day.

---

## The answer

**Kyber cannot be syncmesh's backend, and it cannot be the Postgres `ChangeSource`.** It is a
different product from a different category: server-side live *query results* over a trusted
connection, with no log, no resume, no client, no offline. Its own docs send people who want what
we build to "a sync engine, such as Zero or Electric" **[docs]**.

**It overlaps us in exactly one lane** — a Postgres authority pushing live results to clients that
hold no store (E27, and §12 of `backend-complete.md`). There it is a credible engine, behind a
port, on self-hosted Postgres only. Not now: its first release was three days ago.

**The most valuable thing this investigation found is in our code, not theirs.** `rlsDdl()` wraps
every comparison in `COALESCE(…, FALSE)`. That stops Postgres from using an index for the policy,
so a principal's read scans the whole table: 34.9 ms against 0.099 ms on 200,000 rows **[ran]**.
It is also the one thing that would make Kyber useless on our tables. Details in §5.1.

**Seven ideas are worth lifting**, ranked in §5. None needs the extension.

---

## 1 · What Kyber is

A Postgres extension. `kyber.subscribe(channel, sql, params, settings, as_role)` registers any
single `SELECT`. One background worker per database then:

1. decodes the WAL in-process on a **temporary** logical slot;
2. matches each committed row change against every live query's **read set** — the index ranges,
   filter conditions and row keys the query's last run actually touched, captured by executor
   hooks;
3. re-runs the matched queries as the subscriber's role (so row-level security applies), or
   *probes* only the changed keys and merges;
4. diffs against a 16-byte hash per result row and queues **positional edits** in shared memory;
5. hands them to whoever is blocked in `kyber.next(channel, after, wait_ms, epoch)`.

Nothing runs outside Postgres. The client is any Postgres driver. The app server is expected to
hold the subscriptions and forward results to browsers over its own transport: "Kyber stops at the
server … no browser client, no auth layer, and no API framework" (`docs/design.md:1372`).

---

## 2 · What I ran

A syncmesh-shaped database: a `jobs` table as `tableDdl()` creates it (with `_partition`), the
capture trigger as `captureDdl()` creates it, the `_syncmesh_read` policy as `rlsDdl()` creates
it, and `_syncmesh_events` as `POSTGRES_MIGRATIONS` creates it. The client was ~40 lines over
postgres.js's `unsafe(…).values()` — the same call our `PostgresClient` interface has — plus one
dedicated connection for `kyber.next`.

| # | Question | Result |
|---|---|---|
| 1 | Does the raw protocol work on **Bun** with plain postgres.js? | Yes. No `kybersql` needed. |
| 2 | Do our RLS policies filter a live query, given our GUCs? | Yes. Passing `syncmesh.account / role / partition` as `settings` with `as_role => 'app'` returns exactly that principal's rows. |
| 3 | What does a change look like? | `{"edits":[["r",3],["r",0],["a",2,["job_5_3","assigned","title 3"]],["a",9,[…]]],"txids":["793"],"n":2,"digest":"10:e0a5…"}` — indexes into the result array. **No table, no key, no operation.** An `UPDATE` is a remove plus an add. Values are Postgres text. |
| 4 | Does our capture trigger still work alongside it? | Yes. An armed fold-style `UPSERT` was captured into `_syncmesh_changes` and delivered as an edit. |
| 5 | A row reassigned to another account? | It leaves the first principal's result as `["r",3]`. RLS move-outs work. |
| 6 | **Is invalidation precise under our policy?** 200 principals, one statement, 20 writes to one principal's row. | **No.** 4,000 probes — every write wakes all 200 queries. `coarse = 200`. |
| 7 | Same, with the policy written without `COALESCE`? | 20 probes — one per write. `coarse = 0`. See §5.1. |
| 8 | A live "frontier" over the event log: `select peer, max(seq) … where partition = $1 group by peer`. | 50 appends → 50 maintained deltas, 0 re-runs. Commit to delivered, round trip from Bun: **p50 1.06 ms, p95 1.67 ms**. An append in another room cost the worker nothing. |
| 9 | A reader that stops for 70 s while two writes land? | It gets `{"epoch":0}`, must resubscribe, and receives a **whole new result**. The two changes are never delivered as changes. |
| 10 | What is refused? | `now()` in a query, two statements, a write, a catalog read — each with a sentence saying why. |
| 11 | Is the slot really temporary? | `kyber_worker_5 temp=true`. Idle cost of the container: 41 MB, 0.15 % CPU. |

Scripts are in `/tmp/kyber-study/spike/` (`setup.sql`, `spike.ts`, `variants.sql`,
`variants.ts`, `explain.sql`). The two policy forms are reproduced in the appendix.

---

## 3 · Two models, side by side

| | Kyber | syncmesh |
|---|---|---|
| Truth lives | in one Postgres | in each peer's signed event log |
| Unit pushed | a **query result**, as positional edits | **events**; or rows by table and key (RFC-0018 tier 3) |
| A client holds | whatever the app server sends it | a full replica it can write to |
| After a gap | state reset: whole result again **[ran]** | cursor catch-up from where it stopped |
| Durable subscription state | none — worker memory only **[code]** | cursors, floors, the log |
| Offline writes | none | first-class |
| Trust | the app server is trusted; setting values are not authenticated **[code]** | end-to-end signatures; a relay cannot forge |
| Permissions | Postgres roles and RLS | policy AST, evaluated on every peer, compiled to RLS on the authority |
| Transport to devices | yours to build | WebSocket, BLE, Wi-Fi Aware |
| Runs on | self-hosted Postgres 14–19 with a C extension | SQLite on devices; SQLite, Postgres or a Durable Object on the server |

This is the same position RFC-0020 found Iris in: it solves *"my Postgres app should feel live"*,
we solve *"these devices should agree without a server"*. The overlap is the authority's read
path and nothing else.

---

## 4 · Scenarios, played out

### S1 · Kyber as the backend — **no**

What it would mean: devices call an app server, the server watches SQL, Kyber pushes results.
What that deletes:

- **Offline writes and the log.** There is nowhere for a write to live but Postgres.
- **Resume.** A phone in a tunnel for 70 seconds comes back to whole results for every query
  (run 9). On a relay that is wasteful; over BLE it is the opposite of what RFC-0015 budgets for.
- **Peer-to-peer.** Kyber ends at the server process.
- **Signatures.** Identity becomes a setting the app server asserts.
- **Three of our four hosts.** No SQLite authority (`rounds-web` today), no Durable Object, no
  managed Postgres — RDS, Aurora, Cloud SQL, Supabase, Neon and PlanetScale cannot install it
  **[docs]**.

Everything that makes syncmesh syncmesh is in that list.

### S2 · Kyber as the Postgres `ChangeSource` (E20's unbuilt half) — **no**

The port needs `begin → insert | update | delete (table, key, row) → commit(watermark)`,
resumable after a watermark, acked when durable. Kyber offers none of the four:

| The port needs | Kyber gives |
|---|---|
| Which base row changed | Positions in a result array. Row keys never leave the worker (`kyber.h:543`) **[code]** |
| One message per transaction | One body can fold many commits (throttle, share cooldown, pass gap). `txids` lists only commits that hit the read set and were visible to that run **[code]** |
| A watermark per commit | No LSN on a body. `seq` is a process counter that resets on restart **[code]** |
| Resume after a watermark | Temporary slot, subscriptions in worker memory, state reset on any gap **[ran]** |

The source to build is still what `source.ts` says: a durable slot and a `pgoutput` decoder.
Kyber's code is the best catalogue I have seen of what that build will hit:

- **Decoded before visible.** A commit's WAL record is written before the transaction leaves the
  proc array, so a decoder can see a commit that a snapshot taken a moment later cannot
  (`docs/design.md` "Visibility order versus WAL order"). Our backfill reads a table at a captured
  watermark; this is the hole between the two.
- **The snapshot-builder gap under DDL** (Postgres commitfest 5029): catalog commits during slot
  creation are missing from early historic snapshots. They measured stale deletes and decoder
  errors from it and work around it in the plugin.
- **`wal_level = logical` costs WAL per update by row width**: +15 % beside a 10-byte text
  column, +577 % beside a 1,000-byte one **[docs, measured]**.
- **Old rows need `REPLICA IDENTITY`**; a key column changed outside the identity logs no old key.
- **Set `max_slot_wal_keep_size`**, and stream large transactions rather than replaying at commit.

### S3 · Live queries on a Postgres authority — **fits; not needed yet**

Today `createLive(engine)` re-runs a Drizzle query when `engine.onFoldBatch` names a table it
reads. That is correct and simple. Its three limits on a Postgres authority:

1. **Table-level.** A write to `jobs` re-runs every live query on `jobs`, for every principal.
2. **One process.** A fold in another authority process, a CDC-backed table, or a private table
   written by ordinary app code never invalidates.
3. **The diff is ours**, in JavaScript, over whole results.

Kyber answers all three: row-precise matching, cross-process by construction, diff done in the
server. Our RLS already works under it (run 2). The costs are the extension, a dedicated listener
connection, text-typed values that must be mapped back through Drizzle, and no PGlite in tests.

There is a cheaper ladder, and each rung stands alone:

1. Fix the policy form (§5.1). Free, and needed either way.
2. For limit 2, `NOTIFY` the written tables from the writer at commit. Cross-process table-level
   invalidation with no extension.
3. Only if a measured workload — many principals, one hot table — still costs too much, put
   Kyber behind the `Live<T>` seam as a second producer.

### S4 · The thin client (E27) — **the real overlap**

E27 wants a device with no store, a server maintaining its queries, and row patches. Its first
open task is whether a relay that executes something is acceptable. Kyber suggests a cleaner
answer to that question than the epic currently has:

- **Put the engine on the authority, not the relay.** The authority already holds keys, a
  database, projected tables and compiled read rules. A thin client attaches to the authority's
  door (`createHandler`), and the relay stays a process that "interprets nothing". The threat-model
  worry in E27 goes away.
- **The query never crosses the wire.** D26 puts Drizzle inside procedure handlers. A live
  procedure is a server-defined statement plus validated input — exactly Kyber's shape of one
  statement, many parameter sets, many identities (one shared plan; a "family" runs up to 256 of
  them on one executor) **[code]**.
- **E24's "versioned row patches" task is Kyber's wire, already designed and tested**: an
  `epoch` for lineage, a per-subscription `n` that must be previous + 1, a rolling digest, and
  resubscribe-on-any-mismatch. Take that shape whether or not the extension is ever installed
  (§5.2).

What does not carry over: RFC-0020 §4 chose refcounted `put`/`del` by table and key, so a row
shared by six queries is sent once. Kyber sends it inside six results. If Kyber fed a thin
client, the authority would re-normalise by primary key before our wire — which means every live
statement must select its key.

Where it cannot work: an authority on SQLite or in a Durable Object. So Kyber can only ever be
*one* engine behind the E27 seam, with re-run-and-diff as the portable one.

### S5 · Fleet fan-out without Redis (D09-B) — **take the idea, not the extension**

`fanout.ts` is honest about its weakness: a frame Redis drops is never re-requested, and two
instances hold different logs until a device roams. That is a property of forwarding *messages*.

Run 8 is the alternative: relays share one Postgres room log, and each watches the room's
**frontier** — `peer → max(seq)`. A frontier is state. A missed notification is repaired by the
next one, because the next one still says where the log is. It cost ~1 ms and nothing for other
rooms.

But this is a redesign of shape B (today "nothing shares storage"), and Kyber is only one of three
ways to carry a frontier. `NOTIFY` with `(room, peer, seq)`, backed by a slow poll of `max(seq)`,
gives the same self-healing with no extension. Worth a decision file of its own if shape B's
weakness ever bites; not worth an extension dependency.

### S6 · `rounds-web` — nothing today

Its server holds the partition in SQLite, so Kyber does not apply. Its README says `httpApi` has
no live query "deliberately … a subscription here would promise a freshness it cannot keep". S4 is
what would let it keep that promise, on any authority, with or without Kyber.

### S7 · Presence — nothing

Kyber's presence is unlogged tables, tracking triggers and rows that cascade away when a
connection's lease lapses. D16's signed ephemeral tier, conflated at every hop, already covers
this and works off-server.

### S8 · The medical platform — a closer fit than syncmesh, with one blocker

That design is Postgres as the only record with a separate live layer and no sync engine. That is
Kyber's home ground. The blocker is hosting: it needs a self-managed Postgres, which is a real
constraint for a regulated German deployment. Out of scope here; noted because "make it our
backend" is a more natural sentence about that project than this one.

---

## 5 · What to take

Ranked by value over cost. Only 5.1 changes existing behaviour.

### 5.1 · Fix `rlsDdl()`'s predicate form — independent of Kyber

`leaf()` in `packages/storage/src/rls.ts` wraps every comparison:

```sql
COALESCE(assignee = NULLIF(current_setting('syncmesh.account', TRUE), ''), FALSE)
```

Two consequences, both measured:

| | Current form | Bare equality on a hoisted sub-select |
|---|---|---|
| Plain Postgres, one principal's 10 rows out of 200,000 | **34.9 ms** — 201,990 rows removed by filter; the `assignee` index cannot be used | **0.099 ms** — bitmap index scan on `assignee` |
| Under Kyber, 20 writes to one of 200 principals | 4,000 probes, 61 ms of worker time, every query "coarse" | 20 probes, 4.4 ms |

`COALESCE` exists so a `NULL` cell reads as "rule not satisfied" and a `NOT` above it cannot flip
SQL's unknown into true. That only matters **under a `not`**. In a `USING` clause reached through
`AND`/`OR` alone, `NULL` already excludes the row. So the compiler can emit the bare comparison
unless a `not` is an ancestor, and keep `COALESCE` where one is.

Variants tested under Kyber:

| Form | Precise? |
|---|---|
| `COALESCE(col = NULLIF(current_setting(…), ''), FALSE)` — today | no |
| `COALESCE(col = (select NULLIF(current_setting(…), '')), FALSE)` | no — the wrapper is the cause |
| `col = (select NULLIF(current_setting(…), ''))` | yes |
| `col = NULLIF(current_setting(…), '')` | yes |
| `((select …) IS NULL OR "_partition" = (select …))` — the unpinned-partition form | yes |

Hoisting the setting into `(select …)` is the form to prefer: Postgres evaluates it once per
statement as an InitPlan instead of once per row, which is the standard advice for RLS on
`auth.uid()` for the same reason. `claimHas`, `claimEquals` and `role` deserve the same look; I
tested only `owner` and the partition pin.

### 5.2 · A versioned patch stream — E24's open task

Take the four rules whole (`docs/protocol.md`, `kybersql/src/live.ts`):

- `epoch`: a lineage. A new one means "everything you hold is void; resubscribe".
- `n`: per subscription, starts at 1 with a whole result, each edit is previous + 1. A gap or a
  repeat is not repaired, it triggers a resubscribe.
- **A rolling digest** on every body: `count:xor:first:last`, each a 64-bit FNV-1a over length-
  prefixed UTF-8 cells with a distinct `NULL` marker. Updated incrementally from the rows added
  and removed. It is a tripwire for a misapplied patch, not an integrity check — it is blind to
  interior swaps. `kybersql/src/digest.ts` is 199 lines, no imports, MIT, and comes with
  `conformance/digest.json`.
- `continues`: bodies from one snapshot apply atomically, even across reads.

RFC-0020 §5 N3b already asked for Iris's `epoch` + monotone `id`. Kyber adds the digest and the
conformance vectors.

### 5.3 · Delivery that can evict — for the row path's backpressure

RFC-0010's lesson was that a dropped row patch is unrecoverable. Kyber's answer
(`extension/src/delivery.c`) is to make dropping *safe* rather than impossible:

- an ack (`after`) frees memory immediately;
- a channel that makes no progress for 60 s, or holds more than a quarter of the budget, is
  evicted whole — and its next read says `{"expired":true}` exactly once, so it resyncs;
- a first result waits for room instead of evicting its own tenant.

With 5.2 in place, eviction is just another epoch change. That is a bounded alternative to
"queue forever" for a thin client's `Sender`.

### 5.4 · Read-your-writes without a round trip — for `visibleAt()`

E12 still has `token()` / `visibleAt()` open. Kyber's `awaitTxId` is the same question, and its
cheap path is worth copying: the worker publishes a **proof** — the newest transaction id plus a
64-bit mask of the ones before it that are fully reflected — piggybacked on ordinary replies. A
waiter whose id is in the mask resolves with no request at all; otherwise it falls back to asking.
Proofs are opt-in per listener so idle clients pay nothing. For us the id is a room-log offset
and the mask is over recent offsets.

### 5.5 · An index over interests — when a room is large

`toInterested` in `packages/relay/src/room.ts` asks every client `wants(event)`. Linear in
sockets, per event. Kyber's matcher is the upgrade path, and it is small:

- **Equality buckets.** Per predicate, hash all `col = const` terms together; a changed row
  computes one hash per distinct column set and probes once. Only for types where equal values
  have equal bytes — not `numeric`, floats, `citext`, padded `char`.
- **An interval tree** for ranges (`extension/src/stabbing.h`, 406 lines): a priority search tree
  per column, `O(log n + k)` to find every interval containing a value, rebalanced scapegoat-
  style.
- **Every candidate is re-checked** with the real predicate, so a collision costs a check and
  never a miss.

They measured 100,000 paged queries: a non-matching append went from 948 ms to 0.23 ms. Ours is
one predicate grammar (E13), so the index is far simpler than theirs. Not worth building until a
room has thousands of interested sockets.

### 5.6 · A scheduler for re-runs

`createLive` coalesces per query and has no budget across queries. Kyber's rules are a good
checklist when that matters: cheap queries first; a query may use at most a share of the worker
(10 % → a 100 ms run waits 900 ms); a query under 1 ms skips its cooldown when nothing else
waits; a pass gap that turns on only when batching would actually collect more than one commit.

### 5.7 · Test methods

- **A linearizable oracle** (`kybersql/test/oracle.test.ts`). Triggers log every row change with
  its xid; each writer's last act takes an advisory lock and inserts a commit-order number, so the
  order is exact. Every delivered state is then checked against a replay to the commits its
  `txids` name. This is directly usable for `testing/chaos`, where our ledger plays the audit
  table's part.
- **`repairCount === 0` at the end of every oracle run** — self-healing must not hide a bug.
- **Mutants** to prove the fuzzer can fail (17 of 17 caught).
- **A fake link**: an in-memory server that speaks the protocol, so client logic is tested with
  no database. Needed regardless, because **Kyber cannot run on PGlite** — it is a C extension
  that needs a background worker, a replication slot and cross-process shared memory.

### Also noted, not ranked

- **Refuse what cannot stay live, and say why.** A live query calling `now()` goes stale with no
  write to wake it. Kyber refuses it at subscribe time with a reason. Our re-run model has the
  same hole and says nothing.
- **Sharing key.** Kyber shares one subscription across identical statement + params + role +
  settings, and one *plan* across identities. `identityOf` shares by statement and params only.

---

## 6 · If we ever prototype it

Only for S3 or S4, on self-hosted Postgres, behind a port, with the portable engine kept.

**Do not use `kybersql`.** It wraps a pinned postgres.js 4.1.1 and reaches into its internals,
builds its own pools (it cannot take our `PostgresClient`), imports eight `node:` modules, and its
Drizzle adapter throws unless Drizzle is 0.45.x **[code]**. The raw protocol is small and worked
first time on Bun.

**A minimal client is 500–800 lines**: subscribe, one listener loop, `after` acks, `continues`
batching, `same` expansion, `n` and digest checks, epoch and lease handling, repair. The Python
client is ~1,170 lines and is the reference for "minimal". Read-ahead, proofs and standby routing
are optimisations.

**Conditions**

| | |
|---|---|
| Where it runs | A standby (Postgres 16+) or a disposable instance. A worker crash or OOM restarts the **whole Postgres server** **[docs]** |
| Image | Pinned by digest. `main` is already 12 commits past `v0.2.0` |
| Access | `REVOKE EXECUTE … FROM PUBLIC`; the install lets any login role start live queries |
| Limits | `max_slot_wal_keep_size`, `kyber.max_worker_memory`, per-role `kyber.rerun_timeout`, Docker `--shm-size` above its 64 MB default |
| Connection | Direct or session-pooled for the listener. Not a transaction pooler |
| Tests | A fake link for logic, a real container for integration. Never PGlite |
| Exit test | The same suite passes with the engine swapped for re-run-and-diff |

---

## 7 · Risks

| | Evidence |
|---|---|
| **Three days since its first release.** Repo created 2026-11-02, first release 2026-12-14, four releases in three days | **[gh]** |
| **One maintainer.** 1,106 commits, one contributor; two external PRs, both unmerged | **[gh]** |
| **Preview.** "preview" in every doc; PGXN status `testing`; no compatibility promise for the protocol; no `SECURITY.md` | **[docs]** |
| **Correctness fixes still landing daily.** The newest commit fixes one identity's settings reaching another identity's rows in a shared run (#181), and is not in a release | **[code]** |
| **Open findings in their own fuzz log.** A wrong result under concurrent two-row transactions, and a lost commit, both still marked open | `extension/test/hunt/RESULTS.md:94-95` |
| **Fragile against Postgres minors.** 152 version `#if`s; it clears `PGPROC` flags, rewrites a historic snapshot's `xmin`, drives the WAL reader by hand, and names four minor releases in 2026 that changed behaviour it depends on | **[code]** |
| **Blast radius.** It runs subscriber SQL in a superuser-started worker under a switched role; a crash takes every session on the server down | **[docs]** |
| **One serial worker per database.** More cores do not help; one slow query delays all | **[docs]** |
| **A hosted product is coming.** "Kyberbase" appears in the contributor guide and tests; terms unknown | **[code]**, inferred |

In its favour, and unusual: the failure modes, the open bugs and the raw benchmark data are all
published; the design assumes its own fast path can be wrong and re-checks it against full runs;
the slot is temporary, so the classic "abandoned slot fills the disk" hazard is designed out.

**Revisit when** it has had six months without a wrong-result finding, a second maintainer or a
host that ships it, a written protocol promise — *and* we have a measured live-query cost problem
on a Postgres authority.

---

## 8 · Decisions this raises (yours)

1. **Change `rlsDdl()` to emit bare, hoisted comparisons outside `not`?** Recommended: yes. It is
   a 350× read on an indexed owner column and has nothing to do with Kyber. Needs one test that a
   rule under `not` still treats a `NULL` cell as not satisfied.
2. **Adopt `epoch` + `n` + digest + resubscribe-on-gap as E24's versioned row patches?**
   Recommended: yes, when E27 starts. Lift `digest.ts` and its vectors.
3. **Host the thin client's engine on the authority rather than the relay?** Recommended: yes.
   It answers E27's first open task and keeps "the relay interprets nothing" true.
4. **Prototype against Kyber?** Recommended: not now. Take the ideas; revisit on the conditions
   in §7.

---

## Appendix

### The protocol in six lines

```sql
select id, epoch, lease from kyber.subscribe(42, 'select id, title from todos where owner = $1 order by id',
                                             array['ada'], array['syncmesh.account','acct_1'], 'app');
select seq, sub, body from kyber.next(42, 0, 5000, <epoch>);        -- blocks; first result
select seq, sub, body from kyber.next(42, <last seq>, 5000, <epoch>); -- acks, then next edits
select kyber.unsubscribe(<id>);
```

`sub = 0` is a channel notice (`epoch`, `expired`, `waiting`, `failed`), `-1` is progress or a
proof, `-2` is a `same` alias for a body shared by several subscriptions. Edits are `["r", i]`
(descending), `["m", from, to]`, `["a", i, row]` (ascending), applied in order.

### The two policy forms

```sql
-- what rlsDdl() emits today for allow: { read: owner("assignee") } plus the partition pin
create policy "_syncmesh_read" on jobs for select using (
  (coalesce(assignee = nullif(current_setting('syncmesh.account', true), ''), false))
  and ((nullif(current_setting('syncmesh.partition', true), '') is null
        or "_partition" = nullif(current_setting('syncmesh.partition', true), ''))));

-- the form that uses the index and stays precise under Kyber
create policy "_syncmesh_read" on jobs for select using (
  assignee = (select nullif(current_setting('syncmesh.account', true), ''))
  and ((select nullif(current_setting('syncmesh.partition', true), '')) is null
       or "_partition" = (select nullif(current_setting('syncmesh.partition', true), ''))));
```

### Limits that would bite us

| | |
|---|---|
| Result size | 100,000 rows / 8 MB per live query (superuser settings) |
| Lease | 60 s without progress drops a channel's subscriptions |
| Channels | 4,096 server-wide |
| Delivery memory | 64 MB server-wide; one channel may hold a quarter |
| Worker memory | 1/16 of RAM per database by default; ~6,600–10,700 twenty-row queries in 64 MB |
| Read set | 20,000 row keys per table per query, then the table is watched whole |
| Proof window | 64 transaction ids |
| Idle exit | worker and slot go 60 s after the last subscription (5 s without the preload) |

### What I did not verify

- Anything on a standby, behind a pooler, or under memory pressure.
- The `kybersql` driver itself — I read it and used the raw protocol instead.
- Kyber's own benchmark numbers; the raw data is in their repo and I did not re-run it.
- Policy forms for `claimHas`, `claimEquals` and `role`.
- Line references into `extension/src` come from a full read at the commit above and were
  spot-checked, not all re-opened.
