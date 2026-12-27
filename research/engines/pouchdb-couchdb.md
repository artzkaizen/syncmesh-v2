# PouchDB / CouchDB replication — engine dossier

- **Engine:** PouchDB (JS, browser/Node) replicating with Apache CouchDB over the CouchDB replication protocol. Revision trees, deterministic winners, server-side `validate_doc_update`.
- **Repos:** https://github.com/pouchdb/pouchdb · https://github.com/apache/couchdb
- **Commits:** pouchdb `27de91f1105a8074ddd06f5a23156dd99c4eb016` (2026-08-25) · couchdb `dd14b1ade8d5fccecb074cc116391a6a47a5f953` (2026-10-04)
- **Clone roots:** `pouchdb:` = `/tmp/pouchdb-20261005`, and its paths below **omit the `packages/node_modules/` prefix** (except `tests/`). `couchdb:` = `/tmp/couchdb-20261005`, and its paths are relative to the clone root.
- **Main packages:** `pouchdb` declares `7.0.0-prerelease`, the repo's placeholder version (pouchdb:`pouchdb-core/package.json:3`). CouchDB is **3.5.2** (couchdb:`version.mk:1-3`).

**Scope.** This is a short dossier. Sections 3, 4, 7, 8, 9 and 17 go deep. Every other section is one line.

---

## 1. Topology and roles

Peer-to-peer between databases: every PouchDB or CouchDB database can replicate to every other, and `sync` is two one-way replications (pouchdb:`pouchdb-replication/src/sync.js:30-34`). Authority exists only where a database runs validation, which in practice means CouchDB (§7).

## 2. Data model and schema

JSON documents with `_id`, `_rev`, `_attachments` and `_deleted`. Other `_`-prefixed fields are rejected (pouchdb:`pouchdb-adapter-utils/src/parseDoc.js:16-37`, `:147-152`). The id is a client-chosen string or a uuid (`:98-100`). There is no schema and no migrations.

## 3. Identity and auth

- **CouchDB credential:** a configurable chain of authentication handlers: cookie and basic by default, with proxy or JWT as options (couchdb:`rel/overlay/etc/default.ini:266-270`).
  - Basic checks the password against `_users` (couchdb:`src/couch/src/couch_httpd_auth.erl:104-120`).
  - JWT takes `sub` as `userCtx.name` and a configured claim as `roles` (`couch_httpd_auth.erl:235-258`).
- **What validation sees:** the resulting `#user_ctx{name, roles}`, serialized for validation as `{db, name, roles}` (couchdb:`src/couch/src/couch_util.erl:261-268`).
- **PouchDB credential:** Basic auth from URL credentials or `opts.auth` (pouchdb:`pouchdb-adapter-http/src/index.js:108`, `:181-185`). A custom `opts.fetch` is the only hook for a Bearer token or a refresh (`:198-199`). No refresh logic ships.
- **Device identity:** none.
  - Each replication run gets a random `session` uuid, used only for checkpoint history (pouchdb:`pouchdb-replication/src/replicate.js:35`).
  - **A revision carries no author.** Validation sees who is *pushing* (`userCtx`), not who *wrote* the revision. A peer relaying someone else's edit is judged as itself (couchdb:`src/couch/src/couch_query_servers.erl:477-480`).

## 4. Permissions

- **Declared in two places.**
  - The per-database `_security` object: `{admins:{names,roles}, members:{names,roles}}` (couchdb:`src/couch/src/couch_db.erl:801-811`). Only admins can set it (`:817-820`).
  - `validate_doc_update` (VDU) JavaScript functions in design docs (couchdb:`src/couch/src/couch_doc.erl:462-472`).
- **Read:** database-level only.
  - `check_is_member` runs when an HTTP request opens the database (`couch_db.erl:180-195`).
  - Empty `members` means the database is **public** (`:759-763`).
  - An admin is a member. The `_admin` server role is always an admin role (`:736-757`, `:765-771`).
  - A refusal is `unauthorized` (401) for an anonymous user and `forbidden` (403) for a named one (`:786-799`).
  - There is no per-document read ACL. `_access` is only parsed and advertised as a feature (couchdb:`src/couch/src/couch_doc.erl:340`, `src/couch/src/couch_server.erl:292`). No enforcement was found.
