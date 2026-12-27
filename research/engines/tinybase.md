# TinyBase — engine dossier

- **Engine:** TinyBase (MergeableStore, synchronizers, persisters, middleware). A reactive in-memory store whose mergeable variant is a state-based CRDT: every cell carries an HLC stamp and every level carries a content hash.
- **Repo:** https://github.com/tinyplex/tinybase
- **Commit:** `393865864c8ad317971cf6d3ebfd65943830a772` (2026-09-24)
- **Clone root:** `/tmp/tinybase-20261005`. Every `path:line` below is relative to it.
- **Main package:** `tinybase` **10.0.0** (`package.json:2-3`).

**Evidence note.** Three behaviours in §7 were confirmed by running the clone's source under `bun -e` (no files written). They are marked **(ran)**. Everything else is cited from code or tests.

---

## 1. Topology and roles

- Star with a **dumb relay**: `createWsServer` / `WsServerDurableObject` forward frames between clients by `toClientId`, and can optionally hold their own `MergeableStore` as one more peer (`src/synchronizers/synchronizer-ws-server/index.ts:417-438`, `src/synchronizers/synchronizer-ws-server-durable-object/index.ts:149-168`). Nobody is authoritative.

## 2. Data model and schema

- Tables → rows → cells plus top-level values. Ids are app-chosen or come from `addRow` (`src/store/index.ts:1858-1870`). The optional `TablesSchema` drops or defaults invalid cells (`src/store/index.ts:552-615`). There are no migrations.

## 3. Identity and auth

- **No credential in TinyBase.** `createWsServer` takes a `ws` `WebSocketServer` and routes on the URL path alone: `pathId` comes from the URL (`synchronizer-ws-server/index.ts:120`, `:650`). Auth has to happen outside, in `ws`'s `verifyClient`/upgrade handler or in the Worker before `getWsServerDurableObjectFetch` (`synchronizer-ws-server-durable-object/index.ts:216-228`). That helper routes by `idFromName(pathId)` with no hook.
- **The connection's client id is the `sec-websocket-key` header** (`synchronizer-ws-server/index.ts:651`; `synchronizer-ws-server-durable-object/index.ts:35-38`). It is a random per-connection nonce, not an identity.
- **The data-level author id is self-asserted.** The HLC suffix is a 30-bit FNV hash of the `uniqueId` passed to `createMergeableStore(uniqueId?, getNow?)` (`src/common/hlc.ts:29-38`, `:68-70`, `:100-112`). With no `uniqueId` it is 5 random chars. Nothing is signed.
- **Server hooks are notifications, not gates.** On the Durable Object, `onPathId`, `onClientId` and `onMessage` return `void`. They run after `acceptWebSocket` (`synchronizer-ws-server-durable-object/index.ts:101-105`) or just before forwarding, which proceeds regardless (`:152-161`, defaults `:207-213`). `WsServer` path and client listeners fire after the client is already added (`synchronizer-ws-server/index.ts:548-549`).
- **Refresh:** n/a. The client is handed a `WebSocket` instance and has no reconnect logic (`src/synchronizers/synchronizer-ws-client/index.ts:1128-1153`). New credentials mean a new socket and a new synchronizer.
- **Integrations** (Better Auth, Clerk): n/a, nothing in the repo. Device keys: none.

## 4. Permissions

- **Read permissions do not exist.** Every client on a path receives every broadcast (`synchronizer-ws-server/index.ts:426-430`). Any peer answers diff requests from its whole store (`src/synchronizers/index.ts:357-369`). Partitioning is only "one path = one store".
- **Write gates are three mechanisms, all local to whichever store they are attached to:**
  1. **Middleware** (`src/middleware/index.ts`), plain JS callbacks:
     - `addWillSetCellCallback((tableId,rowId,cellId,cell) => cell | undefined)` returns the cell to allow, a different cell to transform, or `undefined` to reject (`:168-181`).
     - The `willDel*` callbacks return booleans; each passes only if every callback agrees (`:96-99`, `:194-208`).
     - `addWillApplyChangesCallback` sees a whole `Changes` object (`:210-216`). Callbacks chain, and the first `undefined` stops the chain (`:47-57`).
     - The store calls them inside `whileMutating` (`src/store/index.ts:989-997`, `:1119-1157`, `:1994-2009`).
  2. **Schema.** `getValidatedCell` replaces a wrong type, enum or null with the schema default, or drops the cell (`src/store/index.ts:552-615`, `:1301-1325`). Drops are observable only through `InvalidCell` listeners (`:2740`).
  3. **PartyKit server** (plain `Store`, not mergeable): `canSetTable`, `canSetRow`, `canSetCell(tableId,rowId,cellId,cell,initialSave,requestOrConnection,oldCell)`, `canDel*` and `canSetValue` (`src/persisters/persister-partykit-server/index.ts:433-495`).
     - Every hook defaults to `return true`, so **the default is allow**.
     - `canSetCell` receives both the stored `oldCell` (read from storage at `:248`) and the proposed `cell`. This is the only old/next rule context in the codebase.
     - Cells are judged independently under `promiseAll` (`:186-287`), so one write can be **partially accepted**.
