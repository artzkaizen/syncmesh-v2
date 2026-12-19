# Automerge (core + automerge-repo)

| | |
| --- | --- |
| Engine | Automerge (CRDT document engine) plus automerge-repo (Repo, DocHandle, network, storage, sync-server plumbing) |
| Repos | https://github.com/automerge/automerge · https://github.com/automerge/automerge-repo |
| Commits | automerge `07307081183252ed5522f1966d734d4e8329456b` · automerge-repo `f1ee0bb30ed2628904737a2a951d21f8c8712dd5` |
| Clone roots | **[AM]** = `/tmp/automerge-20261005` · **[AR]** = `/tmp/automerge-repo-20261005` |
| Versions | Rust crate `automerge` 0.12.0 ([AM] `rust/automerge/Cargo.toml`); npm `@automerge/automerge` 3.5.0 ([AM] `javascript/package.json`); `@automerge/automerge-repo` and every adapter package 2.6.0-alpha.5 ([AR] `packages/*/package.json`) |

All paths below are prefixed with the clone root tag. `[AR] repo/…` abbreviates
`[AR] packages/automerge-repo/src/…`; `[AR] ws/…` abbreviates
`[AR] packages/automerge-repo-network-websocket/src/…`.

---

## 1. Topology and roles

- **Pure peer-to-peer replicas of documents.** Every `Repo` is the same class; a "sync server" is
  just a `Repo` with storage and a `WebSocketServerAdapter` (Node `ws`) attached. There is no
  server-only code path in the sync logic: `Repo` constructs `NetworkSubsystem`,
  `StorageSubsystem` and `CollectionSynchronizer` identically for everyone ([AR] repo/Repo.ts:101-205).
- The only role distinctions are configuration:
  - `isEphemeral` (default `storage === undefined`) tells *other* peers whether to persist sync
    state for you ([AR] repo/Repo.ts:107, 163-166, 182-187).
  - `sharePolicy` / `shareConfig` decide which peers you proactively announce documents to and
    which peers may access a document ([AR] repo/Repo.ts:121-133, 901-925). The JSDoc on
    `RepoConfig.sharePolicy` states the intended split: "Normal peers typically share generously
    with everyone … A server only syncs documents that a peer explicitly requests by ID"
    ([AR] repo/Repo.ts:808-812).
- **Nobody is authoritative.** The Automerge core merges any causally-complete change it receives
  ([AM] `rust/automerge/src/op_set2/change/batch.rs:841-898`); there is no notion of an
  authority in either repo. Authority-like behaviour is limited to (a) refusing to sync a document
  with a peer (§4), and (b) the core's read-only sync state, which is not wired into the Repo (§7).
- **Processes:** a browser tab / Node process each run one `Repo`. Multi-tab is done by running a
  Repo per tab connected via `BroadcastChannelNetworkAdapter`, or one Repo in a SharedWorker
  connected via `MessageChannelNetworkAdapter` with `useWeakRef` ([AR]
  `packages/automerge-repo-network-messagechannel/src/index.ts:183-195`).
- **Relaying:** documents are relayed naturally (a server syncs doc D with A and with B, so A's
  changes reach B). Ephemeral messages are explicitly re-forwarded to every other eligible peer
  with dedupe by `(senderId, sessionId, count)` ([AR] repo/synchronizer/DocSynchronizer.ts:866-897).
- **Keyhive / Beelay / Subduction status.** No Keyhive or Beelay code exists in either clone. The
  only references are two comments marking hooks reserved for it: the hidden async `create2` and
  `idFactory` ("This is all really in service of wiring up keyhive", [AR] repo/Repo.ts:473-495,
  885-890). The core JS package has *experimental, `@hidden`* "fragment"/"commit"/"bundle" APIs
  whose doc comments say they produce shapes "expected by Subduction's `addCommits` /
  `addFragments` path" (`getFragmentMetadata`, `bundleFragmentMetadata`, `getCommits`,
  `getFragments`, `addCommits`, `addFragments`, `saveBundle`, `readBundle`; [AM]
  `javascript/src/implementation.ts:1910-2095`). So the successor sync protocol (Subduction,
  sedimentree-style fragments) is being prepared in the core, but no transport/auth layer for it is
  in these clones — **UNVERIFIED** beyond those comments.

## 2. Data model and schema

- **Unit of sync = a document**, addressed by `AutomergeUrl` = `automerge:` + bs58check(16-byte
  UUIDv4) ([AR] repo/AutomergeUrl.ts:24, 194-197; types in [AR] repo/types.ts). The id is
  generated **client-side, randomly** by `Repo.create` ([AR] repo/Repo.ts:444-460). URLs may carry
  `#heads` (pinned view) and `/path` segments (sub-handle) ([AR] repo/AutomergeUrl.ts:47-50).
- **Inside a document: a JSON-like tree.** Object types are `Map`, `Table` (alias of map, legacy),
  `List`, `Text` ([AM] `rust/automerge/src/types.rs:171-181`). Scalars: `Bytes, Str, Int, Uint,
  F64, Counter, Timestamp, Boolean, Null`, plus `Unknown { type_code, bytes }` "a value from a
  future version of automerge" ([AM] `rust/automerge/src/value.rs:519-534`). Text supports marks
  (`mark`/`unmark`/`marks`) and blocks (`splitBlock`, `joinBlock`, `updateBlock`, `spans`,
  `updateSpans`) ([AM] `javascript/src/implementation.ts:1542-1870`). JS has `Counter`,
  `ImmutableString` (formerly `RawString`), `Int`, `Uint`, `Float64` wrappers
  ([AM] `javascript/src/implementation.ts:28-46, 111, 1897-1901`).
- **Ids of objects** are `OpId`s (counter, actor) created by the op that made the object; actor ids
  are 16 random bytes by default (`ActorId::random()` uses `getrandom`, [AM]
  `rust/automerge/src/types.rs:64-66`; `Automerge::new` seeds `Actor::Unused(ActorId::random())`,
  [AM] `rust/automerge/src/automerge.rs:267-274`). Since 0.12.0 there is also an **Author**: opaque
  bytes mapped 1-to-N to actors, stored in the extra bytes of the actor's first change
  ([AM] `rust/automerge/src/author.rs:7-40`, `rust/CHANGELOG.md` 0.12.0 "Added"). Author is
  self-asserted (no signature).
- **Relationships**: none in the engine. Cross-document links are by storing an `AutomergeUrl`
  string inside a document ([AR] repo/types.ts JSDoc on `DocumentId`). No referential integrity.
- **Schema: none.** There is no declaration of shape; TypeScript generics on `DocHandle<T>` are
  compile-time only. `from()` runs `validateForBatchInsert` only to check values are representable
  ([AM] `javascript/src/implementation.ts:418-430`).