- **Write:** you must be a member, **and** every VDU in every design doc must pass. Each VDU is called as `fun(newDoc, oldDoc, userCtx, secObj)` (`couch_db.erl:991-1006`). `oldDoc` and `newDoc` are separate arguments, so the rule sees the stored document and the proposed one apart.
- **Default allow:** with no VDU, any member writes anything (`couch_db.erl:967-968`).
- **Design docs:** writing one requires an admin, and the doc must compile (`:959-962`, `:980-989`).
- **Asymmetry:** reads are gated per database, writes per document.
- **Building blocks:** none. Rules are free-form JS, and the `_users` VDU defines its own `is_server_or_database_admin` helper inline (couchdb:`src/couch/include/couch_js_functions.hrl:85-109`).
- **`_users` database:** three layers.
  - (a) The VDU is auto-installed in `_design/_auth`, and rewritten if someone edits it (couchdb:`src/couch/src/couch_auth_cache.erl:159-186`). It enforces: `type: 'user'`; id `org.couchdb.user:<name>`; a username can't change; only admins edit `roles`; no `_` roles except `_metrics`; no `:` in names; only admins or the owner may delete (`couch_js_functions.hrl:14-160`).
  - (b) The `before_doc_update` plugin: a non-admin writing someone else's doc gets `not_found`, and passwords are hashed server-side (couchdb:`src/couch/src/couch_users_db.erl:45-55`, `:63-121`).
  - (c) `after_doc_read` hides other users' docs and the design docs from non-admins (`couch_users_db.erl:229-250`).
- **PouchDB local:** no permission or validation layer. `validate_doc_update` appears only as an error constant (pouchdb:`pouchdb-errors/src/index.js:38`).

## 5. Reads and lookups

`get`, `allDocs` and `changes` (with `include_docs`, `conflicts: true` and `live`) over a full local replica. `get(id, {conflicts:true})` adds `_conflicts` (pouchdb:`pouchdb-core/src/adapter.js:592-597`). Partial replication is a `filter`, `doc_ids`, `selector` or `view` on the changes feed (pouchdb:`pouchdb-replication/src/replicate.js:466-494`).

## 6. Writes

`db.put(doc)` / `db.bulkDocs(docs)` resolve with `{ok, id, rev}` once the write is in local storage. The only local refusals are `409 conflict` and malformed docs (pouchdb:`pouchdb-adapter-utils/src/updateDoc.js:35-44`, `parseDoc.js:147-152`). There is no network on the write path.

## 7. Backend ingest, rejection and rollback

### 7.1 How the server receives a write

- **Endpoint:** `POST /db/_bulk_docs` with `{docs, new_edits: false}`.
  - PouchDB sends it (pouchdb:`pouchdb-replication/src/replicate.js:78-80`, `pouchdb-adapter-http/src/index.js:726-740`).
  - Each doc carries `_revisions: {start, ids}`, the full ancestry the target grafts onto its tree (pouchdb:`pouchdb-adapter-utils/src/parseDoc.js:64-78`, `:119-124`).
- **Handler:** `chttpd_db` checks the body, then calls `fabric:update_docs(Db, Docs, [?REPLICATED_CHANGES | Options])` on every shard copy, subject to write quorum `w` (couchdb:`src/chttpd/src/chttpd_db.erl:707-747`, `:787-803`).

### 7.2 Validation order (CouchDB), with code

1. **Authenticate:** the handler chain builds `user_ctx`, or throws `unauthorized` (§3).
2. **Membership** when the database is opened (`couch_db.erl:180-195`).
3. **Body shape:** `docs` must be an array and `new_edits` a boolean. Each doc goes through `doc_from_json_obj_validate`, `validate_revs` and `validate_attachment_names` (`chttpd_db.erl:711-719`, `:737-747`, `:805`).
4. **Per shard,** `update_docs(Db, Docs, Opts, ?REPLICATED_CHANGES)` (`couch_db.erl:1357-1385`) calls `before_docs_update`:
   - `_local/*` docs are split off;
   - docs are grouped by id;
   - each doc passes through the `couch_db_plugin:before_doc_update` hook, for example the `_users` owner check and password hashing (`:1577-1600`).
