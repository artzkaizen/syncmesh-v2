# cr-sqlite — engine dossier

- **Engine:** cr-sqlite (vlcn.io). A SQLite run-time extension that turns ordinary tables into CRDTs ("CRRs") with per-cell clock tables and a `crsql_changes` virtual table for reading and applying changesets.
- **Repo:** https://github.com/vlcn-io/cr-sqlite
- **Commit:** `43ab94cac537d080aac7cb7628a435c02ee9e268`
- **Clone root:** `/tmp/cr-sqlite-20261005`. Shorthand below: `rs/` = `core/rs/core/src/`, `c/` = `core/src/`, `py/` = `py/correctness/`. Every other path is relative to the clone root.
- **Main package:** `@vlcn.io/crsqlite` **0.16.3** (`core/package.json:2-3`; `rs/consts.rs:14-15`).

**Evidence caveat.** This repo is the extension only. The JS packages (`crsqlite-wasm`, `ws-sync`, React hooks) live in a separate `vlcn-io/js` repo that is not in this clone, so anything about them is **UNVERIFIED**. The only JS here is `core/nodejs-helper.d.ts:1` (`export declare const extensionPath: string`). cr-sqlite has no network layer, no server and no auth. "Ingest" below means `INSERT INTO crsql_changes` on a receiving database.

---

## 1. Topology and roles

- Topology-free: every database is an equal peer that can produce (`SELECT … FROM crsql_changes`) and absorb (`INSERT INTO crsql_changes`) changesets (`README.md:67-72`). Nothing is authoritative, and star, mesh or relay are all app wiring.

## 2. Data model and schema

- Plain SQLite tables upgraded with `SELECT crsql_as_crr('t')` (`rs/lib.rs:341-342`, `rs/create_crr.rs:14-37`). The table must have a non-null PK, no unique index besides the PK, no autoincrement, no checked FKs, and a default on every NOT NULL column "for forwards and backwards compatibility between schema versions" (`rs/tableinfo.rs:906-997`). Schema changes go through `crsql_begin_alter`/`crsql_commit_alter`, which compact clocks (`rs/lib.rs:358-390`, `rs/alter.rs:29-149`). A cell for a column this database doesn't know is a hard error (`rs/tableinfo.rs:68-76`).

## 3. Identity and auth

- **Device identity:** a 16-byte random UUIDv4 `site_id` (`rs/bootstrap.rs:9-15`), generated once and stored as ordinal 0 in `crsql_site_id(site_id BLOB, ordinal INTEGER PRIMARY KEY)` (`rs/bootstrap.rs:28-48`, `:72-87`). Read it with `crsql_site_id()` (`rs/lib.rs:222-224`).
- **Ordinals:** clock rows store a site *ordinal*, not the blob (`rs/bootstrap.rs:209`). Local writes store `site_id = 0`, meaning "me" (`rs/tableinfo.rs:441-446`, `:525-529`). A remote site gets an ordinal the first time any change names it (`rs/changes_vtab_write.rs:170-207`).
- **The author is self-asserted.** The `site_id` of an incoming change is just a column of the inserted row. The only check is length: `> SITE_ID_LEN` (16) is rejected (`rs/changes_vtab_write.rs:477-487`). Shorter blobs, a forged peer's id, or the receiver's own id are accepted.
  - An empty `site_id` binds a NULL ordinal (`rs/changes_vtab_write.rs:170-173`, `:223-226`) into a `NOT NULL DEFAULT 0` column under `INSERT OR REPLACE` (`rs/tableinfo.rs:287-296`). By SQLite's REPLACE rule that becomes 0, so the remote change is recorded as *locally authored*. This follows from SQLite semantics and no test covers it: **UNVERIFIED** end to end.
- **No credentials, signatures, tokens, key material or refresh** anywhere in `rs/` or `c/`. Better Auth and Clerk: n/a — there is no auth surface to attach them to.

## 4. Permissions