- **Schema evolution (N vs N+1):** nothing in code manages it. What the code *does* give:
  - Unknown scalar types round-trip as `ScalarValue::Unknown` so an older binary does not lose a
    newer value ([AM] `rust/automerge/src/value.rs:528-532`).
  - Forward-compatible sync message flags (§9) and `Unknown` change-chunk handling in storage.
  - The application must write migration code that runs inside `change()` after load; two peers
    running the same migration concurrently produce two independent sets of ops (both apply, map
    keys LWW, list inserts duplicate). A known workaround is generating the initial/migration change
    with a fixed actor id and timestamp so it hashes identically on every peer (`init({actor})` /
    `from(state, actor)` accept an actor, [AM] `javascript/src/implementation.ts:206-222, 418`;
    `ChangeOptions.time` controls the timestamp, lines 129-139). That pattern is **UNVERIFIED** as
    a documented recommendation in these clones; the API just permits it.

## 3. Identity and auth

- **No credential anywhere in the sync stack.** A peer identifies itself by `PeerId`, a string it
  chooses: default `"peer-" + Math.random().toString(36).slice(4)` ([AR] repo/Repo.ts:59-61).
- **WebSocket handshake**: the client sends `{type:"join", senderId, peerMetadata,
  supportedProtocolVersions}` and the server answers `{type:"peer", senderId, peerMetadata,
  selectedProtocolVersion, targetId}` or `{type:"error", message}` ([AR] ws/messages.ts).
  `peerMetadata` is `{ storageId?, isEphemeral? }` ([AR] repo/network/NetworkAdapterInterface.ts:14-17).
  Nothing is verified: the server takes `senderId` at face value
  ([AR] ws/WebSocketServerAdapter.ts:191-225).
  - **Impersonation hazard:** a `join` with a `senderId` that already has an open socket *closes the
    existing socket* and replaces it ([AR] ws/WebSocketServerAdapter.ts:193-203). After that, any
    message whose `senderId` doesn't match the socket's registered peer is dropped
    ([AR] ws/WebSocketServerAdapter.ts:227-229) — this binds a socket to one id but does not prove
    the id.
- **The client adapter takes only a URL** — `new WebSocketClientAdapter(url, retryInterval = 5000)`
  ([AR] ws/WebSocketClientAdapter.ts:55-58). Any auth has to ride on the URL (query string) or a
  cookie at the HTTP upgrade, checked by the app's own HTTP server before handing the socket to
  `ws`. No hook for that exists in these packages.
- **Token refresh:** n/a — no tokens. Reconnect re-sends `join` with the same id
  ([AR] ws/WebSocketClientAdapter.ts:103-108, 138-145).
- **Better Auth / Clerk integration:** none in code. You would gate the WebSocket upgrade, then map
  the authenticated user to a PeerId inside a custom `shareConfig.access` (shown in §4).
- **Device identity and keys:** `StorageId` = a UUIDv4 persisted once per storage adapter under key
  `["storage-adapter-id"]` ([AR] repo/storage/StorageSubsystem.ts:64-72). It identifies a *disk*,
  not a user, and is used to key persisted sync state. No keys, no signatures; change hashes are
  SHA-256 of the change chunk ([AM] `rust/automerge/src/storage/chunk.rs:8, 306`) giving
  integrity, not authenticity. Keyhive (group key management) is not present (§1).

## 4. Permissions

- **Where declared:** one TypeScript object passed to the Repo:

  ```ts
  const repo = new Repo({
    network: [new WebSocketServerAdapter(wss)],
    storage: new NodeFSStorageAdapter("./data"),
    shareConfig: {
      announce: async (peerId, documentId) => false,          // don't push docs unprompted
      access:   async (peerId, documentId) => allowed(peerId, documentId),
    },
  })
  ```

  `ShareConfig = { announce: SharePolicy; access: (peerId, documentId?) => Promise<boolean> }`
  ([AR] repo/Repo.ts:901-925). Legacy `sharePolicy` maps to `{ announce: sharePolicy, access: true }`
  and you may not pass both ([AR] repo/Repo.ts:121-133). Both are marked `@experimental`
  ([AR] repo/Repo.ts:814-823).
- **Evaluation model: per (peer, document), whole-document.** `#resolveSharePolicy` calls both
  callbacks and folds them into four states ([AR] repo/synchronizer/DocSynchronizer.ts:365-376):

  ```ts
  if (announce) return "announce"
  if (access && hasRequested) return "announce"
  if (access) return "share"
  return "denied"
  ```

  Concurrency of these async callbacks is capped by `sharePolicyConcurrency` (default 10)
  ([AR] repo/synchronizer/DocSynchronizer.ts:35; repo/Repo.ts:873-883).
- **Enforcement point:** in `DocSynchronizer` before applying or sending:
  - Inbound sync from a `denied` peer is **not applied**; a `doc-unavailable` is sent back
    ([AR] repo/synchronizer/DocSynchronizer.ts:797-806).
  - Messages queued while sync state loads are answered with `doc-unavailable` if the resolved
    state is `denied` ([AR] repo/synchronizer/DocSynchronizer.ts:589-605).
  - Outbound sync and ephemeral fan-out skip denied peers ([AR]
    repo/synchronizer/DocSynchronizer.ts:651, 668-704).
  - A static `denylist: AutomergeUrl[]` short-circuits any message for those docs with
    `doc-unavailable` and a `doc-denied` metric ([AR] repo/synchronizer/CollectionSynchronizer.ts:204-213).
- **Read/write asymmetry: none.** `access` is a single boolean. A peer with access can both read the
  whole document and write any change to it; a peer without access can do neither. There is no
  per-path, per-field, per-change or per-author rule in the Repo. (The core's `SyncState.readOnly`
  would give "read but not write" per peer/doc, but the Repo never sets it — `grep readOnly` in
  [AR] `packages/automerge-repo/src` returns nothing; core API in §7.)
- **Default:** allow. `#shareConfig` defaults to `{ announce: truePromiseFactory, access:
  truePromiseFactory }` ([AR] repo/Repo.ts:86-89).
- **Context variables:** only `peerId` and `documentId`. No user, no claims, no change contents.
  Since `peerId` is self-asserted (§3), the app must bind authenticated identity to the socket
  itself (e.g. its own PeerId registry keyed by the upgrade request) — nothing in the packages helps.
- **Re-evaluation:** `repo.shareConfigChanged()` re-runs the policy for every doc and peer; peers
  who lose access and had requested get `doc-unavailable` ([AR] repo/Repo.ts:789-791;
  repo/synchronizer/DocSynchronizer.ts:316-345). Access already granted cannot be "unsent".
- **Reusable building blocks:** none beyond plain async functions.

## 5. Reads and lookups