- **No rule language, no context variables beyond the connection, no reusable building blocks.** Middleware is per store instance, so a relay that holds no store enforces nothing.

## 5. Reads and lookups

- Synchronous getters plus fine-grained listeners, with `queries`, `indexes`, `relationships` and `metrics` modules over a **full replica** of the path's store. There is no partial replication.

## 6. Writes

- `store.setCell(...)` / `setRow` / `transaction(fn, doRollback?)` are synchronous and return the store for chaining. `cellChanged` stamps each changed cell with `getNextHlc()` (`src/mergeable-store/index.ts:414-458`). A transaction rolls back cells and stamps if it throws or if `doRollback` returns true (`src/store/index.ts:2196-2217`, `:2303-2404`; `src/mergeable-store/index.ts:207-229`, `:393-412`).

## 7. Backend ingest, rejection and rollback

**Receipt path.**
- **Wire frame:** `"<toClientId>\n" + JSON[requestId, message, body]` (`src/synchronizers/common.ts:437-444`). Payloads over the fragment size are split as `messageId\nindex\ntotal\n…` (`common.ts:63`, `:446-472`).
- **Relay routing** (`synchronizer-ws-server/index.ts:417-438`; DO `:149-168`):
  - `''` broadcasts to the server-side store *and* to every other client.
  - `'S'` goes to the server store only.
  - Any other id goes to that client.
- **The relay forwards to other clients independently of anything the server store decides** (`synchronizer-ws-server/index.ts:422-430`). Rejection on the server cannot stop propagation between clients.
- **What a write produces:** each local transaction emits one `ContentDiff` (message 3) with the touched cells' stamps (`src/synchronizers/index.ts:265-276`; `src/persisters/common/create.ts:448-465`). For a synchronizer the stamps carry no hashes (`create.ts:107-110`).

**Validation order at a receiving store**, cheapest first:
1. **Frame size.** Over 16 MiB, or too many fragments, closes the socket with 1013. An undecodable frame closes it with 1007 (`common.ts:116-135`, `:314-321`, `:335-357`, `:289-295`).
2. **Protocol shape.** `isProtocolMessageValid` checks the message number and body shape per message type (`common.ts:161-229`). A failure at the synchronizer reports `onIgnoredError(tinybase:14)` and drops the frame (`src/synchronizers/index.ts:328-331`). Note that the wire check accepts any HLC up to `Infinity` (`common.ts:177`).
3. **Scheduling.** The autoLoad listener runs `setContentOrChanges(...)`, which calls `applyEncodedMergeableChanges` (`create.ts:332-352`, `:237-252`).
4. **Structural and clock check of the whole message** (`validateMergeable`, `src/mergeable-store/index.ts:135-195`, `:784-793`):
   - array shapes;
   - each stamp's HLC matches `/^[-0-9A-Z_a-z]{16}$/` and is `≤ now + 5 min` (`src/common/hlc.ts:19`, `:27`, `:49-51`);
   - no reserved strings.
   **If any cell fails, the entire message is ignored silently.** The call returns the store, with no error and no callback (`mergeable-store/index.ts:788-801`). Tests: "reject invalid and overly future hlcs" and "rejects changes atomically" (`test/unit/core/store/mergeable-store.test.ts:714-731`, `:911-931`).
5. **Merge into the stamp map, before the store sees anything** (`mergeContentOrChanges`, `mergeable-store/index.ts:242-329`):
   - per cell, `if (!oldThingHlc || thingHlc > oldThingHlc)` the stamp, value and XOR hash are replaced (`:359-375`);
   - this runs with raw-store listening disabled (`:794-799`);
   - `seenHlc` advances the local clock (`:327`).