5. **Validation is skipped** unless there are VDUs, a design doc or attachments in the batch (`:1602-1617`).
6. **`prep_and_validate_replicated_updates`, per doc** (`:1191-1290`):
   - id unknown → VDU with `oldDoc = null` (`:1201-1222`);
   - id known → the incoming paths are merged into the stored tree. **Only revisions that become new leaves are validated.** "this doc isn't a leaf or already exists in the tree. ignore but consider it a success" (`:1272-1274`). An intermediate revision sent in the same batch is neither validated nor written: it stays out of `AccValidated`;
   - the leaf's `oldDoc` is the **first ancestor actually stored on this server**, found by walking back past `?REV_MISSING` and unflushed in-batch docs (`:1236-1245`, `make_first_doc_on_disk` `:1476-1486`). The rule judges the **net change from server-known state**, never the client's intermediate states.
7. **`validate_doc_update` dispatch** (`couch_db.erl:959-978`):
   ```erlang
   validate_doc_update(#db{} = Db, #doc{id = <<"_design/", _/binary>>} = Doc, _) ->
       case catch check_is_admin(Db) of ok -> validate_ddoc(Db, Doc); Error -> Error end;
   validate_doc_update(#db{validate_doc_funs = []}, _Doc, _) -> ok;
   validate_doc_update(_Db, #doc{id = <<"_local/", _/binary>>}, _) -> ok;
   validate_doc_update(Db, Doc, GetDiskDocFun) ->
       case get(io_priority) of {internal_repl, _} -> ok; _ -> validate_doc_update_int(Db, Doc, GetDiskDocFun) end.
   ```
   `validate_doc_update_int` runs **every** VDU in turn with `(Doc, DiskDoc, JsonCtx, SecObj)`, and the first non-`ok` result is the error (`:991-1013`).
8. **The JS side** catches what the function throws and responds with it (couchdb:`share/server/validate.js:14-23`):
   ```js
   try { fun.apply(ddoc, args); respond(1); } catch (error) { if (error.name && error.stack) throw error; respond(error); }
   ```
   Erlang maps the response (couchdb:`src/couch/src/couch_query_servers.erl:477-501`):
   - `{forbidden: Msg}` → `throw({forbidden, Msg})`;
   - `{unauthorized: Msg}` → `throw({unauthorized, Msg})`;
   - **any other object or a string** → `{unknown_error, Msg}`;
   - every non-`ok` response bumps the `vdu_rejects` counter.
9. **Merge and stem.** Survivors merge into the tree **without** a conflict check (couchdb:`src/couch/src/couch_db_updater.erl:621-627`), then are stemmed to `revs_limit` (`:499`, `:670-678`).
10. **Response:** `201` with an array containing **only the failures**, each `{id, rev, error, reason}` (`chttpd_db.erl:789-791`, `:1590-1597`). `forbidden` maps to 403, `unauthorized` to 401, anything else to `500 unknown_error` (couchdb:`src/chttpd/src/chttpd.erl:1114-1119`, `:1212-1226`).

A VDU as an app writes it (pouchdb:`tests/integration/test.replication.js:3567-3574`):
```js
{ _id: "_design/validate",
  validate_doc_update: function (newDoc) { if (newDoc.foo) { throw { unauthorized: 'go away, no picture' }; } }.toString() }
```

### 7.3 Can it reject? Triggers

- A VDU throws.
- The user isn't a member.
- A non-admin writes a design doc.
- A `_users` rule fails.
- A `missing_stub`, a body that is too large, or a bad attachment name.
- Disk is full, but for **interactive** writes only (`couch_db.erl:1387-1399`). **Replicated** writes skip that check.
- Rejection is per document and per leaf revision. The rest of the batch commits.

### 7.4 What the author sees

- The local `db.put()` resolved long before replication, and nothing reports back through it.
- During push replication, the HTTP adapter turns each failure row into an error, with `name = error` (pouchdb:`pouchdb-adapter-http/src/index.js:239-243`, `pouchdb-errors/src/index.js:70-89`).
- `writeDocs` sorts each failure (pouchdb:`pouchdb-replication/src/replicate.js:89-114`):
  - it increments `doc_write_failures` and appends to `result.errors`;
  - `name` `forbidden` or `unauthorized` → **`emit('denied', error)`**;
  - **any other per-doc error is rethrown**.
- `sync` re-emits a denial as `{direction: 'push', doc}` (pouchdb:`pouchdb-replication/src/sync.js:51-61`).
- The `denied` event fires once, only on that live replication object, and is never persisted.

### 7.5 Rollback

