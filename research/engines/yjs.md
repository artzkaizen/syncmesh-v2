# Yjs (core + y-protocols + y-websocket + Hocuspocus)

| | |
| --- | --- |
| Engine | Yjs — YATA-based CRDT document engine; y-protocols (wire); y-websocket (client provider + reference server); Hocuspocus (the production Yjs server with auth hooks) |
| Repos | https://github.com/yjs/yjs · https://github.com/yjs/y-protocols · https://github.com/yjs/y-websocket · https://github.com/yjs/y-websocket-server · https://github.com/ueberdosis/hocuspocus |
| Commits | yjs `4d75cc8e4024dbb1f554737aa93c68b2e54adebe` (main) · yjs v13 tag `v13.6.33` = `9ea3a4fb57b814292ce18dfd13c4f422e44e6c5c` · y-protocols `73b2ff75486c9879843718dc6c7fc52d63aea4fe` · y-websocket `f786ae973510505a129b31d14a166b2809d1f506` · y-websocket-server `506ac10e69bcd202433657910cbf8c50b28c6f19` · hocuspocus `c7e372e77d43c1bc6cf2d0d61252c9c815a5b327` |
| Clone roots | **[Y]** `/tmp/yjs-20261005` · **[Y13]** `/tmp/yjs-v13-20261005` · **[YP]** `/tmp/y-protocols-20261005` · **[YW]** `/tmp/y-websocket-20261005` · **[YWS]** `/tmp/y-websocket-server-20261005` · **[H]** `/tmp/hocuspocus-20261005` |
| Versions | `@y/y` 14.0.0-rc.28 (main; the package is **renamed** from `yjs`, [Y] `package.json:2`); `yjs` 13.6.33 (stable line); `@y/protocols` 1.0.6-rc.1; `@y/websocket` 4.0.0-rc.4; `@y/websocket-server` 0.1.5; `@hocuspocus/server`/`provider`/`common`/`extension-*` 4.7.0 |

**Version split, read this first.** Yjs `main` is the v14 release candidate. It replaces the v13
shared types (`Y.Map`, `Y.Array`, `Y.Text`, `Y.XmlFragment`, `Y.XmlElement`, …, exported in [Y13]
`src/index.js:3-15`) with a single `Y.Node` (`YNode`) type that has attributes (map), children
(list/text) and a name ([Y] `src/index.js:27`; `src/ynode.js:681-2066`). y-protocols, y-websocket
and y-websocket-server main branches already target `@y/y` 14 ([YP] `package.json:64`; [YW]
`package.json:61`; [YWS] `package.json:68`). **Hocuspocus 4.7.0 still depends on `yjs ^13.6.8`**
([H] `packages/server/package.json:40`, `packages/provider/package.json:38`). So a "realistic Yjs
server" today is Hocuspocus on v13; the v14 core described below is what is coming. Where a fact
differs between them I say so and cite [Y13]. The yjs README on main still documents the v13 API
(`ydoc.getArray`, `new Y.Map()`, [Y] `README.md:442-1215`) — it is stale relative to the code.

`[H] server/…` abbreviates `[H] packages/server/src/…`; `[H] provider/…` abbreviates
`[H] packages/provider/src/…`.

---

## 1. Topology and roles

- **Core is transport-agnostic, peer-to-peer CRDT.** A `Y.Doc` merges any update from anyone; there
  is no authority concept in core ([Y] `src/utils/encoding.js:246-370`).
- **Providers** connect a doc to something: y-websocket (client ↔ relay server), y-webrtc, y-indexeddb
  (local persistence) — only y-websocket is cloned here. The protocol spec defines both P2P (both
  send SyncStep1) and client–server ("server SHOULD NOT initiate") handshakes ([YP] `PROTOCOL.md` §3.3).
- **y-websocket-server** is a star relay holding one in-memory `WSSharedDoc` per room
  ([YWS] `src/utils.js:82-145`), applying every update and rebroadcasting it to **all** connections,
  sender included (`doc.conns.forEach((_, conn) => send(doc, conn, message))`,
  [YWS] `src/utils.js:59-65`).
- **Hocuspocus** is the same star shape with a hook pipeline, multiple documents multiplexed over
  one socket (every frame is prefixed with the document name, [H] server/Connection.ts:256-266), and
  horizontal scale via `@hocuspocus/extension-redis` (pub/sub between instances, Redlock around
  stores; [H] `packages/extension-redis/src/Redis.ts:29-290`). Also every update is broadcast to
  every connection including the sender ([H] server/Document.ts:298-319, 357-364).
- **Authority:** none at the CRDT level. Hocuspocus is "authoritative" only in the sense that it
  decides which connections may read and whether they may write (whole document), and it holds the
  copy that gets persisted.

## 2. Data model and schema

- **Unit = a `Y.Doc`** with a `guid` (default `random.uuidv4()`), optional `collectionid`, `meta`,
  and nested sub-documents ([Y] `src/utils/Doc.js:16-28, 54-87`). Root types are named:
  `ydoc.get(key = '', name = null)` returns the same `YNode` for the same key
  ([Y] `src/utils/Doc.js:183-203`). v13: `ydoc.getMap/getArray/getText/getXmlFragment(name)`
  ([Y13] `src/utils/Doc.js:256-297`).
- **v14 `YNode`**: one type with
  - attributes: `setAttr, getAttr, deleteAttr, hasAttr, getAttrs, clearAttrs, attrKeys, attrValues,
    attrEntries, forEachAttr, attrSize` (map semantics),
  - children: `insert(index, content, format?)`, `push`, `unshift`, `delete(index, length = 1)`,
    `get`, `slice`, `toArray`, `format(index, length, formats)` (rich text + embeds),
  - deltas: `toDelta`, `toDeltaDeep`, `applyDelta(d, origin?, {renderer})`, `$delta`/`delta`,
  - `name` (XML-like tag) ([Y] `src/ynode.js:681-2066`). Usage in tests:
    `const ymap = ydoc.get(); ymap.setAttr('nested', new Y.Node())` ([Y] `tests/y-map.tests.js:38-39`).
- **Values:** `Object | Array | number | null | string | Uint8Array | BigInt | YNode`
  ([Y] `src/ynode.js:40-42` `YValue`). Content structs: `ContentAny, ContentBinary, ContentDeleted,
  ContentDoc (sub-doc), ContentEmbed, ContentFormat, ContentJSON, ContentString, ContentType`
  ([Y] `src/index.js:30`).