- **n/a as an engine feature.** No rule language, no principal and no enforcement point. Every change that wins the merge is applied (§7.2), so the default is **allow**.
- **The building blocks an app has:**
  - **Read side, sender-filtered.** `crsql_changes` pushes `WHERE` constraints on `table`, `pk`, `cid`, `db_version`, `site_id`, `cl`, `seq` and so on down into the clock-table union (`rs/changes_vtab.rs:61-108`, `:207-220`). A sender can serve a subset with one SQL predicate. Granularity is per row, or per cell.
  - **Write side, pre-filter.** The app inspects each changeset row before inserting it. The row carries no principal, only the self-asserted `site_id` (§3).
  - **Write side, in-database.** crsql's own capture triggers are gated `WHEN crsql_internal_sync_bit() = 0` (`rs/triggers.rs:29`, `:70`, `:89`). App triggers on the base table still fire during a merge and can read the bit, which is `1` while merging (`py/tests/test_sync_bit.py:93-123`; set and clear at `rs/changes_vtab_write.rs:661-672`, SQL at `c/consts.h:19-20`). A `BEFORE` trigger that `RAISE(ABORT)`s would therefore fail the merge statement. That is inferred from SQLite semantics; no test does it: **UNVERIFIED**.
- **Old/next pitfall.** A merge writes **one cell per statement**: `INSERT INTO t (pks, col) VALUES (…) ON CONFLICT DO UPDATE SET col = ?` (`rs/tableinfo.rs:681-686`). An `UPDATE` trigger therefore sees a sequence of single-column transitions in changeset order, never the whole remote row. A rule that spans columns, such as "if `status` is closed then `title` is unchanged", is evaluated on intermediate rows that never existed on the author.

## 5. Reads and lookups

- Plain SQL on the base tables. Reads cost the same as plain SQLite (`README.md` "Perf"). Live queries are not in this repo (**UNVERIFIED**, `vlcn-io/js`). Partial replication is a `WHERE` on `crsql_changes` (§4).

## 6. Writes

- Ordinary `INSERT`/`UPDATE`/`DELETE` on the CRR. `AFTER` triggers call `crsql_after_insert|update|delete`, which write clock rows in the same transaction (`rs/triggers.rs:27-97`; `rs/local_writes/after_insert.rs:36-62`, `after_update.rs:65-123`, `after_delete.rs:36-75`). There is no return value beyond SQLite's own, and a local write is final locally.

## 7. Backend ingest, rejection and rollback

### 7.1 How a change is received

- **No transport.** The app moves rows from `SELECT * FROM crsql_changes WHERE db_version > ?` on the sender to `INSERT INTO crsql_changes VALUES (?,?,?,?,?,?,?,?,?)` on the receiver (`py/tests/test_sync_prop.py:214-231`; `README.md:70-72`).
- **Frame:** one row per cell, `(table, pk, cid, val, col_version, db_version, site_id, cl, seq)` (`rs/c.rs:16-26`).
  - `pk` is a packed blob made by `crsql_pack_columns` (`rs/pack_columns.rs:31-85`).
  - `cid = '-1'` is the row sentinel, which carries both insert and delete (`rs/c.rs:10-11`).
- **Only `INSERT` is allowed.** `UPDATE` or `DELETE` on `crsql_changes` returns `SQLITE_MISUSE`, "Only INSERT and SELECT statements are allowed against the crsql changes table" (`rs/changes_vtab.rs:528-560`).

### 7.2 Validation and merge order (`merge_insert`, `rs/changes_vtab_write.rs:439-702`)