- **Lookup is by document id only.** `await repo.find<T>(url)` returns a ready `DocHandle<T>`
  ([AR] repo/Repo.ts:570-582); `repo.findWithProgress(url)` returns a `DocumentProgress` with
  `peek()`/`subscribe()` over `QueryState = loading | ready | unavailable | failed`
  ([AR] repo/DocumentQuery.ts:23-52; repo/Repo.ts:524-559). Readiness is computed from *sources*
  (`storage`, `automerge-sync`) each `pending | ready | unavailable`
  ([AR] repo/DocumentQuery.ts:296-324).
- **Within a document** you read plain JS: `handle.doc()` returns an immutable `A.Doc<T>` snapshot
  (or the scoped subtree for a sub-handle) ([AR] repo/DocHandle.ts:192-204). There is no query
  language, no index, no unique-key lookup, no join, no ordering/pagination beyond array order.
- **Sub-handles:** `handle.sub("todos", 0, "title")` returns a DocHandle scoped to a path
  (experimental) ([AR] repo/DocHandle.ts:608-690; repo/subdoc-handles/).
- **Time travel:** `handle.view(heads)`, `handle.history()`, `handle.diff(a, b)`,
  `handle.metadata(changeHash)` ([AR] repo/DocHandle.ts:234-380); core `view`, `diff`, `diffPath`,
  `getHistory` ([AM] `javascript/src/implementation.ts:308, 1088-1160`).
- **Live updates:** `handle.on("change", ({ doc, patches, patchInfo, scopeReplaced }) => …)`
  ([AR] repo/DocHandle.ts:1192-1240). Emitted synchronously from `Document.applyMutation`, which
  diffs before/after heads with `A.diff` and dispatches only if heads moved
  ([AR] repo/Document.ts:74-90). Granularity is a `Patch[]` of `put | del | insert | splice | inc |
  mark | conflict …` with JSON paths ([AM] `rust/automerge/src/patches/patch.rs:35-72`). Identity
  preservation: the JS proxy layer returns new frozen objects for changed paths only (structural
  sharing) — **UNVERIFIED** in detail; `applyPatch(es)` helpers exist
  ([AM] `javascript/src/implementation.ts:122`).
- **First delivery:** `find` resolves when storage has loaded or a peer has supplied the doc, or
  rejects with "unavailable" when every source says so ([AR] repo/DocumentQuery.ts:312-324). React
  `useDocument` builds on this ([AR] `packages/automerge-repo-react-hooks/src/index.ts`).
- **Partial replication:** per-document only. A peer holds a document fully (all history) or not
  at all. There are no shapes/buckets inside a document. "Collections" are an app convention (a
  doc containing URLs of other docs).

## 6. Writes

- **API:**

  ```ts
  handle.change(d => { d.todos.push({ title: "x", done: false }) }, { message: "add" })
  handle.changeAt(heads, d => { … })        // returns UrlHeads | undefined
  handle.merge(otherHandle)
  const h = repo.create<T>({ todos: [] })    // sync, returns DocHandle
  ```

  ([AR] repo/DocHandle.ts:447-527; repo/Repo.ts:444-460). Core: `A.change(doc, opts?, fn)`,
  `A.changeAt`, `A.emptyChange`, `A.from` ([AM] `javascript/src/implementation.ts:418-760`).
- **Optimistic:** there is nothing else — a change is applied to the local doc immediately and is
  final locally. `change` returns `void`; the snapshot updates synchronously and fires `change`.
- **Transactions/batching:** one `change` callback = one Automerge change (one hash, one seq per
  actor). Rust has `transact`, `transaction`, `AutoCommit` ([AM] `rust/automerge/src/automerge.rs`
  method list; `rust/automerge/src/autocommit.rs`). Cross-document transactions do not exist.
- **Id generation:** document ids client-side UUIDv4 (§2); list element and object ids are OpIds.
  `create2` + `idFactory` (hidden) allow async custom doc ids for Keyhive ([AR] repo/Repo.ts:473-495).
- **Persistence and send are asynchronous side effects:** `heads-changed` triggers a throttled
  `saveDoc` (`saveDebounceRate`, default 100 ms) in `StorageSource`
  ([AR] repo/StorageSource.ts:39-45, 90-100; repo/Repo.ts:110); `DocSynchronizer` sends sync
  messages to interested peers debounced by `syncDebounceRate = 100`
  ([AR] repo/synchronizer/DocSynchronizer.ts:113-114). `repo.flush()` awaits saves
  ([AR] repo/Repo.ts:715-747). There is no per-write ack/promise from a peer.

## 7. Backend ingest, rejection and rollback

**How a write reaches a sync server.** Bytes over the transport: the WebSocket server adapter
CBOR-decodes the frame ([AR] ws/WebSocketServerAdapter.ts:163-171), and emits a `RepoMessage` of
type `sync` (or `request` for the first message from a peer that lacks the doc) carrying an
Automerge sync message in `data` ([AR] repo/network/messages.ts `SyncMessage`/`RequestMessage`).
The sync message holds `{ heads, need, have: [{lastSync, bloom}], changes: ChunkList, flags }`
([AM] `rust/automerge/src/sync.rs:520-547`).

**Validation order (server = any Repo), with code:**

1. Frame decode — CBOR failure closes the socket ([AR] ws/WebSocketServerAdapter.ts:164-171).
2. Handler exceptions (e.g. CBOR `null`) close the socket ([AR] ws/WebSocketServerAdapter.ts:179-235).
3. `join` handling / protocol version: unsupported → `{type:"error", message:"unsupported protocol
   version"}` then close ([AR] ws/WebSocketServerAdapter.ts:205-216). Non-join messages from a
   socket not registered to that `senderId` are dropped ([AR] ws/WebSocketServerAdapter.ts:227-229).
4. `NetworkSubsystem` drops non-`RepoMessage` shapes with a warning; ephemeral messages are deduped
   by monotonic `count` per `(senderId, sessionId)` ([AR] repo/network/NetworkSubsystem.ts:70-95).
5. `Repo` wraps `#receiveMessage` in try/catch so a malformed message is logged, not fatal
   ([AR] repo/Repo.ts:254-268).
6. `CollectionSynchronizer.receiveMessage`: missing `documentId` throws (caught at 5); `denylist`
   → `doc-unavailable` ([AR] repo/synchronizer/CollectionSynchronizer.ts:192-213); otherwise
   `ensureQuery` creates the doc on demand — **any peer can make a server instantiate any document
   id** ([AR] repo/synchronizer/CollectionSynchronizer.ts:215-220; repo/Repo.ts:344-371).
7. Unknown sender → `addPeer` with the message queued until persisted sync state loads and the
   share policy resolves ([AR] repo/synchronizer/CollectionSynchronizer.ts:231-239, 279-291).