- **Ids:** every inserted run has `ID = (client, clock)`; `client` is the doc's `clientID`
  — **random 53-bit in v14** (`generateNewClientId = random.uint53`,
  [Y] `src/utils/Transaction.js:18`), **random 32-bit in v13** ([Y13] `src/utils/Doc.js:23`). A
  doc that sees a remote update containing its own clientID regenerates its id
  ([Y] `src/utils/Transaction.js:310-313`).
- **Relationships:** none; nesting (types inside types) and sub-documents (`ContentDoc`, loaded
  lazily via `doc.load()` / `autoLoad`, [Y] `src/utils/Doc.js:142-165`).
- **Schema:** none for user data. v14's `schemas.js` / `lib0/schema` (`$doc`, `$node`, `$idSet`…)
  are runtime *type guards for Yjs's own objects* and allow constraining a node's `name`
  ([Y] `src/ynode.js:2068-2100`; `tests/schema.tests.js`), not a document schema.
- **Schema evolution:** nothing in code. The binary update format is versioned only by encoder
  (`UpdateEncoderV1/V2`, converters `convertUpdateFormatV1ToV2/V2ToV1`, [Y] `src/utils/updates.js:508-513`).
  **Cross-major compatibility v13 ↔ v14 is UNVERIFIED**: a `compatibility.tests.js` exists in [Y]
  `tests/`, but whether a v13 peer can apply a v14 update (new `Skip` struct, 53-bit client ids
  exceeding 32 bits) was not traced. App-level migrations run as normal transactions and are
  subject to concurrent-duplicate effects like any CRDT.

## 3. Identity and auth

- **Core:** none. `clientID` is a random number, not an identity; any peer can forge any clientID in
  an update.
- **y-protocols auth sub-protocol:** only a server→client `permissionDenied(reason)` message
  ([YP] `src/auth.js:5-32`). No credential message.
- **y-websocket:** the client has no token field; it can append `params` to the URL
  (`url = serverUrl/roomname?params`) and choose WebSocket `protocols`
  ([YW] `src/y-websocket.js:357-358, 555-559`). The reference server does no auth; the comment says
  to check cookies/params in `upgrade` before `handleUpgrade` ([YWS] `src/server.js:18-26`).
  `permissionDenied` on the client is just `console.warn` ([YW] `src/y-websocket.js:98-117`).
- **Hocuspocus (real auth):**
  - Client: `new HocuspocusProvider({ url, name, token: string | () => string | () => Promise<string> | null })`
    ([H] provider/HocuspocusProvider.ts:75-77, 549-556). After the socket opens the provider sends
    `Auth/Token(token, providerVersion)` per document ([H] `packages/common/src/auth.ts:5-17`;
    provider/HocuspocusProvider.ts:378-395, 541-546).
  - Server: per (socket, document) it runs `onConnect` then `onAuthenticate({ token,
    requestHeaders, requestParameters, request, socketId, documentName, context, connectionConfig,
    providerVersion })`; any throw → `PermissionDenied(reason)` and the document's state is dropped
    so a retry starts fresh; success → `Authenticated(scope)` where scope is `"readonly"` or
    `"read-write"` from `connectionConfig.readOnly` ([H] server/ClientConnection.ts:480-575;
    server/types.ts:320-331; provider/types.ts:32).
  - Context: hooks can return an object that is merged into `context` for all later hooks
    ([H] server/ClientConnection.ts:520-541).
  - **Token refresh:** server can request a new token (`writeTokenSyncRequest`, an `Auth/Token`
    with no payload); the client answers via `sendToken()`; the server runs `onTokenSync` and closes
    the connection with `Unauthorized` (4401) if it throws ([H] `packages/common/src/auth.ts:35-58`;
    server/ClientConnection.ts:386-409; server/MessageReceiver.ts:157-169).
  - Pre-auth DoS limits: `maxUnauthenticatedQueueSize` 5 MiB, `maxUnauthenticatedQueueMessages`
    1000, `maxPendingDocuments` 100 ([H] server/types.ts:274-300; server/ClientConnection.ts:118-129, 441-475).
  - Better Auth / Clerk: no integration code; you verify the JWT/session inside `onAuthenticate`:

    ```ts
    new Server({
      async onAuthenticate({ token, documentName, connectionConfig }) {
        const user = await verify(token)                 // your Better Auth / Clerk check
        if (!canRead(user, documentName)) throw new Error("forbidden")
        connectionConfig.readOnly = !canWrite(user, documentName)
        return { user }                                  // merged into context
      },
    })
    ```

    (`connectionConfig.readOnly` is on the payload, [H] server/types.ts:82-85, 320-331.)
- **Device identity / keys:** none anywhere.

## 4. Permissions

- **Core / y-websocket-server:** none. Anyone connected to a room reads and writes everything.
- **Hocuspocus:** rules are TypeScript in hooks. Model: **per (connection, document)**:
  - read = "`onAuthenticate` did not throw" (all-or-nothing per document),
  - write = `!connectionConfig.readOnly` (all-or-nothing per document).
- **Enforcement points** (in order, [H] server/Connection.ts:252-301; server/MessageReceiver.ts:41-289):
  1. `beforeHandleMessage({ update: rawFrame, connection, context, document, … })` — throw to
     reject; the **connection is closed** (code from the error or `ResetConnection` 4205) and the
     per-connection queue is discarded.
  2. `beforeSync({ type: 0|1|2, payload })` — same throw semantics (awaited inside the try).
  3. Read-only check on SyncStep2/Update (below).
  4. `beforeHandleAwareness({ states: Map })` — mutate or throw to reject presence updates
     ([H] server/types.ts:100-121, 443-479; server/MessageReceiver.ts:72-109).
  5. `onStateless` is the authorization point for custom messages; clients cannot send the
     server-internal `BroadcastStateless` opcode ([H] server/MessageReceiver.ts:116-147).
- **Read/write asymmetry:** yes, but only at document granularity via `readOnly`.
- **Default:** allow. With no `onAuthenticate` hook the hook chain is empty and resolves
  ([H] server/Hocuspocus.ts:562-596).
- **Context variables:** token, request headers/params, socketId, documentName, `context`
  (whatever earlier hooks returned), `connection`, `document`, `update` bytes.
- **Building blocks:** `Extension` objects with `priority` (default 100; higher runs first) chained
  as a promise sequence; any hook can throw `SkipFurtherHooksError` to stop the chain
  ([H] server/Hocuspocus.ts:93-100, 562-596; server/types.ts:87-136; `packages/common/src/SkipFurtherHooksError.ts`).
- **Content-level rules:** not provided. A hook receives the raw update bytes but nothing decodes
  them for you; see §7 for what v14 makes possible.

## 5. Reads and lookups

- No query language. You read the in-memory tree: v14 `node.getAttr(k)`, `node.get(i)`,
  `node.toJSON()`, `node.toDelta()`; v13 `ymap.get(k)`, `yarray.get(i)`, `ytext.toString()`.