6. **`store.applyChanges(changes)`.** Middleware `willApplyChanges` runs, then per-cell `willSetCell`/`willDelCell`, then schema validation (`src/store/index.ts:1994-2020`, `:981-1014`, `:1154`).

**Can it reject? At the store layer, yes. At the merge layer, no.** Because step 5 commits the stamp before step 6 can say no:
- **Reject a cell** (middleware returns `undefined`, or the schema drops it). The visible store lacks the cell, but the stamp map holds it with the sender's value and HLC. **(ran)**
  - Content hashes match the sender's, so neither side ever re-syncs it.
  - The rejecting store **re-serves the rejected value** to the next peer that asks. **(ran):** with `b`'s middleware rejecting `secret`, `c.applyMergeableChanges(b.getMergeableContent())` produced `secret: "s"` in `c`.
- **Reject the whole batch** (`addWillApplyChangesCallback(() => undefined)`). The receiver's visible store stays empty while its hashes equal the sender's: permanent, invisible divergence. **(ran)**
- **Transform a cell** (middleware returns a different value). This is the one path that behaves like an authority **correction**:
  - `ifTransformed` re-enters under `whileMutating` (`src/store/index.ts:391-401`);
  - the mergeable `cellChanged` sees `mutating` and stamps the transformed value with a **fresh local HLC** (`mergeable-store/index.ts:430-456`);
  - `hadMutated` triggers `saveAfterMutated`, which broadcasts it (`create.ts:255-259`, `:363-365`; `mergeable-store/index.ts:818-822`);
  - the author converges to the corrected value. **(ran):** `n: 99` was clamped to `10` on `b`, and `a` ended with `n: 10`, hashes equal.
- **Local write refused.** If a new local stamp cannot beat the stored one (the HLC range is exhausted), `setCell` throws `tinybase:13` and the transaction rolls back (`mergeable-store/index.ts:454-456`, `:482-484`; test `mergeable-store.test.ts:776-797`).
- **PartyKit server** (plain `Store`). It persists only what the `can*` hooks accept, and broadcasts only the accepted subset to everyone *except the sender* (`persister-partykit-server/index.ts:158-324`, `:402-431`). Rejected cells are dropped with no message to the author.

**What the author sees.** Nothing:
- `ContentDiff` is fire-and-forget, with no ack and no per-write id (`src/synchronizers/index.ts:265-276`);
- transport and validation failures go to `onIgnoredError` only (`create.ts:433-438`; `synchronizers/index.ts:256`, `:328-331`);
- error shape: `new Error("tinybase:<code>[:details]")` (`src/common/error.ts:4-31`).

**Rollback of optimistic state.** There is none after commit:
- transaction rollback is purely local and pre-commit (`src/store/index.ts:2255-2276`);
- a rejected remote write is never undone on the author, and nothing tells the author it happened;
- the only "undo" is a newer stamp written by someone else, such as a transform or a server-side write.

**Queue.** There is no outbox and no queue: **the stamped state is the outbox.**
- A send that fails while offline is swallowed (`create.ts:433-438`).
- On (re)connect, `startSync` does `load`, which pulls a hash diff, and then `save()`, which broadcasts `ContentHashes` so that peers pull from us (`synchronizers/index.ts:265-276`, `:284-287`, `:344-353`; `create.ts:448-465`, `:483-500`).
- Nothing can block. In-flight requests are capped at 100 (`synchronizers/index.ts:128-131`) and time out after `requestTimeoutSeconds` (`:133-141`).

**Idempotency and dedup.**
- Delivery is state-based: re-applying a stamp whose HLC is not newer is a no-op (`mergeable-store/index.ts:359`). There are no mutation ids.
- Echoes are suppressed because `save` refuses to run while the persister is `Loading` (`create.ts:345`, `:426`). **(ran):** one write produced exactly one send.

**Writes that bypass the engine.**
- SQL persisters refuse tabular mode for a `MergeableStore` (`src/persisters/common/database/sqlite.ts:75-76`, `postgresql.ts:102-103`), so the database holds a JSON blob of stamps. Hand-editing it would bypass every hook. **UNVERIFIED**: whether autoLoad then re-validates it. `setMergeableContent` does run `validateMergeable` (`mergeable-store/index.ts:731-751`).
- Server code that writes to the server's store gets a server HLC and syncs out like any peer.

## 8. Conflict resolution and merge