8. Share policy → `denied` peers get `doc-unavailable`, sync data not applied
   ([AR] repo/synchronizer/DocSynchronizer.ts:589-605, 797-806).
9. `A.receiveSyncMessage(doc, syncState, data)` inside `handle.update`
   ([AR] repo/synchronizer/DocSynchronizer.ts:808-846). In Rust `receive_sync_message_inner`:
   records peer capabilities / `READ_ONLY` flag; **if `sync_state.read_only` the changes are
   skipped**; else `load_incremental_log_patches` ([AM] `rust/automerge/src/sync.rs:386-428`).
10. `load_incremental` parses change chunks with checksum/hash verification
    (`VerificationMode::Check`); a *partially* corrupt payload logs `partial load` and applies the
    chunks that parsed ([AM] `rust/automerge/src/automerge.rs:1033-1069`).
11. Batch apply: dedupe by hash; reject the whole batch with `DuplicateSeqNumber` if an actor's seq
    is reused (and drop the queued branch from that seq), `DuplicateAuthor` if an author is assigned
    twice; changes whose deps are missing are **queued**, not rejected, and applied in topological
    order when ready ([AM] `rust/automerge/src/op_set2/change/batch.rs:841-898`;
    `rust/automerge/src/change_queue.rs:1-40`).

**Can it reject?** Only coarsely:

| Mechanism | Granularity | Author is told? | Code |
| --- | --- | --- | --- |
| `shareConfig.access → false` | peer × document, read **and** write | `doc-unavailable` message (indistinguishable from "not found") | [AR] repo/synchronizer/DocSynchronizer.ts:797-806 |
| `denylist` | document, everyone | `doc-unavailable` | [AR] repo/synchronizer/CollectionSynchronizer.ts:204-213 |
| Core `SyncState.readOnly` | peer × document, writes only | `READ_ONLY` flag in our next sync message; the peer then stops sending changes (`is_peer_read_only`) | [AM] `rust/automerge/src/sync/state.rs:64-77, 101-106, 159-183`; `rust/automerge/src/sync.rs:200-203, 255-258`; JS `initSyncState({ readOnly: true })` [AM] `javascript/src/implementation.ts:1307-1316` |
| Structural invalidity (bad checksum, duplicate seq/author) | whole incoming batch | No message. `receiveSyncMessage` throws; the Repo logs it ([AR] repo/Repo.ts:262-268) | [AM] batch.rs:861-882 |
| Close socket | connection | socket closes | [AR] ws/WebSocketServerAdapter.ts:168-170, 232-235 |

There is **no hook to inspect a change's content and refuse it** — no "beforeApply", no per-change
callback in Repo or DocSynchronizer. An app could implement one by forking the Repo: decode the
sync message (`A.decodeSyncMessage`), `A.decodeChange` each chunk, run rules, and refuse. Even then,
refusing a change means refusing every later change that depends on it (hash DAG), and the
sender's sync state will keep re-advertising it.

**What the author sees.** Nothing per write. `change()` returned `void` and the local doc already
contains the change. Possible signals are: `doc-unavailable` (doc treated as unavailable for that
peer), the peer's heads never including your heads (observable via `handle.getSyncInfo(storageId)` /
`remote-heads` events, [AR] repo/DocHandle.ts:414-422, 1264-1270), or `peerReadOnly` on the sync
state (core only).

**Rollback / rebase of optimistic state.** None. CRDT changes are permanent in the author's
history. The only "undo" is a new change that overwrites the values (e.g. compute the inverse from
`A.diff(doc, after, before)`), or forking with `A.view`/`fork_at` and abandoning the doc. There is
no undo manager in either repo (**UNVERIFIED** that none exists in another Automerge package).

**Queue after rejection.** There is no queue; there is per-peer sync state. With `readOnly` the
remote stops sending; when switched back to read-write, `set_read_only(false)` resets state and
sends `SYNC_RESET` so the peer resends everything previously ignored
([AM] `rust/automerge/src/sync/state.rs:159-176`; `rust/automerge/src/sync.rs:260-276`). With
`denied`, sync just stops; the author keeps the change forever and will push it to any other peer
that accepts it (and that peer can relay it back to the server through a different path if that
path is allowed). A rejected change is therefore not "dropped", only "not accepted here".

**Idempotency/dedup.** Changes are content-addressed (SHA-256 hash) and deduped
(`has_change(hash) || seen.contains(hash) → continue`, [AM] batch.rs:861-865). `apply_changes` is
documented idempotent ([AM] `rust/automerge/src/automerge.rs:1093-1103`). Sync state tracks
`sent_hashes` to avoid resending ([AM] `rust/automerge/src/sync.rs:218-224, 253`).

**Direct writes to the backend DB.** The server's "database" is the `StorageAdapter`, a key-value
store of opaque Automerge chunks (§10). Writing rows there directly is impossible in a meaningful
way; a server process must open the doc (`repo.find`) and `handle.change(...)` like any peer,
producing changes under the server's actor id. That *is* the supported "server write" and it syncs
normally. Projecting documents into SQL rows is outside both repos.

## 8. Conflict resolution and merge

- **Pure CRDT, operation-based, with a hash DAG of changes** (each change lists `deps`;
  [AM] `rust/automerge/src/change.rs:86-94`). Merge = union of change sets; state is a deterministic
  function of the op set.
- **Maps:** multi-value register. All concurrent `put`s are kept; the visible winner is the op with
  the greatest `OpId`, compared by `(counter, actor)` ([AM] `rust/automerge/src/types.rs:430-444`).
  Losers are visible via `A.getConflicts(doc, prop)` ([AM] `javascript/src/implementation.ts:977-990`)
  and as `conflict` flags in patches. This is "LWW by Lamport counter" — not wall-clock; the change
  `time` is "purely advisory, not used in conflict resolution"
  ([AM] `javascript/src/implementation.ts:132-136`).
- **Delete vs update:** a delete removes the ops it has seen (successor set); a concurrent update
  survives (update-wins) — follows from the succ model in `op_set2/op.rs` (**UNVERIFIED** line-level).
- **Lists/Text:** RGA-style sequence with element ids = OpIds; concurrent inserts at the same
  position ordered by OpId. No move operation exists (`Transactable` has `insert`, `delete`,
  `splice`, `splice_text`, `mark`, `split_block`…, no `move`; [AM]
  `rust/automerge/src/transaction/transactable.rs`). Moving an element = delete + insert (duplicates
  under concurrent moves).
- **Rich text:** marks over ranges with expand semantics (Peritext-style), blocks as embedded
  objects ([AM] `rust/automerge/src/marks.rs`; JS mark/block API lines 1609-1870).
- **Counters:** `Counter` scalar with `increment` ops that commute; `increment` on a non-counter is
  an error ([AM] `rust/automerge/src/error.rs:61`).