- **Lookup by id:** documents by name/guid (provider room name; Hocuspocus `documentName`).
  Inside a doc, items by `ID` (`findRootTypeKey`, `getItem`) — internal.
- **Live updates:** `node.observe(f)` / `observeDeep(f)` receive `YEvent`s after each transaction
  ([Y] `src/ynode.js:977-1010`; `src/utils/YEvent.js`); v14 also emits a `'delta'` event per type
  with `(change, origin)` ([Y] `src/utils/Transaction.js:266`). Doc-level `'update'`/`'updateV2'`
  carry the binary update, origin and transaction ([Y] `src/utils/Transaction.js:315-328`).
  Events fire synchronously at the end of a transaction; `transaction.origin` and
  `transaction.local` tell you who caused it ([Y] `src/utils/Transaction.js:48-110`).
- **Renderers / attribution (v14):** `createAttributionsRenderer`, `createDiffRenderer`,
  `createSnapshotRenderer` render a type's delta annotated with who inserted/deleted what (content
  attributes keyed by id ranges) — the basis for suggestion mode (`isSuggestionDoc`)
  ([Y] `src/index.js:22`; `src/utils/Renderer.js`; `src/utils/Doc.js:25-27`).
- **Partial replication:** whole document only; sub-documents are the unit of lazy loading
  ([Y] `src/utils/Doc.js:142-157`). Hocuspocus multiplexes many docs per socket but each is full.
- **First delivery:** y-websocket emits `sync`/`synced` after the first SyncStep2
  ([YW] `src/y-websocket.js:46-51, 566-579`); `doc.whenSynced`/`whenLoaded` promises
  ([Y] `src/utils/Doc.js:104-139`).

## 6. Writes

- **API (v14):**

  ```js
  const ydoc = new Y.Doc()
  const root = ydoc.get()
  ydoc.transact(() => {
    root.setAttr('title', 'hi')
    root.insert(0, ['a', 'b'])
  }, myOrigin)
  ```

  ([Y] `src/utils/Doc.js:167-181`; `src/ynode.js:1747-1867`). v13: `ymap.set`, `yarray.insert`,
  `ytext.insert(index, text, attrs)`.
- **Optimistic:** the only mode; mutation applies locally and returns synchronously (`void` / the
  inserted node).
- **Transactions:** `transact(f, origin = null, local = true)`; nested calls join the outer
  transaction; observers and the `update` event fire once after the outermost one
  ([Y] `src/utils/Transaction.js:404-420`).
- **Ids:** `(clientID, clock)` assigned locally per inserted character/element; doc guids are
  UUIDv4.
- **Send:** providers listen to `update` and send it. y-websocket sends each update immediately and
  tracks it in `unconfirmedUpdates` (merged within 500 ms windows) until the server's echo contains
  those content ids ([YW] `src/y-websocket.js:461-485, 52-63`). Hocuspocus provider increments
  `unsyncedChanges` per update (or per batch with `flushDelay`) and decrements on
  `SyncStatus(applied=true)` ([H] provider/HocuspocusProvider.ts:402-421; provider/MessageReceiver.ts:94-98).

## 7. Backend ingest, rejection and rollback

**Transport and frames.**

- y-websocket-server: `varUint(messageType) • payload`; `0` = sync (`SyncStep1/2/Update` from
  y-protocols), `1` = awareness, client also knows `2` = auth, `3` = queryAwareness
  ([YW] `src/y-websocket.js:20-23`; [YWS] `src/utils.js:150-187`).
- Hocuspocus: `varString(documentName[\0sessionId]) • varUint(MessageType) • payload` with
  `Sync 0, Awareness 1, Auth 2, QueryAwareness 3, SyncReply 4, Stateless 5, BroadcastStateless 6,
  CLOSE 7, SyncStatus 8, Ping 9, Pong 10` ([H] server/types.ts:61-74; server/Connection.ts:256-266).

**Validation order — y-websocket-server** ([YWS] `src/utils.js:150-187`):
1. decode type; 2. `syncProtocol.readSyncMessage(…, conn)` → `Y.applyUpdate(doc, update, conn)`;
3. any exception is `console.error`ed and emitted as doc `'error'`. There is no auth, no
permission, no rejection path at all.

**Validation order — Hocuspocus** (per connection, serialized by a message queue,
[H] server/Connection.ts:244-301):

1. Pre-auth: frames for a document that has not authenticated are queued (bounded) until
   `onAuthenticate` passes; if it fails the queue is dropped
   ([H] server/ClientConnection.ts:441-475, 562-573).
2. Address check: frames for another document name on this `Connection` are skipped
   ([H] server/Connection.ts:259-266).
3. `beforeHandleMessage(connection, rawFrame)` — throw ⇒ log, `connection.close({code, reason})`,
   clear the queue, stop ([H] server/Connection.ts:270-298).
4. `MessageReceiver.apply` → `readSyncMessage` → `beforeSync({type, payload})` — throw ⇒ same
   close path ([H] server/MessageReceiver.ts:179-194).
5. **SyncStep2 from a `readOnly` connection:** compute `Y.snapshot(document)` and
   `Y.snapshotContainsUpdate(snapshot, update)`; if the update adds nothing, reply
   `SyncStatus(true)`, else reply `SyncStatus(false)` and **do not apply**
   ([H] server/MessageReceiver.ts:216-239).
6. **Update from a `readOnly` connection:** reply `SyncStatus(false)`, don't apply
   ([H] server/MessageReceiver.ts:258-266).
7. Otherwise `readSyncStep2`/`readUpdate` → `Y.applyUpdate(doc, bytes, {source:"connection", connection})`
   then reply `SyncStatus(true)` ([H] server/MessageReceiver.ts:241-282). Note y-protocols'
   `readSyncStep2` **catches and logs** any exception from `applyUpdate` (and the optional
   `errorHandler`) — so a malformed update still gets `SyncStatus(true)` ([YP] `src/sync.js:74-90`).
8. `afterHandleMessage` runs whether apply resolved or threw; its own errors are only logged
   ([H] server/Connection.ts:275-285).
9. After apply, `Document.handleUpdate` synchronously fires `onUpdate` → `onChange` hook (**not
   awaited, cannot reject — the update is already in the doc**), schedules the debounced
   `onStoreDocument` (default `debounce` 2000 ms, `maxDebounce` 10000 ms) unless the origin is
   Redis or `skipStoreHooks`, then broadcasts to all connections ([H] server/Document.ts:332-364;
   server/Hocuspocus.ts:26-31, 277-325, 514-556).