- **None.** The locally written revision stays the local winner. `writeDocs` only emits; nothing deletes, flags or reverts the doc (`replicate.js:100-114`). Local and server diverge silently and permanently.
- If the app edits the doc again, the child revision is pushed and validated against the server's last stored ancestor (`couch_db.erl:1236-1245`), not against the rejected parent.
  - So a later legal edit **heals** the divergence.
  - The rejected revision survives in the server tree only as a `missing` path node.

### 7.6 The queue and checkpoint after a rejection

- **Denied (403/401 per doc):** `finishBatch` still runs and calls `checkpointer.writeCheckpoint(currentBatch.seq, …)` (`replicate.js:122-169`). **The checkpoint advances past the rejected doc**, and this replication never re-sends it. It is re-sent only if the checkpoint is lost, or the replication id changes because the filter or params changed (pouchdb:`pouchdb-generate-replication-id/src/index.js:13-47`). Then `_revs_diff` reports it missing and it is denied again.
- **Any other per-doc error,** including a VDU that throws `{invalid: …}` or a string, which becomes `unknown_error`:
  - the error is thrown and the batch aborts (`replicate.js:108-109`, `:221-223`, `:260-276`), so **no checkpoint is written**;
  - with `retry: true`, back-off is randomized and doubling, capped at 10 min (pouchdb:`pouchdb-utils/src/defaultBackOff.js:1-27`, `pouchdb-replication/src/backoff.js:5-31`). The restart begins at the old checkpoint, hits the same batch and the same error, so the queue is **blocked head-of-line forever**;
  - `retry` defaults to `false` (pouchdb:`pouchdb-replication/src/replicateWrapper.js:33`), in which case replication ends with an `error` event.
- **Whole-request 401/403:** `error` is emitted, listeners are removed, and there is no retry (`replicate.js:302-307`).
- **CouchDB's own replicator** is more lenient. It logs **every** per-doc error, counts it in `doc_write_failures`, then reports the sequence done (couchdb:`src/couch_replicator/src/couch_replicator_worker.erl:561-581`, `:322`). The checkpoint moves to the lowest contiguous finished sequence (`couch_replicator_scheduler_job.erl:212-240`), so it advances past any per-doc error.

### 7.7 Idempotency

- Revisions are content-addressed and the tree merge is idempotent.
  - PouchDB skips a revision it already holds when `new_edits=false` (pouchdb:`pouchdb-adapter-utils/src/updateDoc.js:13-16`).
  - CouchDB treats an existing revision as success (`couch_db.erl:1272-1274`).
  - `_revs_diff` keeps known revisions off the wire (pouchdb:`pouchdb-core/src/adapter.js:372-420`).
- **Rev ids:**
  - PouchDB: `md5(JSON.stringify(doc))` when `deterministic_revs` is on, which is the default (pouchdb:`pouchdb-utils/src/rev.js:8-16`, `pouchdb-core/src/constructor.js:52-53`).
  - CouchDB: `md5(term_to_binary([Deleted, OldStart, OldRev, Body, Atts]))` (`couch_db.erl:1289-1313`).
  - Identical edits made on one engine converge to one revision. PouchDB and CouchDB hash differently, so the two engines don't match each other.

### 7.8 Writes bypassing validation

- `_local/*` docs are never validated and never replicated (`couch_db.erl:969-970`, `:1580-1585`).
- Internal shard-to-shard sync (`io_priority = internal_repl`) skips VDUs (`:971-977`).
- An admin still runs the VDUs. Any exemption is coded inside the VDU itself, as `_users` does.
- Every PouchDB local write bypasses validation, because none exists (§4).

## 8. Conflict resolution and merge

- **Granularity:** the whole document. A revision tree keeps every branch.
- **Interactive writes (`new_edits=true`)** must extend a leaf, otherwise `409 conflict` (pouchdb:`pouchdb-adapter-utils/src/updateDoc.js:33-44`; couchdb:`src/couch/src/couch_db_updater.erl:596-619`).
- **Replicated writes** graft without a check, so concurrent edits become sibling leaves (`couch_db_updater.erl:621-627`; pouchdb:`pouchdb-merge/src/merge.js:67-102`).
- **Deterministic winner, with no clocks:**
  - the order is non-deleted beats deleted, then higher `pos` (the longer edit history), then the lexicographically greater rev hash;
  - PouchDB: `winningDeleted !== deleted ? winningDeleted : winningPos !== pos ? winningPos < pos : winningId < id` (pouchdb:`pouchdb-merge/src/winningRev.js:24-30`);
  - CouchDB sorts by `{not Deleted, {Pos, RevId}}` descending (couchdb:`src/couch/src/couch_doc.erl:410-419`);
  - every replica therefore picks the same winner. The effect is "most edits wins", not "latest wins".