- **Granularity:** per map key / per list element / per character.

## 9. Sync protocol

Two layers:

**(a) Automerge sync protocol (core)** — bloom-filter based reconciliation per (doc, peer)
([AM] `rust/automerge/src/sync.rs:1-69`):

- Message: `heads`, `need` (explicit hashes), `have: [{ last_sync, bloom }]`, `changes`
  (`ChunkList`, V1 = one chunk per change, V2 = single document chunk), `flags`
  ([AM] sync.rs:520-547, 140-163). First byte `0x42` (V1) or `0x43` (V2) (sync.rs:135-136).
  Capabilities are negotiated by appending flags to a V1 message (sync.rs:512-519, 795-806).
- `generate_sync_message`: computes `need` from missing deps of the peer's heads, builds a bloom of
  changes since `shared_heads`, picks changes not in the peer's bloom; **if sending more than 1/3 of
  the doc and the peer supports V2, sends a whole compressed `save()` instead**; returns `None` when
  nothing to say or a message is in flight (sync.rs:167-288).
- Reset: if the peer's `last_sync` refers to changes we don't have, send `Message::reset`
  (sync.rs:196-206); empty `heads` from a peer means "I lost my data" → full resync (sync.rs:440-447).
- `SyncState` is persistable (`encodeSyncState`/`decodeSyncState`) so reconnecting peers resume
  from `shared_heads` ([AM] `javascript/src/implementation.ts:1183-1200`; repo persists it per
  `(documentId, storageId)` for non-ephemeral peers, [AR] repo/storage/StorageSubsystem.ts:330-356;
  repo/Repo.ts:182-188).

**(b) Repo message envelope** (CBOR): `sync`, `request`, `doc-unavailable`, `ephemeral`,
`remote-subscription-change`, `remote-heads-changed` ([AR] repo/network/messages.ts). Plus the
WebSocket-only `join`/`peer`/`error` ([AR] ws/messages.ts) with protocol version `"1"`
([AR] ws/protocolVersion.ts).

- **Initial catch-up vs live:** identical; a new peer starts with an empty or loaded `SyncState` and
  converges with the same loop. `DocSynchronizer.#evaluate` orders the dance: wait for network
  ready, don't send `unavailable` to requesters until all suppliers answered, etc.
  ([AR] repo/synchronizer/DocSynchronizer.ts:91-112).
- **Remote heads gossip (experimental):** `enableRemoteHeadsGossiping` lets a peer subscribe to
  another storage's heads for docs to show "synced to server" ([AR] repo/Repo.ts:216-331).
- **Gaps / resumption:** changes with missing deps wait in the change queue (§7); the next sync
  round `need`s them.
- **Compaction / GC:** history is never discarded by the engine. `save()` compacts the *encoding*
  (columnar, compressed document chunk); deleted ops remain (tombstones are needed for merge).
  Storage compaction in the Repo rewrites many incremental chunks into one snapshot (§10).
  `anonymize` exists for producing shareable test docs ([AM] `javascript/src/implementation.ts:365`).
- **Partial sync:** n/a inside a document; `request` is the per-document subscription.

## 10. Storage

- **Adapter contract** (key = `string[]`): `load, save, remove, loadRange(prefix), removeRange(prefix),
  close?` ([AR] repo/storage/StorageAdapterInterface.ts).
- **Layout** ([AR] repo/storage/StorageSubsystem.ts):
  - `[docId, "snapshot", sha256(heads)]` — full `A.save(doc)` (286-328)
  - `[docId, "incremental", sha256(bytes)]` — `saveSince(lastSavedHeads)` (239-284; key line 266)
  - `[docId, "sync-state", storageId]` — encoded `SyncState` per remote storage (330-356)
  - `["storage-adapter-id"]` — this storage's UUID (64-72)
- **Compaction rule:** write incrementals until total incremental bytes ≥ snapshot bytes (or
  snapshot < 1 KiB), then write a new snapshot and delete the older chunks
  (`return snapshotSize < 1024 || incrementalSize >= snapshotSize`, line 395; `#saveTotal` 286-328).
  Load = `loadRange(snapshot)` + `loadRange(incremental)` concatenated and `A.load`ed (134-171).
  Content-addressed keys make concurrent writers from multiple tabs safe (they write different
  keys or the same bytes).
- **Shipped adapters:** IndexedDB (`new IndexedDBStorageAdapter(database = "automerge", store =
  "documents")`, [AR] `packages/automerge-repo-storage-indexeddb/src/index.ts:55-66`), Node FS
  (`new NodeFSStorageAdapter(baseDirectory = "automerge-repo-data")`, [AR]
  `packages/automerge-repo-storage-nodefs/src/index.ts:37-61`), in-memory `DummyStorageAdapter`
  ([AR] repo/helpers/DummyStorageAdapter.ts). No SQLite/OPFS adapter in this repo.
- **What is persisted:** the change log in compressed form (state is derived on load). The server
  stores exactly the same thing as clients.

## 11. Offline and durability

- **Offline writes/reads:** always local; a doc in storage is readable with no network
  (`storage` source becomes `ready`). Writes accumulate as changes and sync on reconnect.
- **Restart recovery:** documents reload from snapshot + incrementals; persisted per-peer
  `SyncState` resumes efficient sync ([AR] repo/Repo.ts:182-188). A crash inside the 100 ms save
  throttle loses the last unsaved changes locally (they may already have been sent to a peer, which
  will send them back) — inferred from [AR] repo/StorageSource.ts:39-45, 90-100.
- **Shutdown:** `repo.shutdown()` flushes (bounded by `flushConcurrency`, default 20), disconnects,
  closes storage ([AR] repo/Repo.ts:762-783).
- **Multi-tab:** each tab runs a Repo; `BroadcastChannelNetworkAdapter({ channelName, peerWaitMs })`
  connects them with an `arrive`/`welcome`/`leave` handshake ([AR]
  `packages/automerge-repo-network-broadcastchannel/src/index.ts:27-34, 95-125`). They may share
  the same IndexedDB (content-addressed keys, see §10). Alternative: SharedWorker + MessageChannel.

## 12. Transports

- **WebSocket** client/server ([AR] ws/), CBOR frames, server keepalive ping every 5 s terminating
  sockets that missed a pong ([AR] ws/WebSocketServerAdapter.ts:55-58, 93-105).
- **Reconnect:** fixed interval, no exponential backoff: on close, `setTimeout(connect,
  retryInterval)` and a `setInterval` retry while the socket is not open (default 5000 ms)
  ([AR] ws/WebSocketClientAdapter.ts:55-58, 80-84, 111-124). The adapter forces itself `ready` after
  1 s even without a server ack so documents don't hang ([AR] ws/WebSocketClientAdapter.ts:94-100).
  Sends on a non-open socket are dropped with a log ([AR] ws/WebSocketClientAdapter.ts:180-186) —
  safe because the sync protocol re-derives what to send.