**Inside `applyUpdate` (core).** Structs whose dependencies (left/right origins or earlier clock of
same client) are missing are parked in `store.pendingStructs` with a `missing` state vector and
retried on the next update; pending delete sets likewise ([Y] `src/utils/encoding.js:77-229, 246-316`).
There is no validation hook and nothing is ever rejected for content reasons.

**Can it reject one write?**

| Server | What it can do | Granularity |
| --- | --- | --- |
| y-websocket-server | nothing | — |
| Hocuspocus `readOnly` | refuse every update from that connection | connection × document |
| Hocuspocus `beforeHandleMessage` / `beforeSync` throw | close the connection | connection |
| Hocuspocus `onAuthenticate` throw | refuse to open the document | connection × document |
| Hocuspocus `onChange` throw | logged; update already applied and broadcast | — |

An update is an opaque binary bundle of structs plus a delete set. To reject *part* of it a server
must decode it. **v14 adds the primitives to do that** (none of the servers use them yet):
`Y.decodeUpdate(update)` (structs + ds), `Y.createContentIdsFromUpdate(update)` →
`{ inserts: IdSet, deletes: IdSet }`, and `Y.intersectUpdateWithContentIds(update, contentIds)` which
"extracts a subset of an update, keeping only the structs whose IDs are present"
([Y] `src/utils/updates.js:129-176, 231-269, 515-576`). Rejecting a subset still leaves the author
holding the rejected structs and every later struct that references them (their `origin`s point
at the rejected ids), so the server would park those as pending forever (§9).

**What the author sees.**

- y-websocket: nothing. Its `unconfirmedUpdates` entry would never be cleared if the server dropped
  the update (because the echo never contains those ids), so `syncStatus.localUpdatesSynced`
  stays `false` and `status` drifts to `'red'` after `acceptableConnectionDelay` 8000 ms
  ([YW] `src/y-websocket.js:314, 535-548`). There is no error.
- Hocuspocus: `SyncStatus(false)` is **ignored** by the provider —
  `applySyncStatusMessage(provider, applied) { if (applied) provider.decrementUnsyncedChanges() }`
  ([H] provider/MessageReceiver.ts:94-98) — so `unsyncedChanges` stays > 0 and `hasUnsyncedChanges`
  is true forever. The client can also see `authorizedScope === "readonly"` from the
  `Authenticated` message and should not have written ([H] provider/HocuspocusProvider.ts:749-754).
  On a hook-throw the author sees a WebSocket close with the hook's `code`/`reason` (close codes:
  `MessageTooBig 1009`, `ResetConnection 4205`, `Unauthorized 4401`, `Forbidden 4403`,
  `ConnectionTimeout 4408`, [H] `packages/common/src/CloseEvents.ts`). y-websocket's default
  `shouldReconnect` treats 4400-4499 as permanent and stops reconnecting
  ([YW] `src/y-websocket.js:141-153`); the Hocuspocus provider retries with exponential backoff
  forever ([H] provider/HocuspocusProviderWebsocket.ts:125-141).
- `permissionDenied` → `authenticationFailed` event / `onAuthenticationFailed` callback
  ([H] provider/HocuspocusProvider.ts:744-747).

**Rollback / rebase.** None automatic. The rejected change stays in the author's `Y.Doc` and
IndexedDB. Tools that exist:
- `UndoManager` — local, scoped to `trackedOrigins` (default `{null}`), `captureTimeout` 500 ms
  ([Y] `src/utils/UndoManager.js:127-230`). It produces *new* inverse operations.
- v14 `undoContentIds(ydoc, contentIds, opts)` — **experimental**, "not guaranteed to work on
  documents with gc enabled": undo arbitrary content by id set ([Y] `src/utils/UndoManager.js:389-403`).
  A server could use `createContentIdsFromUpdate(rejected)` + `undoContentIds` to *revert* a write it
  already applied, which then syncs to everyone as a normal update. Nothing does this today.
- Snapshots: `Y.snapshot(doc)`, `Y.createDocFromSnapshot(originDoc, snap)` (requires `gc: false`)
  ([Y] `src/utils/Snapshot.js:98, 133-140`).