- **Losers are kept.** `_conflicts` lists the non-deleted leaves other than the winner (pouchdb:`pouchdb-merge/src/collectConflicts.js:7-18`; `pouchdb-core/src/changes.js:42-45`). The app resolves a conflict by deleting the losers or by writing a merged child.
- **Stemming:**
  - each root-to-leaf path is cut to `revs_limit` (default 1000), and the stemmed flat paths are re-merged with `dontExpand` (pouchdb:`pouchdb-merge/src/merge.js:186-251`; `pouchdb-adapter-utils/src/processDocs.js:17-18`; couchdb:`src/couch/src/couch_bt_engine_header.erl:70`, `src/couch/src/couch_key_tree.erl:477`);
  - a path whose shared ancestor was stemmed can't be re-joined and stays a separate root (`merge.js:156-159`). A peer offline longer than `revs_limit` edits therefore produces a spurious conflict;
  - stemmed bodies are deleted only under `auto_compaction` (pouchdb:`pouchdb-adapter-idb/src/bulkDocs.js:261-268`).
- No counters, lists or text types.

## 9. Sync protocol

- **Replication id:** `_local/` + md5(source id + target id + filter + view + query params + doc_ids + selector) (pouchdb:`pouchdb-generate-replication-id/src/index.js:13-47`).
- **Checkpoint docs:**
  - written to **both** source and target as `_local/<id>` with `{last_seq, session_id, history[≤5]}`, **target first**, "because otherwise, compareHistory will pick a too new seq from source" (pouchdb:`pouchdb-checkpointer/src/index.js:13`, `:36-42`, `:66-107`);
  - a 4xx on the source silently disables source checkpoints (`:51-63`);
  - a 409 on the checkpoint doc retries (`:100-104`).
- **Resume:** both checkpoints are read. Equal sessions → that `last_seq`. Otherwise the session histories are walked for a common entry, falling back to `0` (`:132-202`, `:221-263`, ported from couch_replicator). A one-sided rollback, such as a database restored from backup, is detected as a mismatch and costs a full rescan, which `_revs_diff` keeps cheap.
- **Loop** (pouchdb:`pouchdb-replication/src/replicate.js`):
  1. `changes({since: checkpoint, limit: batch_size, style: 'all_docs', return_docs: true})` (`:466-474`); live mode uses `feed=longpoll` with a heartbeat (pouchdb:`pouchdb-adapter-http/src/index.js:867-868`, `:906`).
  2. Changes buffer into a `pendingBatch` and flush at `batch_size` (default 100), with at most `batches_limit` (default 10) queued (`:25-26`, `:240-256`, `:406-413`).
  3. Per batch: `getDiffs` → `POST _revs_diff` (`:171-193`); `getBatchDocs` → `_bulk_get {revs: true, latest: true}`, with attachments fetched separately (pouchdb:`pouchdb-replication/src/getDocs.js:42-58`, `:81-117`); `writeDocs` → `_bulk_docs new_edits: false`; `finishBatch` → checkpoint at the batch's last seq (`:214-224`).
  4. A missing revision in `_bulk_get` aborts the batch: "There was a problem getting docs." (`:123-125`, `getDocs.js:90-94`).
  5. An empty changes page writes a checkpoint at `last_seq` (`:374-388`).
- **GC:** compaction drops non-leaf bodies and marks them `missing` (pouchdb:`pouchdb-merge/src/compactTree.js:4-14`). Partial sync is a filtered changes feed, with no server-enforced shape.

## 10. Storage

PouchDB uses IndexedDB, LevelDB, memory or node-sqlite adapters (pouchdb:`pouchdb-adapter-*`), storing the per-doc revision tree plus revision bodies. CouchDB uses an append-only B-tree file per shard (couchdb:`src/couch/src/couch_bt_engine*.erl`). Both persist the state plus history, not an operation log.

## 11. Offline and durability

Offline writes always succeed locally (§6). Restart resumes from the persisted `_local` checkpoints (§9). Multi-tab coordination: **UNVERIFIED** (not inspected).

## 12. Transports