- **Per-cell LWW by HLC string compare** (`mergeable-store/index.ts:359`):
  - the HLC is 42-bit ms time, 24-bit counter and a 30-bit client hash, base64-coded in ASCII order (`src/common/hlc.ts:100-112`, `src/common/codec.ts:9-14`), so string order is time order;
  - an equal HLC keeps the stored stamp.
- **Clock.** `seenHlc` takes `max(local, remote, now)` (`hlc.ts:81-98`). Remote HLCs beyond `now + 5 min` are not adopted (`:83-85`), and at merge they cause the whole message to be ignored (§7 step 4). A peer whose clock runs up to 5 min fast wins every race in that window.
- **Deletes are tombstones** (a cell stamp whose value is `undefined`) and are never collected. A row delete tombstones every cell. A concurrent `setCell` on a deleted row resurrects only that cell.
- **Values** (key-value) behave the same as cells.
- **No counters, sets, lists or text.** Object and array cells are JSON and merge as whole LWW cells (test `mergeable-store.test.ts:41-56`). Yjs and Automerge exist only as persister adapters (`src/persisters/persister-yjs`, `persister-automerge`).
- **Hashes:**
  - `cellHash = fnv1a(json(value) + ":" + hlc)` (`src/common/hash.ts:24-32`, `:58-64`);
  - each parent is the XOR of `fnv(childId + ":" + childHash)`, updated incrementally on every merge (`hash.ts:34-56`; `mergeable-store/index.ts:289-318`, `:368-383`);
  - everything is 32-bit, so a collision silently skips a subtree.

## 9. Sync protocol

- **Messages** (`src/synchronizers/index.ts:50-70`): `Response 0`, `GetContentHashes 1`, `ContentHashes 2`, `ContentDiff 3`, `GetTableDiff 4`, `GetRowDiff 5`, `GetCellDiff 6`, `GetValueDiff 7`.
- **Live.** Each transaction broadcasts `ContentDiff` with only the touched cells (`mergeable-store/index.ts:505-567`).
- **Catch-up is a Merkle-style descent with no cursors** (`getChangesFromOtherStore`, `synchronizers/index.ts:187-256`):
  - `GetContentHashes` returns `[tablesHash, valuesHash]`;
  - if they differ, `GetTableDiff(myTableHashes)` returns the tables I lack wholesale plus the differing table hashes (`mergeable-store/index.ts:584-606`);
  - `GetRowDiff` and then `GetCellDiff` narrow further (`:608-714`);
  - `GetValueDiff` handles values (`:716-729`).
- **Each pull is one-way.** The reverse direction is triggered by a `ContentHashes` broadcast (`synchronizers/index.ts:271-276`, `:344-353`).
- **First responder wins.** The opening `GetContentHashes` goes to `toClientId = null` (`:193-200`). The relay broadcasts it to the server store *and* to every other client, and the first `Response` from any client is accepted (`:339`). Catch-up may therefore be served by another client rather than the server.
- **None of the following:** versions, checkpoints, compaction, GC, partial sync. The "multiple" protocol only multiplexes many whole stores (channels) over one socket (`common.ts:105-114`, `:572+`).

## 10. Storage

- Persisters store the **full stamped state** (`MergeableContent`, with HLC and hash at every level), never a log. The Durable Object stores one key per cell (`src/persisters/persister-durable-object-storage/index.ts:138-190`). SQL persisters store mergeable data as JSON only (`sqlite.ts:75-76`).

## 11. Offline and durability

- Local writes always succeed in memory and are persisted by a separate persister. Reconnect is a two-way hash diff (§9). Multi-tab sync uses `createBroadcastChannelSynchronizer` (`src/synchronizers/synchronizer-broadcast-channel/index.ts:15-23`).

## 12. Transports

- WebSocket (`ws` or browser), Durable Object hibernation sockets, BroadcastChannel, in-process local, and custom transports via `createCustomSynchronizer(store, send, registerReceive, …)` (`src/synchronizers/index.ts:72-84`). There is no reconnect or backoff (§3).

## 13. Presence, ephemeral state and blobs/files

- n/a — no presence channel, no blob store. Values are synced and persisted like everything else.

## 14. Errors, observability and devtools

- Coded errors `tinybase:<n>` (`src/common/error.ts:4-31`), nearly all routed to `onIgnoredError`; `getSynchronizerStats(): {sends, receives}` (`synchronizers/index.ts:304`); `InvalidCell`/`InvalidValue` listeners; `ui-*-inspector` packages.