1. Refresh the cached table infos if the schema changed, else `ERROR` "Failed to update CRR table information" (`:449-454`).
2. Check lengths: table name ≤ 2048 bytes (`:457-462`), `cid` ≤ 2048 (`:466-471`), `site_id` ≤ 16 bytes (`:481-485`).
3. The table must be a known CRR, else `ERROR` "could not find the schema information for table X" (`:492-501`).
4. Unpack the PK blob. A bad type tag is `MISUSE` (`:506`; `rs/pack_columns.rs:178`).
5. **Get or create the lookaside key** in `t__crsql_pks`. This happens *before* the merge decision, so a losing change still allocates a key row (`:510`).
6. Read the local causal length `cl`: the delete-sentinel `col_version`, or 1 if any clock exists, else 0 (`:512`; SQL `rs/tableinfo.rs:312-317`).
7. **`insert_cl < local_cl` → return `OK` and do nothing.** "They won't win at anything" (`:514-518`).
8. **Even `cl` means a delete.** If it equals the local `cl` it is a no-op (`:532-534`). Otherwise `DELETE` the row with the sync bit set, write the winning sentinel clock, then drop every non-sentinel clock (`:536-556`, `:325-387`).
9. **Sentinel-only change (row created, no column values).** Equal `cl` is a no-op (`:570-572`). Otherwise `INSERT OR IGNORE` the PK, zero the column clocks on resurrect, and set the sentinel clock (`:573-598`, `:246-306`).
10. **Resurrect.** An odd `cl` greater than the local one, or an unseen row with `cl > 1`, first writes a sentinel at `cl`, so out-of-order delivery doesn't wait for the sentinel (`:601-622`).
11. **Decide the cell** (`did_cid_win`, `:28-152`). Resurrect or an absent row wins outright (`:627-629`). Otherwise:
    - higher `col_version` wins (`:59-63`);
    - on equal versions the *greater value* wins (`:94`, `:138`; ordering in `rs/compare_values.rs:9-45`: type first, by inverted SQLite type code, so NULL < BLOB < TEXT < REAL < INTEGER; then by value);
    - on equal values, a site-id byte comparison runs only if `merge-equal-values` is on, and it is off by default (`:96-136`; default `c/ext-data.c:72`; setter `rs/config.rs:9-45`).
    - A loss returns `OK` with nothing written (`:643-647`).
12. **Resolve the column.** An unknown `cid` makes `find_non_pk_col` return a bare `ERROR` with **no message** (`:650`; `rs/tableinfo.rs:68-76`).
13. **Write the base table** with the sync bit set (`:653-679`). Base-table `CHECK`, `NOT NULL`, STRICT typing and app triggers all apply here, and any failure surfaces as the step's error code.
14. **Write the winner clock**: `INSERT OR REPLACE` with the remote `col_version`, `db_version = crsql_next_db_version(remote_db_version)`, the remote `seq` and the site ordinal (`:681-701`; SQL `rs/tableinfo.rs:287-296`). `rowsImpacted += 1`.

Nothing in this ladder bounds `col_version`, `db_version` or `cl`. Nothing checks `val` against the column's type, except whatever the base table enforces at step 13.

### 7.3 Can it reject? What triggers it?

- **Two outcomes only.**
  - **Silently lose:** steps 7, 8, 9 and 11 return `OK` with no write.
  - **Abort the statement** with a SQLite result code: steps 1-5 and 12, a base-table constraint at step 13, a clock-table corruption message (`:122-127`, `:144-149`), or an app trigger (§4).
- **No "refused" state.** A change cannot be held, parked or marked refused. A peer on schema N+1 that sends a new column hits step 12 and fails the whole statement on schema N.

### 7.4 What the author sees

- **Nothing.** The author is another database with no back-channel. The receiver's app gets the SQLite error plus `zErrMsg`, copied from `merge_insert` (`rs/changes_vtab.rs:540-545`).
- `SELECT crsql_rows_impacted()` counts the cells that won in this transaction (`rs/lib.rs:593-601`, `:460-461`). It is the only "did anything apply" signal.
  - It resets on commit (`rs/changes_vtab.rs:568-573`) but not on rollback: the rollback hook clears only `pendingDbVersion`, `seq` and the table-info flag (`c/crsqlite.c:45-51`).
- No "superseded" signal for a local write that later loses a merge.

### 7.5 Rollback