HTTP only: JSON over `fetch`, longpoll or continuous `_changes`, and randomized doubling back-off capped at 10 min (pouchdb:`pouchdb-utils/src/defaultBackOff.js:1-27`). Peer-to-peer happens only by replicating between two `PouchDB` instances in-process.

## 13. Presence, ephemeral state and blobs/files

Presence: n/a — none. Blobs are `_attachments`, keyed by digest and replicated with the doc (pouchdb:`pouchdb-replication/src/getDocs.js:3-40`).

## 14. Errors, observability and devtools

Errors are `{status, name, message}` constants (pouchdb:`pouchdb-errors/src/index.js:19-38`). Replication events are `change`, `paused`, `active`, `denied`, `error`, `complete` and `checkpoint`, and the result carries `doc_write_failures` (pouchdb:`pouchdb-replication/src/replicate.js:38-45`). CouchDB adds `_active_tasks` and the `vdu_rejects` and `vdu_process_time` stats (couchdb:`src/couch/src/couch_query_servers.erl:487`, `couch_db.erl:1010-1013`).

## 15. Testing

The memory adapter (pouchdb:`pouchdb-adapter-memory/src/index.js`) and an integration suite run against a live CouchDB (pouchdb:`tests/integration/test.replication.js`). No fake server and no time control.

## 16. Public API catalog

`new PouchDB(name, opts)` with `put`, `get`, `bulkDocs`, `allDocs`, `changes`, `revsDiff`, `bulkGet`, `replicate.to`/`from`, `sync`, and the statics `PouchDB.replicate(src, target, opts)` / `PouchDB.sync(...)` (pouchdb:`pouchdb-replication/src/index.js:5-26`; `pouchdb-core/src/adapter.js:225-275`, `:372`, `:774`). `pouchdb-merge` exports `merge`, `winningRev`, `collectConflicts`, `collectLeaves`, `compactTree`, `revExists`, `traverseRevTree`, `rootToLeaf`, `findPathToLeaf`, `removeLeafFromTree`, `isDeleted`, `isLocalId` and `latest` (pouchdb:`pouchdb-merge/src/index.js:1-29`).

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

**Steal**

- **Judge the net change, not the trail (§7.2 step 6).** CouchDB validates only new leaves, against the nearest revision the server actually holds. Intermediate client states are never judged and never stored. That is a clean answer for an authority facing a peer's backlog: one verdict per final state of a row, against confirmed state.
- **`oldDoc`/`newDoc`/`userCtx`/`secObj` as four separate arguments (§4).** The stored and proposed documents never mix, and the rule sees the database's security config as data.
- **Content-addressed revisions plus `_revs_diff` (§7.7, §9).** Replay is free, a lost checkpoint costs a cheap rescan, and identical edits deduplicate.
- **Two-sided checkpoints with session history (§9).** Each side keeps a short history, so a one-sided rollback or a failed write is detected and resolved to a common sequence, with no trust in either side alone.
- **Losers are preserved as `_conflicts` (§8),** so a "superseded" write stays inspectable and resolvable instead of vanishing.

**Avoid**

- **No rollback and no durable refusal (§7.4, §7.5).** `denied` is a transient event on one replication object, and the rejected doc stays the local winner forever. This is exactly the silent divergence a verdict record exists to prevent.
- **The refusal class is decided by the rule author's spelling (§7.6).** Only `{forbidden}` and `{unauthorized}` let PouchDB skip a doc. A VDU that throws anything else becomes `unknown_error` and blocks the PouchDB queue forever, while CouchDB's own replicator skips all per-doc errors. The two replicators disagree on the same response.
- **Validation sees the pusher, not the author (§3).** Any relay is judged as itself. Signed authorship is required in a mesh.
- **Default allow (§4).** No VDU means any member writes anything.
- **"Most edits wins" (§8).** A chatty or malicious peer wins conflicts by edit count. Stemming creates spurious conflicts for long-offline peers.
- **Database-level reads only (§4).** Per-document read control is absent, as `_access` shows.

**Open questions**

- (§7.2) If the authority judges only net state, what happens to an intermediate event another peer already folded and acted on? CouchDB never stores intermediates, but a mesh peer may have.
- (§7.5) A later legal edit "heals" a rejected revision. Should a mesh allow that implicitly, or require the edit to name the refused operation, given that an `(author, seq)` refusal is terminal?
- (§8) Is a clock-free deterministic winner, CouchDB's (deleted, depth, hash) rule, preferable to HLC last-writer-wins when the HLC is author-chosen?