**Queue after rejection.** There is no outbound queue to advance. The protocol is state-based: on
every reconnect (and on y-websocket's optional `resyncInterval`, Hocuspocus `forceSyncInterval`)
the client sends SyncStep1/SyncStep2 again; the author's doc still contains the rejected structs,
so **the rejected write is re-sent forever** on every sync, and Hocuspocus answers
`SyncStatus(false)` forever ([YW] `src/y-websocket.js:436-447`; [H] provider/HocuspocusProvider.ts:340-347).

**Idempotency / dedup.** Inherent: structs are identified by `(client, clock)`; `applyUpdate` skips
anything at or below the local state vector (state-vector diffing, `writeClientsStructs`,
[Y] `src/utils/encoding.js:45`). Re-applying an update is a no-op.

**Direct writes to the backend.** Hocuspocus: `const conn = await hocuspocus.openDirectConnection(name, context)`
then `await conn.transact(doc => …)`; it loads the doc via hooks with
`{isAuthenticated: true, readOnly: false}`, applies a local transaction with origin
`{source: "local", context}`, and the normal update path persists and broadcasts it
([H] server/Hocuspocus.ts:646-664; server/DirectConnection.ts:30-45). Writing to the database
directly (e.g. the SQLite `documents` table, [H] `packages/extension-sqlite/src/SQLite.ts:6-17`)
bypasses loaded docs; a loaded in-memory doc would later overwrite it on store. y-websocket-server:
call `getYDoc(name)` and mutate it in-process ([YWS] `src/utils.js:139-147`).

## 8. Conflict resolution and merge

- **YATA (sequence CRDT) for everything.** Each `Item` stores `origin` (left neighbour id at
  insert time) and `rightOrigin`; `integrate()` scans conflicting items between them and orders
  concurrent inserts with the same origins by `clientID` ([Y] `src/structs/Item.js:168-266`).
- **Map/attribute keys** use the same list: all values for a key form a linked list; after
  integration, the item with `right === null` is the current value and the previous one is
  deleted (`this.left.delete(transaction)`), and an integrated item that is not rightmost deletes
  itself ([Y] `src/structs/Item.js:255-280`). Concurrent sets with the same origin resolve by the
  YATA rule `o.id.client < this.id.client → this goes right`, i.e. **the higher clientID wins** —
  deterministic, not time-based. There is no multi-value register API (v13/v14 keep only the
  winner).
- **Deletes:** tombstones in a delete set (`IdSet`); deletion wins over concurrent edits *of that
  item*; edits inside a deleted parent are deleted on integration ([Y] `src/structs/Item.js:278-281`).
- **Text:** character-level YATA with formatting attributes as `ContentFormat` items;
  `cleanupYTextFormatting` collapses redundant formats ([Y] `src/index.js:18`).
- **Counters:** none; no move op for lists (move = delete + insert).
- **GC:** with `gc: true` (default) deleted content is replaced by `GC` structs (length kept,
  content dropped) ([Y] `src/structs/GC.js`; `src/utils/Doc.js:18, 56`). That makes historic
  snapshots and `undoContentIds` unreliable — hence "disable gc when using snapshots"
  ([YWS] `src/utils.js:23`).

## 9. Sync protocol

- **State vector** = `Map<client, nextClock>` ([Y] `src/utils/StructStore.js:115-133`; v14 also
  folds in `skips`).
- **Messages** ([YP] `src/sync.js:38-133`; `PROTOCOL.md` §3):
  `SyncStep1 = varUint(0) • varBuffer(stateVector)`,
  `SyncStep2 = varUint(1) • varBuffer(encodeStateAsUpdate(doc, theirSV))`,
  `Update = varUint(2) • varBuffer(update)`. Unknown type throws.
- **Handshake:** client sends Step1; server replies Step2 and its own Step1 (Hocuspocus marks the
  reply as `SyncReply` so the client doesn't loop, [H] server/MessageReceiver.ts:196-215).
- **Live:** every local transaction's `update` is pushed as `Update`.
- **Catch-up vs live:** same encoding; no cursor or log offset. Resumption is always "send me what
  my state vector lacks", recomputed from the full doc state.
- **Gaps:** out-of-order updates wait in `pendingStructs`/`pendingDs` ([Y] `src/utils/encoding.js:274-316`);
  the next SyncStep1 exchange fills holes.
- **Update algebra without a doc:** `mergeUpdates`, `diffUpdate(update, sv)`,
  `encodeStateVectorFromUpdate`, `convertUpdateFormatV1ToV2` ([Y] `src/utils/encoding.js:463-540`;
  `src/utils/updates.js:178-230, 508-513`) — lets a server store and serve updates without loading
  them into a `Y.Doc`.
- **Encodings:** V1 and V2 (column-oriented, smaller); y-protocols uses V1.
- **Compaction/GC:** GC of deleted content (§8); `mergeUpdates` compacts stored logs. No
  tombstone removal (ids must remain to anchor future inserts).
- **Partial sync:** none, except sub-documents (`subdocs` event with `added/removed/loaded`,
  [Y] `src/utils/Doc.js:43`; emitted from `src/utils/Transaction.js:330-345`).

## 10. Storage

- **Core:** none (in memory). Persistence is the provider's job.
- **Client:** y-indexeddb (not cloned — **UNVERIFIED**; it stores updates per doc in IndexedDB and
  compacts them).
- **y-websocket-server:** optional `setPersistence({ bindState(docName, doc), writeState(docName, doc) })`;
  `bindState` on first load, `writeState` when the last connection closes, then the doc is
  destroyed; optional HTTP `CALLBACK_URL` posting JSON of chosen shared objects, debounced
  2 s / max 10 s ([YWS] `src/utils.js:13-47, 139-147, 196-200`; `src/callback.js:1-40`).
- **Hocuspocus:** `onLoadDocument` may return a `Y.Doc` or `Uint8Array` that is applied into the new
  document ([H] server/Hocuspocus.ts:417-432); `onStoreDocument` is debounced and serialized by a
  mutex, and failures keep the doc in memory "to avoid data loss" ([H] server/Hocuspocus.ts:514-556).
  `@hocuspocus/extension-database` wraps this as `fetch(data) → Uint8Array | null` and
  `store({ state: Buffer(encodeStateAsUpdate(doc)) })` ([H] `packages/extension-database/src/Database.ts:16-60`);
  `extension-sqlite` keeps a `documents(name, data)` table and reads the latest row
  ([H] `packages/extension-sqlite/src/SQLite.ts:6-17`); `extension-s3` stores blobs of state.
- **What is persisted:** a full state update (all structs + delete set), not a log of operations
  and not rows. Projection into SQL is via webhook/transformer extensions (`TiptapTransformer`
  `fromYdoc` → JSON, [H] `packages/extension-webhook/src/index.ts:10-42, 128-136`).

## 11. Offline and durability

- **Offline writes/reads:** local `Y.Doc` always works; durability requires a local persistence
  provider (y-indexeddb, **UNVERIFIED** here). On reconnect Step1/Step2 reconciles both ways.
- **Restart:** reload from local persistence, then sync. No outbox — the doc *is* the outbox.
- **Multi-tab:** y-websocket relays all messages over a `BroadcastChannel` named
  `serverUrl + '/' + roomname` so tabs sync with each other even without the server
  (`disableBc` to turn off) ([YW] `src/y-websocket.js:362, 384, 450-459, 595-610`). Hocuspocus
  provider has no BroadcastChannel code (`grep BroadcastChannel` in [H] `packages/provider/src` is
  empty), so tabs only meet through the server.
- **Server durability:** Hocuspocus keeps the doc in memory until a store succeeds; a crash inside
  the debounce window loses server-side changes not yet stored, but clients still hold them and
  will resend on reconnect (state-based sync makes the clients the backup).

## 12. Transports

- **WebSocket** (y-websocket, Hocuspocus). Others (WebRTC, Dat, Matrix…) are separate repos, not
  cloned.
- **y-websocket reconnect:** exponential `min(2^n * 100, maxBackoffTime = 2500)` ms, reset after a
  successful sync; watchdog closes the socket if no message for `socketTimeout = 45 000` ms;
  `shouldReconnect(event)` hook, default permanent stop on 4400-4499
  ([YW] `src/y-websocket.js:141-230, 363-376, 566-575`).
- **Hocuspocus provider websocket:** `@lifeomic/attempt` retry with `delay 1000`, `factor 2`,
  `minDelay 1000`, `maxDelay 30000`, `jitter: true`, `maxAttempts: 0` (forever)
  ([H] provider/HocuspocusProviderWebsocket.ts:2, 59-141). Server ping/pong `timeout` 60 s
  ([H] server/Hocuspocus.ts:28). One socket can carry many `HocuspocusProvider`s
  (`websocketProvider` option, [H] provider/HocuspocusProvider.ts:78).
- **Server runtime:** Hocuspocus `Server` uses crossws `handleUpgrade` (Node, Bun, Deno via
  `WebSocketLike`) ([H] server/Server.ts:32-200; server/types.ts:55-59).
- **Scale-out:** Redis extension pub/subs Yjs sync messages between instances, blocks first load
  on a peer's SyncStep2 (with timeout), and locks stores with Redlock
  ([H] `packages/extension-redis/src/Redis.ts:72-290`).

## 13. Presence, ephemeral state and blobs/files

- **Awareness** (state-based CRDT per clientID): `new Awareness(doc)`, `setLocalState`,
  `setLocalStateField`, `getStates`; an entry is applied iff its `clock` is greater; clients
  re-broadcast every 15 s and peers drop entries older than `outdatedTimeout = 30000` ms; `null`
  state = offline ([YP] `src/awareness.js:13-200`; `PROTOCOL.md` §4). y-websocket-server removes a
  connection's awareness ids on close ([YWS] `src/utils.js:190-196`).
- **Hocuspocus presence controls:** `beforeHandleAwareness` can rewrite/drop entries or reject
  ([H] server/types.ts:100-121); `onAwarenessUpdate` observes.
- **Stateless messages (Hocuspocus):** `provider.sendStateless(string)` → `onStateless` hook;
  server `document.broadcastStateless(payload)` after `beforeBroadcastStateless`
  ([H] server/MessageReceiver.ts:116-147; provider/HocuspocusProvider.ts:371-376).
- **Blobs:** no blob store. `Uint8Array` values are `ContentBinary` inside the doc
  ([Y] `src/structs/Item.js` `ContentBinary`); `extension-s3` stores whole doc states, not user
  files.

## 14. Errors, observability and devtools

- **Core:** errors are thrown `Error`s (lib0 `error.unexpectedCase`, etc.); warning when two Yjs
  copies are imported ([Y] `src/index.js:47-66`). `logUpdate`, `decodeUpdate`, `logNode` for
  inspection ([Y] `src/utils/updates.js:108-176`; `src/index.js:12`). `obfuscateUpdate` to share
  bug reports without content ([Y] `src/utils/updates.js:497-503`).
- **y-websocket:** events `status`, `sync`/`synced`, `sync-status` (`connected,
  receivedInitialSync, localUpdatesSynced, localUpdatesAge, lastMessageAge, status:
  green|yellow|red`), `connection-close`, `connection-error`, `closed` ([YW] `src/y-websocket.js:319-347, 535-552`).
- **Hocuspocus:** close codes (§7), `@hocuspocus/extension-logger`, hook-level `console.error`
  for every failing hook ([H] server/Hocuspocus.ts:578-586), provider events `onAuthenticated,
  onAuthenticationFailed, onStatus, onSynced, onUnsyncedChanges, onClose, onMessage,
  onOutgoingMessage, onAwarenessChange, onStateless` ([H] provider/HocuspocusProvider.ts:99-131).
- No GUI devtools in these repos.

## 15. Testing

- **yjs ships its test kit as a public export** `@y/y/testHelper` ([Y] `package.json` exports):
  `TestYInstance` (a `Y.Doc` with an in-memory connector), `TestConnector` (controls message
  delivery: flush, random delivery, disconnect/reconnect), `init(tc, { users = 5 })`, `compare(users)`
  (asserts convergence), `applyRandomTests(tc, mods, iterations)` (fuzz), `encV1/encV2/useV2`,
  `compareStructStores`, `compareIdSets`, `createRandomIdSet/IdMap` ([Y] `tests/testHelper.js:35-566`).
  Deterministic PRNG via `lib0/testing` `tc.prng`.
- **Hocuspocus** test utilities live in the repo, not published: `newHocuspocus(t, options)` (port
  0, quiet), `newHocuspocusProvider`, `newHocuspocusProviderWebsocket`, `retryableAssertion`,
  `sleep`, `flushRedis` ([H] `tests/utils/`).
- No time control beyond real timers.

## 16. Public API catalog

### `@y/y` 14.0.0-rc.28 ([Y] `src/index.js`; subpaths `./meta`, `./testHelper`)

| Group | Exports | Signature notes / purpose |
| --- | --- | --- |
| Doc | `Doc`, `$doc` | `new Doc({ guid?, collectionid?, gc?, gcFilter?, meta?, autoLoad?, shouldLoad?, isSuggestionDoc? })`; methods `get(key = '', name = null): YNode`, `transact(f, origin = null, local = true)`, `load()`, `getSubdocs()`, `getSubdocGuids()`, `toJSON()` (deprecated), `destroy()`; props `clientID, guid, gc, whenLoaded, whenSynced, isLoaded, isSynced` |
| Node | `Node` (=`YNode`), `getNodeChildren`, `nodeMapGetSnapshot`, `nodeMapGetAllSnapshot`, `$node`, `$nodeAny` | `new Y.Node(name?)`; methods `insert, push, unshift, delete, get, slice, toArray, format, setAttr, getAttr, deleteAttr, hasAttr, getAttrs, clearAttrs, attrKeys, attrValues, attrEntries, forEachAttr, attrSize, toDelta, toDeltaDeep, applyDelta, observe, observeDeep, unobserve, unobserveDeep, clone, toJSON, toString, map, forEach, useRenderer, clearCache, destroy`, getters `length, parent, delta, $delta, change`; static `from(d)` |
| Updates | `applyUpdate, applyUpdateV2, readUpdate, readUpdateV2, encodeStateAsUpdate, encodeStateAsUpdateV2, encodeStateVector, decodeStateVector, diffUpdate, diffUpdateV2, mergeUpdates, mergeUpdatesV2, createDocFromUpdate, createDocFromUpdateV2, cloneDoc` | `applyUpdate(ydoc, update, transactionOrigin)`, `encodeStateAsUpdate(doc, encodedTargetStateVector?)`, `diffUpdate(update, sv)`, `mergeUpdates(updates)` |
| Update tools | `logUpdate, logUpdateV2, decodeUpdate, decodeUpdateV2, encodeStateVectorFromUpdate(V2), convertUpdateFormatV1ToV2, convertUpdateFormatV2ToV1, obfuscateUpdate(V2), createContentIdsFromUpdate(V2), intersectUpdateWithContentIds(V2)` | inspect/filter updates without a doc |
| Id sets/maps | `IdSet, createIdSet, equalIdSets, createDeleteSetFromStructStore, createInsertSetFromStructStore, diffIdSet, mergeIdSets, insertIntoIdSet, iterateStructsByIdSet, gcIdSet, readIdSet, writeIdSet, encodeIdSet, decodeIdSet, IdMap, createIdMap, createContentAttribute, ContentAttribute, diffIdMap, encodeIdMap, createIdMapFromIdSet, createIdSetFromIdMap, insertIntoIdMap, mergeIdMaps, readIdMap, writeIdMap, decodeIdMap, filterIdMap, intersectSets, intersectMaps, $idSet, $idMapAny, $idMap` | content id algebra |
| Meta (`export *` from `utils/meta.js`) | `createContentIds, createContentIdsFromContentMap, createContentIdsFromDoc, createContentIdsFromDocDiff, excludeContentIds, excludeContentMap, mergeContentMaps, mergeContentIds, createContentMap, createContentMapFromContentIds, writeContentIds, encodeContentIds, readContentIds, decodeContentIds, writeContentMap, readContentMap, encodeContentMap, intersectContentMap, intersectContentIds, decodeContentMap, filterContentMap` | describe "which content" (inserts/deletes) with attributes |
| Codecs | `UpdateDecoderV1, UpdateDecoderV2, UpdateEncoderV1, UpdateEncoderV2` | |
| Ids | `ID, createID, compareIDs, findRootTypeKey, isParentOf` | |
| Positions | `createRelativePositionFromTypeIndex, createRelativePositionFromJSON, createAbsolutePositionFromRelativePosition, compareRelativePositions, AbsolutePosition, RelativePosition, relativePositionToJSON, encodeRelativePosition, decodeRelativePosition, createRelativePositionsFromDeltaPositions, createDeltaPositionsFromRelativePositions, createRelativePositionFromDeltaPosition, createDeltaPositionFromRelativePosition` | stable cursors |
| Snapshots | `Snapshot, createSnapshot, snapshot, emptySnapshot, createDocFromSnapshot, decodeSnapshot, encodeSnapshot, decodeSnapshotV2, encodeSnapshotV2, equalSnapshots, snapshotContainsUpdate` | `snapshot(doc)`, `createDocFromSnapshot(originDoc, snapshot, newDoc?)` (gc must be off) |
| Transactions | `Transaction, transact, cleanupYTextFormatting, findIndexSS, getItemCleanStart, getItemCleanEnd, tryGc` | |
| Undo | `UndoManager, undoContentIds` | `new UndoManager(typeScope, { captureTimeout = 500, deleteFilter, trackedOrigins = new Set([null]), ignoreRemoteAttributeChanges })`; `undoContentIds(ydoc, contentIds, opts?)` experimental |
| Events | `YEvent, getPathTo` | |
| Renderers | `AttributionsRenderer, createAttributionsRenderer, AbstractRenderer, createDiffRenderer, DiffRenderer, createSnapshotRenderer, SnapshotRenderer, $renderer, diffDocsToDelta` | attributed/diff views |
| Structs | `AbstractStruct, GC, Item, ContentBinary, ContentDeleted, ContentDoc, ContentEmbed, ContentFormat, ContentJSON, ContentAny, ContentString, ContentType, Skip` | |
| Debug | `logNode` | |
| `@y/y/testHelper` | `TestYInstance, TestConnector, init, compare, applyRandomTests, compareStructStores, compareIdSets, compareIdmaps, compareItemIDs, validateIdMap, createRandomIdSet, createRandomIdMap, encV1, encV2, enc, useV2` | convergence/fuzz testing |

`yjs` 13.6.33 differs: exports `Map, Array, Text, XmlText, XmlHook, XmlElement, XmlFragment,
YXmlEvent, YMapEvent, YArrayEvent, YTextEvent, YEvent, Item, AbstractStruct, GC, …` and
`PermanentUserData`, with `Doc#getMap/getArray/getText/getXmlFragment/getXmlElement`
([Y13] `src/index.js:3-20`; `src/utils/Doc.js:256-297`).

### `@y/protocols` 1.0.6-rc.1 (subpaths `./sync`, `./awareness`, `./auth`)

| Export | Signature | Purpose |
| --- | --- | --- |
| `messageYjsSyncStep1/2`, `messageYjsUpdate` | `0 / 1 / 2` | ids |
| `writeSyncStep1` | `(encoder, doc)` | send SV |
| `writeSyncStep2` | `(encoder, doc, encodedStateVector)` | send diff |
| `readSyncStep1` | `(decoder, encoder, doc)` | reply Step2 |
| `readSyncStep2` / `readUpdate` | `(decoder, doc, transactionOrigin, errorHandler?)` | apply (errors swallowed) |
| `writeUpdate` | `(encoder, update)` | |
| `readSyncMessage` | `(decoder, encoder, doc, transactionOrigin, errorHandler?) => messageType` | dispatcher |
| `Awareness` | `new Awareness(doc)`; `getLocalState, setLocalState, setLocalStateField, getStates, destroy` | presence |
| `outdatedTimeout` | `30000` | |
| `removeAwarenessStates` | `(awareness, clients, origin)` | |
| `encodeAwarenessUpdate` | `(awareness, clients, states = awareness.states)` | |
| `modifyAwarenessUpdate` | `(update, modify)` | |
| `applyAwarenessUpdate` | `(awareness, update, origin)` | |
| `messagePermissionDenied`, `writePermissionDenied(encoder, reason)`, `readAuthMessage(decoder, y, permissionDeniedHandler)` | auth | |

### `@y/websocket` 4.0.0-rc.4 ([YW] `src/y-websocket.js`)

| Export | Signature | Purpose |
| --- | --- | --- |
| `WebsocketProvider` | `new WebsocketProvider(serverUrl, roomname, doc, { connect = true, awareness, params = {}, protocols = [], WebSocketPolyfill, resyncInterval = -1, maxBackoffTime = 2500, disableBc = false, socketTimeout, shouldReconnect })`; methods `connect, disconnect, connectBc, disconnectBc, destroy`; getters `url, synced, syncStatus` | client provider |
| `messageSync, messageAwareness, messageAuth, messageQueryAwareness` | `0, 1, 2, 3` | frame types |
| `acceptableConnectionDelay` | `8000` | sync-status threshold |

### `@y/websocket-server` 0.1.5 (subpaths `./server`, `./utils`, `./callback`; bin `y-websocket-server`)

`setupWSConnection(conn, req, { docName, gc = true })`, `getYDoc(docname, gc = true)`,
`WSSharedDoc`, `docs`, `setPersistence({ bindState, writeState })`, `getPersistence()`,
`setContentInitializor(f)`, `callbackHandler(doc)`, `isCallbackSet` ([YWS] `src/utils.js:34-147, 230`;
`src/callback.js:8-13`).

### `@hocuspocus/server` 4.7.0 ([H] server/index.ts re-exports all of the below)

| Export | Signature | Purpose |
| --- | --- | --- |
| `Server` | `new Server(configuration?: Partial<ServerConfiguration>)`; `listen(port?, callback?)`, `destroy()`, `address`, `hocuspocus`, `httpServer` | HTTP + WS host |
| `Hocuspocus` | `new Hocuspocus(configuration?: Partial<Configuration>)`; `configure, handleConnection(websocket, request, context?), openDirectConnection(documentName, context?), closeConnections(documentName?), flushPendingStores(), getDocumentsCount(), getConnectionsCount(), createDocument, loadDocument, unloadDocument, storeDocumentHooks, hooks(name, payload, callback?)` | core |
| `Document` | extends `Y.Doc`; `merge, isEmpty(fieldName), onUpdate, beforeBroadcastStateless, beforeHandleAwareness, addConnection, removeConnection, getConnections, getConnectionsCount, getClients, applyAwarenessUpdate, broadcastStateless, relayStateless, flush, destroy`, `awareness`, `saveMutex` | server doc |
| `Connection` | `send, close(event?), sendStateless, handleMessage, readOnly, context, request, socketId, messageAddress` | per-doc connection |
| `MessageReceiver`, `IncomingMessage`, `OutgoingMessage` | wire helpers | |
| `useDebounce` (util) | debouncer | |
| types | `Configuration, Extension, HookName, HookPayloadByName, ConnectionConfiguration, MessageType, TransactionOrigin, ConnectionTransactionOrigin, RedisTransactionOrigin, LocalTransactionOrigin, isTransactionOrigin, shouldSkipStoreHooks, WebSocketLike, AwarenessUpdate, DirectConnection, DisconnectOptions, FlushOptions, on*Payload, before*Payload, after*Payload, fetchPayload, storePayload, StatesArray` | |
| Extension hooks | `onConfigure, onListen, onUpgrade, onConnect, connected, onAuthenticate, onTokenSync, onCreateDocument, onLoadDocument, afterLoadDocument, beforeHandleMessage, afterHandleMessage, beforeHandleAwareness, beforeSync, beforeBroadcastStateless, onStateless, onChange, onStoreDocument, afterStoreDocument, onAwarenessUpdate, onRequest, onDisconnect, beforeUnloadDocument, afterUnloadDocument, onDestroy` ([H] server/types.ts:87-136) | |

### `@hocuspocus/provider` 4.7.0

`HocuspocusProvider` (`new HocuspocusProvider({ name, url | websocketProvider, document?, awareness?,
token?, sessionAwareness?, forceSyncInterval?, flushDelay?, on* callbacks })`; methods `connect,
disconnect, destroy, attach, detach, sendStateless, sendToken, forceSync, setAwarenessField`;
props `isAuthenticated, authorizedScope, unsyncedChanges, hasUnsyncedChanges, synced`),
`HocuspocusProviderWebsocket` (shared socket with retry options `delay, factor, maxAttempts,
minDelay, maxDelay, jitter, timeout`), `AwarenessError`, types (`AuthorizedScope = "read-write" |
"readonly"`, `on*Parameters`, …) ([H] provider/index.ts; provider/HocuspocusProvider.ts:37-760;
provider/types.ts). `@hocuspocus/common`: `AuthMessageType`, `writeAuthentication`,
`writePermissionDenied`, `writeAuthenticated`, `writeTokenSyncRequest`, `readAuthMessage`, close
events, `SkipFurtherHooksError`, `awarenessStatesToArray`, `WsReadyStates`. Extensions:
`Database`, `Redis`, `SQLite`, `S3`, `Throttle` (IP rate-limit: 15 req / 60 s, 5 min ban),
`Webhook` (HMAC-signed `onChange/onCreate/onConnect/onDisconnect` events), `Logger`; transformer
`TiptapTransformer`, `ProsemirrorTransformer`.

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

**Steal**

- **State-vector handshake as the resumption primitive** (§9): no cursors to persist, works after
  any outage over any transport, idempotent by construction. For syncmesh's per-peer catch-up over
  BLE, "send me what my vector lacks" is simpler than log offsets — HLC-stamped events can carry an
  equivalent per-origin high-water mark.
- **Update algebra without materializing the doc** (`mergeUpdates`, `diffUpdate`,
  `intersectUpdateWithContentIds`, §7, §9): a relay can compact and serve and *filter* without
  understanding the content. syncmesh's relay could similarly answer "what does peer X lack" from
  stored envelopes alone.
- **Content-id sets (`createContentIdsFromUpdate`) to track confirmation** (§6, y-websocket
  `unconfirmedUpdates`): the client knows exactly which of its writes the server has echoed. That is
  the shape of a per-write ack in a mesh: compare ids, not timestamps.
- **Hocuspocus's hook pipeline shape** (§4): prioritized extensions, context accumulation from
  `onAuthenticate`, `SkipFurtherHooksError`, bounded pre-auth queues (§3) — a good model for
  syncmesh's relay policy points, and the pre-auth DoS limits are worth copying verbatim.
- **Token refresh in-band** (`onTokenSync`, server-initiated token request, §3).
- **Close-code taxonomy** with a 4400-4499 "don't reconnect" range (§7, §12).
- **`openDirectConnection`** (§7): server writes go through the same pipeline as client writes —
  matches syncmesh's "a server is a peer".
- **Publish the convergence test kit** (`@y/y/testHelper` `TestConnector` + `applyRandomTests`,
  §15). syncmesh should ship an equivalent random-delivery harness, not just transport tests.

**Avoid**

- **Rejection that the client silently ignores** (§7): Hocuspocus sends `SyncStatus(false)` and the
  provider drops it; the write stays local and is resent forever. syncmesh must surface a typed
  rejection to the author and stop resending.
- **Swallowing apply errors and acking anyway** (y-protocols `readSyncStep2`, §7 step 7).
- **Unauthenticated identities in the CRDT** (§3): clientIDs are random and forgeable; the
  "regenerate on collision" path ([Y] Transaction.js:310-313) shows there is no notion of who wrote.
  syncmesh's Ed25519 envelopes are the right call.
- **Post-apply hooks used as validation** (`onChange` cannot reject, §7 step 9).
- **Map LWW by clientID** (§8): deterministic but arbitrary; syncmesh's HLC LWW is a better user
  model for row fields.
- **Whole-document permission granularity** (§4).

**Open questions**

- Can syncmesh's text column kind (E26) adopt YATA/`Y.Node` text as the cell CRDT, and if so, can
  the authority use `createContentIdsFromUpdate` + `intersectUpdateWithContentIds` to accept or
  reject a text delta *before* merge (§7)? Rejected structs orphan later ones by origin — needs a
  "reject the author's whole causal suffix" rule.
- `undoContentIds` (§7) as a server-side compensating revert: is "apply, then publish a revert"
  acceptable for syncmesh rejections that arrive after a peer already merged the write over BLE?
- v13 ↔ v14 wire compatibility (§2) — matters if syncmesh ever interops with existing Yjs clients.