- **No optimistic layer and no rebase.** A local write is final in the local database. A remote write that wins overwrites it in place, and the loser's value is gone, because the clock table holds one row per `(key, col_name)` (`rs/bootstrap.rs:203-214`).
- The only rollback is the SQLite transaction. Wrapping a batch in `BEGIN … COMMIT` and rolling back on error discards the merged cells. The rollback hook resets `pendingDbVersion = -1` and `seq = 0` so the next transaction re-derives the version (`c/crsqlite.c:45-51`; hooks registered at `c/crsqlite.c:100-101`).
- `crsql_changes` implements no `xRollback`, `xSavepoint` or `xRollbackTo` (`c/changes-vtab.c:155-179`). What a failed multi-row `INSERT … SELECT` leaves behind without an enclosing transaction is **UNVERIFIED**.
- **"Rollback = recompute" is impossible here.** No per-event history survives a merge.

### 7.6 The queue

- **There is no queue.** The outbox is the database itself, queried by cursor, and the app owns the cursor. The `crsql_tracked_peers` table is still created (`rs/bootstrap.rs:53`), but the engine never reads it and the changelog records its removal from the protocol (`py/CHANGELOG.md:61`).
- **A poison cell blocks if the app stops.** If an insert errors and the app doesn't advance its cursor, the same batch re-fails forever.
- **Advancing past it is mostly safe.** Changes are state, not ops (§9), so the cell is re-emitted with its then-current value whenever the origin writes it again. Until then the receiver simply lacks it.

### 7.7 Idempotency and dedup

- **Idempotent by state comparison, not by id.** Re-applying a change meets equal `cl` (`:532-534`, `:570-572`) or equal `col_version` and an equal value (`:94`, `:138` returns `ret > 0`, false on a tie). Either way it is a no-op, with no memory of change ids.
- **Echo suppression** is a cursor filter: `WHERE db_version > ? AND site_id IS NOT ?` (`py/tests/test_cl_merging.py:69-78`).
- **No equivocation detection.** Two different values from one site at the same `col_version` are settled by value order (step 11).

### 7.8 Writes that bypass the engine

- **Ordinary SQL on a CRR is the write API.** It is always captured by triggers (§6).
- **Bypasses:**
  - **The sync bit.** `crsql_internal_sync_bit(1)` can be called from any SQL on the connection and turns off capture: the function stores its argument (`rs/lib.rs:181-190`, `:799-815`). Writes made while it is on are never replicated and silently diverge.
  - **Clock tables.** Writing `t__crsql_clock` or `t__crsql_pks` directly.
  - **Tables never upgraded with `crsql_as_crr`.** They don't replicate at all.

## 8. Conflict resolution and merge

- **Granularity:** per cell, `(table, pk, column)`. Row existence uses **causal length**: odd `cl` means alive, even means deleted (`rs/changes_vtab_write.rs:520-525`).
  - Local insert: `cl` 1, then the next odd number (`rs/tableinfo.rs:477-495`).
  - Local delete: `cl` 2, then `+1` (`rs/tableinfo.rs:427-446`).
  - A strictly greater `cl` wins the row outright, with no clocks compared (`:514-525`, `:627`).
- **Delete keeps no content.** It drops every column clock and keeps only the sentinel (`rs/tableinfo.rs:389-397`; `rs/local_writes/after_delete.rs:63-74`; merge path `rs/changes_vtab_write.rs:375-384`).
- **Resurrect** zeroes the surviving column clocks, `col_version = 0` (`rs/tableinfo.rs:405-416`), so any value from the new life beats one from the old.
- **LWW without wall clocks.** `col_version` is a per-cell edit counter, `+1` on each local write (`rs/tableinfo.rs:525-529`), and the higher counter wins (`rs/changes_vtab_write.rs:59-63`). That makes it "most-edited wins", not "latest wins": a device that edited a cell 10 times offline beats a later single edit. Ties go to the greater value, then optionally to the greater site id (§7.2 step 11).
- **PK change** is a delete of the old key plus a create of the new key, with the column clocks moved across (`rs/local_writes/after_update.rs:79-98`).
- **No counter, set or text CRDT** in core.
  - Ordered lists use fractional indexing via `crsql_fract_as_ordered` (`core/rs/fractindex-core/src/lib.rs:21`, `:143`).
  - A `clset` virtual table creates "causal length set backed" tables (`rs/create_cl_set_vtab.rs:14-24`, `:264-265`). Its exact semantics are **UNVERIFIED**.