- **BroadcastChannel**, **MessageChannel** adapters (in-browser).
- **P2P (WebRTC, BLE, LAN):** none in this repo; the `NetworkAdapterInterface`
  (`connect, send, disconnect, isReady, whenReady` + events `peer-candidate`, `peer-disconnected`,
  `message`, `close`) is small enough to write one ([AR] repo/network/NetworkAdapterInterface.ts:30-69).
  The sync protocol assumes "a reliable in-order stream between two peers"
  ([AM] `rust/automerge/src/sync.rs:3-5`).
- **Multiple adapters:** a peer is bound to the adapter it was first seen on; messages for that
  peer arriving through another adapter are dropped as "stale" ([AR] repo/network/NetworkSubsystem.ts:90-98).

## 13. Presence, ephemeral state and blobs/files

- **Ephemeral:** `handle.broadcast(anyCborValue)` / `handle.on("ephemeral-message", …)`; not
  persisted, gossiped to all peers who may receive the doc, deduped by `(senderId, sessionId,
  count)` ([AR] repo/DocHandle.ts:561-572; repo/network/NetworkSubsystem.ts:70-95;
  repo/synchronizer/DocSynchronizer.ts:851-897).
- **Presence:** `new Presence({ handle }).start({ initialState, heartbeatMs, peerTtlMs })`,
  `getPeerStates()`, `getLocalState()`, `stop()`; heartbeats every 15 s, TTL 45 s, `goodbye` on stop
  ([AR] repo/presence/Presence.ts:32-198; repo/presence/constants.ts). React: `usePresence`,
  `useLocalAwareness`, `useRemoteAwareness` ([AR] `packages/automerge-repo-react-hooks/src/index.ts`).
- **Blobs/files:** no blob API. Binary goes into a document as `Bytes` scalars (and lives in history
  forever); the storage compaction comment even mentions "imported NPM modules, images"
  ([AR] repo/storage/StorageSubsystem.ts:389-394). No content-addressed blob store, no lazy fetch.

## 14. Errors, observability and devtools

- **Errors:** Rust `AutomergeError` enum (duplicate seq/actor/author, invalid obj id, invalid op,
  missing deps, …) ([AM] `rust/automerge/src/error.rs:9-80`); surfaced to JS as thrown `Error`/
  `RangeError`. Repo-level failures are mostly logged, not thrown (inbound message errors,
  share-policy errors, storage errors; [AR] repo/Repo.ts:237-240, 262-268, 613-620). `repo.flush()`
  throws `AggregateError` ([AR] repo/Repo.ts:741-746).
- **Telemetry:** `repo.on("doc-metrics", …)` with `doc-loaded`, `doc-saved`, `doc-compacted`,
  `receive-sync-message`, `generate-sync-message` (with `durationMillis`), `doc-denied`
  ([AR] repo/Repo.ts:137-147, 213-214; repo/synchronizer/DocSynchronizer.ts:715-722, 808-820);
  `repo.metrics()` returns per-doc peers and `{numOps, numChanges}` ([AR] repo/Repo.ts:785-787).
- **Logging:** `debug` namespaces; `setLoggerFactory(f)` swaps in your logger ([AR] repo/Logger.ts:4-63).
- **Inspectors:** `A.dump`, `A.inspectChange`, `A.stats`, `A.releaseInfo`, `A.anonymize`
  ([AM] `javascript/src/implementation.ts:365, 1355-1530`). No GUI devtools in these repos.

## 15. Testing

- `DummyNetworkAdapter`, `DummyStorageAdapter` (in-memory) ([AR] repo/helpers/).
- **Shipped acceptance suites** for adapter authors: `runNetworkAdapterTests(setup, title?)` and
  `runStorageAdapterTests(setup, title?)` exported under `@automerge/automerge-repo/helpers/*.js`
  ([AR] repo/helpers/tests/network-adapter-tests.ts:29; storage-adapter-tests.ts:24;
  `packages/automerge-repo/package.json` exports `"./helpers/*.js"`). `flushGC`/`waitForGC` for
  leak tests ([AR] repo/helpers/tests/flushGC.ts:90-123).
- Rust `automerge-test` crate: `new_doc`, `new_doc_with_actor`, `sorted_actors`, `assert_doc!`,
  `assert_obj!`, `map!`, `list!` ([AM] `rust/automerge-test/src/lib.rs:11-174`). Fuzz/edit-trace
  benches in `rust/edit-trace`, `rust/benchmark-battery`.
- No time control (Presence uses real timers), no fake server; tests compose Repos with
  MessageChannel pairs.

## 16. Public API catalog

### `@automerge/automerge` 3.5.0 (`.` and `./slim`; `next` is an alias namespace)

From [AM] `javascript/src/index.ts` (`export * from "./implementation.js"; export * as next`) and
`javascript/src/implementation.ts`:

| Export | Signature (as declared) | Purpose |
| --- | --- | --- |
| `init` | `init<T>(_opts?: ActorId \| InitOptions<T>): Doc<T>` | empty doc |
| `from` | `from<T extends Record<string, unknown>>(initialState: T \| Doc<T>, _opts?: ActorId \| InitOptions<T>): Doc<T>` | doc from value |
| `change` | `change<T>(doc: Doc<T>, options: string \| ChangeOptions<T> \| ChangeFn<T>, callback?: ChangeFn<T>): Doc<T>` | local change |
| `changeAt` | `changeAt<T>(doc, scope: Heads, options, callback): ChangeAtResult<T>` | change as if at heads |
| `emptyChange` | `emptyChange<T>(doc: Doc<T>, options: string \| ChangeOptions<T> \| void)` | empty change |
| `view` | `view<T>(doc: Doc<T>, heads: Heads): Doc<T>` | read-only historical view |
| `clone` | `clone<T>(doc: Doc<T>, _opts?: ActorId \| InitOptions<T>): Doc<T>` | copy with new actor |
| `anonymize` | `anonymize<T>(doc: Doc<T>): Doc<Record<string, unknown>>` | scrub for sharing |
| `free` | `free<T>(doc: Doc<T>)` | free wasm memory |
| `load` | `load<T>(data: Uint8Array, _opts?: ActorId \| InitOptions<T>): Doc<T>` | load bytes |
| `loadIncremental` | `loadIncremental<T>(doc: Doc<T>, data: Uint8Array, opts?: ApplyOptions<T>): Doc<T>` | apply chunks |
| `save` / `saveIncremental` / `saveSince` | `(doc) => Uint8Array` / `(doc) => Uint8Array` / `(doc, heads) => Uint8Array` | encode |
| `merge` | `merge<T>(local: Doc<T>, remote: Doc<T>): Doc<T>` | merge two docs |
| `getActorId` | `getActorId<T>(doc: Doc<T>): ActorId` | actor |
| `getAuthor` / `getAuthors` / `getAuthorForActor` / `getActorsForAuthor` | `(doc[, actor\|author])` | author mapping (0.12) |
| `getConflicts` | `getConflicts<T>(doc: Doc<T>, prop: Prop): Conflicts \| undefined` | all concurrent values |
| `getLastLocalChange` | `(doc) => Change \| undefined` | last local change bytes |
| `getObjectId` | `getObjectId(doc: any, prop?: Prop): ObjID \| null` | object id |
| `getChanges` / `getAllChanges` / `getChangesSince` / `getChangesMetaSince` | change extraction | |
| `applyChanges` | `applyChanges<T>(doc: Doc<T>, changes: Change[], opts?: ApplyOptions<T>): [Doc<T>]` | apply raw changes |
| `getHistory` | `getHistory<T>(doc: Doc<T>): State<T>[]` | per-change states |
| `diff` / `diffPath` | `diff(doc, before: Heads, after: Heads): Patch[]` | patches between heads |
| `equals` | `equals(val1: unknown, val2: unknown): boolean` | deep equal |
| `initSyncState` | `initSyncState(options?: { readOnly?: boolean }): SyncState` | per-peer state |
| `generateSyncMessage` | `generateSyncMessage<T>(doc: Doc<T>, inState: SyncState): [SyncState, SyncMessage \| null]` | outbound sync |
| `receiveSyncMessage` | `receiveSyncMessage<T>(doc, inState, message, opts?): [Doc<T>, SyncState, null]` | inbound sync |
| `hasOurChanges` | `hasOurChanges<T>(doc: Doc<T>, remoteState: SyncState): boolean` | peer has our changes |
| `encodeSyncState` / `decodeSyncState` / `encodeSyncMessage` / `decodeSyncMessage` / `encodeChange` / `decodeChange` | codecs | |
| `getMissingDeps` / `getHeads` / `hasHeads` | heads utilities | |
| `topoHistoryTraversal` / `inspectChange` / `stats` / `dump` / `toJS` / `isAutomerge` / `releaseInfo` / `getBackend` / `use` | introspection, backend selection | |
| `insertAt` / `deleteAt` | list helpers | |
| `splice` / `updateText` / `spans` / `block` / `splitBlock` / `joinBlock` / `updateBlock` / `updateSpans` | text & block editing | |
| `getCursor` / `getCursorPosition` | stable positions | |
| `mark` / `unmark` / `marks` / `marksAt` | rich-text marks | |
| `applyPatch` / `applyPatches` | apply patches to plain JS | |
| `Counter`, `Int`, `Uint`, `Float64`, `ImmutableString`, `RawString`, `isImmutableString`, `isRawString`, `isCounter` | value wrappers | |
| `initializeWasm`, `initializeBase64Wasm`, `wasmInitialized`, `isWasmInitialized` | wasm boot (slim) | |
| `saveBundle`, `readBundle`, `getFragmentMetadata`, `getFragmentMeta`, `bundleFragmentMetadata`, `getCommits`, `getFragments`, `addCommits`, `addFragments` | **experimental/hidden**, Subduction-shaped history fragments | |
| types: `Doc, Heads, Patch, PatchCallback, PatchInfo, PatchSource, Prop, ActorId, Change, ChangeFn, ChangeOptions, ApplyOptions, InitOptions, Mark, MarkSet, MarkRange, MarkValue, Cursor, MoveCursor, ScalarValue, AutomergeValue, SyncState, SyncMessage, ChangeMetadata, Span, …` | | |

### Rust crate `automerge` 0.12.0 ([AM] `rust/automerge/src/lib.rs:262-317`)

`Automerge`, `AutoCommit`, `LoadOptions`, `OnPartialLoad`, `SaveOptions`, `StringMigration`,
`Author`, `AutoSerde`, `Change`, `Fragment`, `Cursor`, `CursorPosition`, `MoveCursor`, `OpCursor`,
`AutomergeError`, `ObjId`, `ExpandedChange`, `ChangeMetadata`, `Patch`, `PatchAction`, `PatchLog`,
`ReadDoc` (trait: `keys, map_range, list_range, values, length, text, spans, marks, get, get_all,
get_cursor, hydrate, get_missing_deps, get_change_by_hash, stats` and `_at` variants),
`Transactable` (trait: `put, put_object, insert, insert_object, increment, delete, splice,
splice_text, mark, unmark, split_block, join_block, replace_block, update_spans, update_text,
update_object, batch_create_object`), `sync::{SyncDoc, State, Message, Have, BloomFilter,
Capability, MessageFlags}`, `Bundle`, `VerificationMode`, `ActorId`, `ChangeHash`, `ObjType`,
`Prop`, `TextEncoding`, `ScalarValue`, `Value`, `ROOT`. Key `Automerge` methods: `new, with_actor,
set_actor, with_author, set_author, transaction, transact, empty_commit, fork, fork_at, load,
load_with_options, load_incremental, apply_changes, merge, save, save_nocompress, save_after,
get_heads, get_changes, get_changes_meta, diff, make_patches, fragments, bundle`
(method list from [AM] `rust/automerge/src/automerge.rs`).

### `@automerge/automerge-repo` 2.6.0-alpha.5 ([AR] repo/index.ts; `.`=fullfat adds wasm import, `./slim` adds `initializeWasm, initializeBase64Wasm, Automerge`; `./helpers/*.js`)