## 15. Testing

- `createLocalSynchronizer` gives in-process peers (`src/synchronizers/synchronizer-local/index.ts:19`). `createMergeableStore(uniqueId, getNow)` injects the clock (`src/mergeable-store/index.ts:197-200`).

## 16. Public API catalog

- `tinybase`: `createMergeableStore(uniqueId?, getNow?)`, `createMiddleware(store)`. `tinybase/synchronizers`: `createCustomSynchronizer`, plus `…-ws-client` `createWsSynchronizer(store, webSocket, channelIdOrTimeout?, …)`, `…-ws-server` `createWsServer(wss, createPersisterForPath?, onIgnoredError?, timeout?, fragmentSize?)`, `…-ws-server-durable-object` `WsServerDurableObject` and `getWsServerDurableObjectFetch`, `…-local`, `…-broadcast-channel` (`src/@types/synchronizers/**/index.d.ts`, `src/@types/mergeable-store/index.d.ts:80-140`, `src/@types/middleware/index.d.ts:81-132`).

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

**Steal**

- **(§8, §9) Incrementally maintained hash tree for repair.** Each merge XORs the old child hash out and the new one in, at the cell, row, table and root levels (`mergeable-store/index.ts:289-318`, `:368-383`). Catch-up becomes a 3-4 round-trip descent with no cursor state. This fits syncmesh's `digest` repair and peer catch-up for partitions where `(author, seq)` cursors are missing or untrusted. Use 64-bit or stronger hashes, not 32-bit FNV.
- **(§7) Transform-as-correction.** When a receiver's rule *rewrites* a value, re-stamping it with the receiver's newer HLC and broadcasting makes the author converge with no special channel (`mergeable-store/index.ts:430-456`, `create.ts:255-259`). This is the cheap mechanism under an authority `correct()`. Unlike TinyBase, it must also carry the reason.
- **(§7) Atomic structural rejection before any state change.** Rejection leaves both the input and the stamp map untouched (`mergeable-store.test.ts:911-931`).
- **(§7) Echo suppression with a status guard.** No save while loading (`create.ts:426`). This is cheaper than per-message provenance for a relay mesh.
- **(§4) PartyKit's `canSetCell(…, cell, …, oldCell)`.** Old and next are given as separate arguments, which is the shape invariant 9 asks for.

**Avoid**

- **(§7) A verdict layer that runs after the merge layer has committed.** TinyBase merges the stamp map first and asks middleware or schema second (`mergeable-store/index.ts:794-799`). A refusal therefore makes the receiver diverge invisibly, with matching hashes, and re-serve the refused data to third peers **(ran)**. Every check must run before anything that is hashed, stored or served.
- **(§7) A relay that forwards independently of the authority** (`synchronizer-ws-server/index.ts:422-430`), and server hooks that are notifications only (`synchronizer-ws-server-durable-object/index.ts:207-213`).
- **(§7) Silent outcomes.** There is no write id, ack, verdict or rollback on the author. A rejected write lives on the author's device forever.
- **(§7, §8) Whole-message drop on one bad stamp** (`mergeable-store/index.ts:788-801`). A single far-future cell discards an entire `ContentDiff` silently. Validate per event, and park rather than drop.
- **(§3, §8) Self-asserted HLC and client id as the tie-breaker** (`hlc.ts:29-38`), plus 5-minute future tolerance (`hlc.ts:19`). This hands a skewed or malicious peer every race.
- **(§4) Default allow, per-cell partial acceptance and no read rules** (`persister-partykit-server/index.ts:433-495`, `:186-287`).
- **(§9) First-responder catch-up from any client** (`synchronizers/index.ts:193-200`, `:339`). Snapshots must come from a certified source.
- **(§8) Tombstones that are never collected.**

**Open questions**

- **(§9)** Can a TinyBase-style hash descent serve as syncmesh's repair digest if the hashed state is restricted to *confirmed* events (those below an authority checkpoint), so that provisional or refused events never perturb the hashes?
- **(§7)** Should an authority correction be a plain newer-stamped write that merges like data (TinyBase), or must it always pair with a `_verdicts`/`_corrections` row so that the reason and `root` survive?
- **(§7)** TinyBase needs no pending queue because state is the outbox. For `settle: "peer"` LWW tables, could syncmesh drop per-event outbox tracking and rely on digest repair alone, keeping per-event outcomes only for `settle: "authority"` tables?