## 9. Sync protocol

- **Wire:** none defined. The unit is the 9-column `crsql_changes` row (§7.1); serialisation and transport are the app's.
- **Delta-state, not an op log.** A change row is a clock row joined to the column's *current* value (`rs/changes_vtab_read.rs:26-46`; value fetched at read time, `rs/changes_vtab.rs:400-428`, SQL `rs/tableinfo.rs:703`).
  - Intermediate values are never transmitted.
  - A cell overwritten after cursor X is sent once, with its latest value.
  - Transaction atomicity is not preserved. The source says so: "two partially overlapping transactions will clobber the full transaction picture given we only keep latest state" (`rs/bootstrap.rs:186-191`).
- **Versions:**
  - `db_version` is a per-database logical clock. It is fixed for the whole transaction as `pendingDbVersion` (`rs/db_version.rs:55-75`) and committed by the commit hook (`c/crsqlite.c:35-43`).
  - `seq` orders writes within a transaction (`rs/local_writes/mod.rs:103-108`).
  - Default read order is `ORDER BY db_vrsn, seq` (`rs/changes_vtab.rs:116-118`).
- **Lamport on merge.** A merged cell's local `db_version` = `max(local + 1, pending, remote db_version)` (`rs/db_version.rs:62-70`; `rs/tableinfo.rs:294`). The origin `site_id` and `seq` are kept (`rs/changes_vtab_write.rs:681-691`).
  - So a relay re-serves merged changes to third parties through *its own* `db_version` cursor while preserving authorship. Multi-hop works without per-author vectors.
  - The flip side: a peer that sends `db_version = 2^62` drags every receiver's clock up to it. Nothing bounds the jump.
- **Cursor and catch-up:** the app keeps one `db_version` per peer. Initial sync is `db_version > 0`.
- **Gaps:** gaps don't affect convergence, because the merge is a max-join, but there is no completeness proof: no vector, no digest.
- **Compaction:** state-only, so it is bounded by construction at one clock row per live cell. Tombstone sentinels are kept forever, even by `compact_post_alter` (`rs/alter.rs:87-92`).
- **Partial sync:** `WHERE` filters (§4). There is no subscription protocol.

## 10. Storage

- One SQLite file: the base tables plus `t__crsql_clock` (one row per cell), `t__crsql_pks` (lookaside key), `crsql_site_id` and `crsql_master` (`rs/bootstrap.rs:195-235`). State, not log.

## 11. Offline and durability

- Fully local, with SQLite durability. A pending local change is just a clock row with a `db_version` above a peer's cursor, so restart recovery is free. Multi-connection: the db version is re-read when `PRAGMA data_version` changes (`rs/db_version.rs:77-91`).

## 12. Transports

- n/a — the extension ships none. WebSocket sync lives in `vlcn-io/js` (**UNVERIFIED**).

## 13. Presence, ephemeral state and blobs/files

- n/a — none. BLOB columns replicate as ordinary cell values.

## 14. Errors, observability and devtools

- SQLite result codes plus `zErrMsg` strings (§7.2). `crsql_rows_impacted()` (`rs/lib.rs:593-601`). No telemetry or inspector.

## 15. Testing

- A pytest correctness suite (`py/tests/*.py`, including property-based `test_sync_prop.py`), C tests (`c/*.test.c`) and a fuzzer (`c/fuzzer.cc`). Nothing is exported for apps.

## 16. Public API catalog