| Export | Signature | Purpose |
| --- | --- | --- |
| `Repo` | `new Repo(config?: RepoConfig)` | main entry |
| `Repo#create` | `create<T>(initialValue?: T): DocHandle<T>` | new doc |
| `Repo#find` | `find<T>(id: AnyDocumentId, options?: RepoFindOptions & AbortOptions): Promise<DocHandle<T>>` | load/request |
| `Repo#findWithProgress` | `findWithProgress<T>(id: AnyDocumentId, _options?: AbortOptions): DocumentProgress<T>` | reactive load state |
| `Repo#findClassic` | deprecated alias of `find` | |
| `Repo#clone` | `clone<T>(clonedHandle: DocHandle<T>)` | fork with shared history |
| `Repo#delete` | `delete(id: AnyDocumentId)` | local delete (not synced) |
| `Repo#export` / `Repo#import` | `export(id): Promise<Uint8Array \| undefined>` / `import<T>(binary, args?: { docId?: DocumentId }): DocHandle<T>` | bytes in/out |
| `Repo#flush` / `shutdown` / `removeFromCache` | lifecycle | |
| `Repo#subscribeToRemotes` / `storageId` / `getStorageIdOfPeer` / `metrics` / `shareConfigChanged` / `peers` / `peerId` / `handles` | misc | |
| `Repo#create2` | `@hidden @experimental async create2<T>(initialValue?: T): Promise<DocHandle<T>>` | uses `idFactory` (Keyhive) |
| `DocHandle` | methods `doc, fullDoc, heads, history, view, diff, metadata, change, changeAt, merge, isReadOnly, delete, broadcast, metrics, remove, sub, getSyncInfo, getRemoteHeads, on/off/once`, getters `url, documentId, path, range` | document handle |
| `isValidAutomergeUrl, isValidDocumentId, parseAutomergeUrl, stringifyAutomergeUrl, interpretAsDocumentId, documentIdToBinary, generateAutomergeUrl, encodeHeads, decodeHeads` | URL helpers | |
| `setLoggerFactory`, `makeLogger` | logging | |
| `Presence`, `PeerStateView` | presence | |
| `NetworkAdapter` (abstract), `StorageAdapter` (abstract), `isRepoMessage`, `cbor` (hidden) | adapter authoring | |
| `cursor` | sub-handle cursor helper | |
| re-exports `Counter, RawString, ImmutableString, getChanges, getAllChanges, applyChanges, view, getConflicts, getCursor, getCursorPosition, splice, updateText, insertAt, deleteAt, mark, unmark, isRawString, isImmutableString, getObjectId` | core passthroughs | |
| types `RepoConfig, ShareConfig, SharePolicy, RepoEvents, DocHandleEvents, HandleState, SyncInfo, PeerMetadata, Message, RepoMessage, SyncMessage, RequestMessage, EphemeralMessage, DocumentUnavailableMessage, Chunk, ChunkInfo, ChunkType, StorageKey, StorageId, AutomergeUrl, DocumentId, PeerId, …` | | |
| `helpers/tests/network-adapter-tests.js` → `runNetworkAdapterTests`; `storage-adapter-tests.js` → `runStorageAdapterTests`; `DummyNetworkAdapter.js`; `DummyStorageAdapter.js` | test kits | |

### Adapter packages (all 2.6.0-alpha.5)

| Package | Export | Signature |
| --- | --- | --- |
| `@automerge/automerge-repo-network-websocket` | `WebSocketClientAdapter` (alias `BrowserWebSocketClientAdapter`) | `new (url: string, retryInterval = 5000)` |
| | `WebSocketServerAdapter` (alias `NodeWSServerAdapter`) | `new (server: WebSocketServer, keepAliveInterval = 5000)` |
| | `ProtocolV1`, types `FromClientMessage, FromServerMessage, JoinMessage, ErrorMessage, PeerMessage, ProtocolVersion` | |
| `…-network-broadcastchannel` | `BroadcastChannelNetworkAdapter` | `new (options?: { channelName: string; peerWaitMs?: number })` |
| `…-network-messagechannel` | `MessageChannelNetworkAdapter` | `new (messagePort: MessagePort, config: MessageChannelNetworkAdapterConfig = {})` |
| `…-storage-indexeddb` | `IndexedDBStorageAdapter`, `rejectOnFailure` | `new (database = "automerge", store = "documents")` |
| `…-storage-nodefs` | `NodeFSStorageAdapter` | `new (baseDirectory = "automerge-repo-data", options?: NodeFSStorageAdapterOptions)` |
| `…-react-hooks` | `useDocument, useDocuments, useDocHandle, useDocHandles, RepoContext, useRepo, useLocalAwareness, useRemoteAwareness, usePresence` | React bindings |

Svelte (`automerge-repo-svelte-store`), Solid (`automerge-repo-solid-primitives`), vanilla and
`automerge-react` packages exist; not enumerated (thin framework bindings over `DocHandle`).

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

**Steal**

- **Content-addressed, deduped change log as the unit of transfer** (§7 idempotency, §9). syncmesh
  already has signed envelopes; adopting "hash = identity, apply is idempotent" gives free dedup over
  BLE/relay paths that deliver the same event twice.
- **Persisted per-peer sync state keyed by the remote *storage* id, skipped for ephemeral peers**
  (§3, §9, §10). That is the right key for a mesh where the same device reconnects over different
  transports with new connection ids.
- **The read-only sync-state flag with an explicit reset handshake** (§7: `READ_ONLY`,
  `SYNC_RESET`). It is the one place Automerge tells a peer "I will not take your writes" in-band,
  and the reset on re-grant (resend everything previously ignored) is exactly what syncmesh needs
  when a grant changes mid-session.
- **Shared adapter acceptance suites** (`runNetworkAdapterTests`, `runStorageAdapterTests`, §15)
  — same idea as syncmesh's `runDriverTests`/`runTransportTests`; confirms the shape.
- **Incremental + snapshot storage compaction rule** (incremental bytes ≥ snapshot bytes; §10) is
  simple and avoids write amplification on small devices.
- **Ephemeral relay dedupe by `(sender, session, count)`** (§13) — works in a mesh where the same
  presence frame arrives over several links.
- **"A malformed peer message must never crash the server"** — every inbound boundary is wrapped
  (§7 steps 1-5). Copy that discipline.

**Avoid**

- **Self-asserted peer ids with "last join wins the socket"** (§3). A relay must bind identity to a
  key (syncmesh's Ed25519) before it accepts a peer id, or any client can evict another.
- **Whole-document, read=write permission** (§4). syncmesh needs per-row and per-write decisions
  and a read/write asymmetry; Automerge's model can only say "you see and edit all of it, or none".
- **No content-level rejection, no author feedback, no rollback** (§7). A CRDT with a DAG of
  dependent changes cannot drop one change without dropping its descendants; a rejected write stays
  in the author's history forever and is re-offered. syncmesh's authority must reject *before*
  merge, give the author a typed rejection, and let the client roll back — which argues for keeping
  authority-checked writes out of the free-merge path (procedures), and limiting CRDT columns to
  data the authority never needs to reject.
- **Server instantiates any document id it is asked about** (§7 step 6) — an unauthenticated
  resource-allocation path.
- **Fixed-interval reconnect with no backoff/jitter** (§12) — a fleet of devices will stampede.
- **Blobs inside the replicated history** (§13) — never garbage-collected.
- **No schema and no migration story** (§2). syncmesh's schema contract and versioning should stay.

**Open questions**

- Is a per-peer read-only flag (§7) enough for syncmesh's "server accepts reads from anyone, writes
  only through procedures" mode, or do we need per-table granularity on the wire?
- Should syncmesh's text column kind (E26) embed Automerge/another sequence CRDT as an opaque cell
  value (§8), accepting that the authority can only accept/reject the whole cell delta?
- How will Subduction/Keyhive (§1) handle authority — signed capability chains instead of a
  server? Worth re-checking when those land in these repos, since it targets the same
  "peer-to-peer with access control" problem.