- SQL only, registered in `rs/lib.rs:112-495`:
  - CRR setup: `crsql_as_crr`, `crsql_as_table`, `crsql_begin_alter`, `crsql_commit_alter`, `crsql_automigrate`;
  - identity and versions: `crsql_site_id`, `crsql_db_version`, `crsql_next_db_version`, `crsql_increment_and_get_seq`, `crsql_get_seq`;
  - internals and helpers: `crsql_pack_columns`, `crsql_sha`, `crsql_internal_sync_bit`, `crsql_after_{insert,update,delete}`, `crsql_rows_impacted`;
  - configuration and teardown: `crsql_config_set`, `crsql_config_get`, `crsql_finalize`;
  - virtual tables: `crsql_changes` (`c/crsqlite.c:90`), `clset`, unpack-columns;
  - JS: `extensionPath` (`core/nodejs-helper.d.ts:1`).

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

**Steal**

- **Causal-length row existence (§8).** Delete versus resurrect is decided by the parity and size of a per-row counter, with no clocks. A greater `cl` wins the whole row (`rs/changes_vtab_write.rs:514-525`). Resurrection zeroes the column clocks (`rs/tableinfo.rs:405-416`), so a value from the old life can't beat the new one. That is sharper than "later stamp wins existence".
- **Out-of-order resurrect without parking (§7.2 step 10).** A lone cell with `cl > local` creates the row and its sentinel immediately (`rs/changes_vtab_write.rs:601-622`). This works because every non-PK column must be nullable or defaulted (`rs/tableinfo.rs:986-997`).
- **Mergeability checked at table creation (§2).** No unique indexes besides the PK, no checked FKs, no autoincrement, and defaults on NOT NULL columns. Each refusal comes with an explanation (`rs/tableinfo.rs:906-997`).
- **Idempotency as a property of the merge, not a lookup (§7.7).** Re-applying is a no-op by comparison alone (`rs/changes_vtab_write.rs:532-534`, `:138`). Dedup by id becomes a fast path rather than a correctness requirement for max-join cells.
- **Local-cursor relaying with origin preserved (§9).** Re-stamping merged cells with the receiver's own `db_version` while keeping `site_id` (`rs/tableinfo.rs:294`) lets any node serve catch-up from one integer cursor.
- **The outbox is a query (§7.6).** Nothing to drain, nothing to block, nothing to lose on restart.

**Avoid**

- **Self-asserted authorship (§3).** `site_id` is a free column, length-checked only (`rs/changes_vtab_write.rs:481-487`), and an empty one may be recorded as local (`:170-173`).
- **Unbounded logical clocks (§7.2, §9).** `col_version` decides LWW (`:59-63`) and `db_version` is max-merged (`rs/db_version.rs:66-69`), with no bound on either. One hostile or buggy peer can win every cell forever or exhaust the version space.
- **Hard-error-or-silence ingest (§7.3).** An unknown column is a message-less `ERROR` (`rs/tableinfo.rs:68-76`) that fails the batch. A lost merge is invisible, and there is no superseded or refused state.
- **Per-cell application with cross-column rules (§4).** Triggers see intermediate rows (`rs/tableinfo.rs:681-686`).
- **A capture kill-switch reachable from user SQL (§7.8).** `crsql_internal_sync_bit` (`rs/lib.rs:799-815`).
- **"Most-edited wins" (§8).** The `col_version` counter, `+1` per local write (`rs/tableinfo.rs:525-529`), rewards edit count over recency.
- **Losers destroyed on merge (§7.5).** With a single clock row per cell (`rs/bootstrap.rs:203-214`), nothing can be recomputed after a refusal.

**Open questions**

- (§9) Delta-state drops intermediate writes and transaction boundaries. Is per-cell state acceptable below an authority checkpoint, with full events kept only above it?
- (§8) Can causal length coexist with a delete that the authority refuses? Undoing a delete means recomputing `cl` from the surviving events, not decrementing it.
- (§4) If rules must be evaluated per event rather than per cell, every receiver needs the event's whole `next` row before applying any of its cells. cr-sqlite's cell-at-a-time apply shows what happens without that.
