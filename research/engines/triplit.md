# Triplit

| | |
|---|---|
| Repo | https://github.com/aspen-cloud/triplit |
| Commit | `d3029ee13e747abeeab8cf5bf64427f77a142e1f` (2025-09-10) |
| Clone root | `/tmp/triplit-20261005` — every path below is relative to it |
| Versions | `@triplit/db` 1.1.10, `@triplit/client` 1.0.50, `@triplit/server-core` 1.0.52, `@triplit/server` 1.1.8, `@triplit/react` 1.0.51 |

Packages read: `packages/db` (the embedded database used on both sides), `packages/client`
(`TriplitClient` + `SyncEngine`), `packages/server-core` (per-tenant `Server`, `SyncConnection`,
HTTP `Session`), `packages/server` (Hono/Node/Bun/Cloudflare hosting), plus `packages/react`,
`packages/integration-tests` and `packages/authjs-adapter` where they answer a section.

Important framing: this is Triplit **v1 "entity store"**, not the older triple store the name
suggests. Triple endpoints return HTTP 410 (`packages/server-core/src/session.ts:126-128`,
`:207-213`). Data is stored as whole entity documents plus one timestamp per entity.

---

## 1. Topology and roles

- **Star, client/server. The server is authoritative.** Clients only talk to one server over
  a WebSocket (`packages/client/src/transport/websocket-transport.ts:75-98`). There is no
  peer-to-peer path and no relay mode in the code.
- **Server processes.** One Node/Bun process (`packages/server/src/server.ts:39-77`) hosting one
  Hono app (`packages/server/src/hono.ts:64-496`) that owns one `DB` and one
  `Server` (`packages/server-core/src/triplit-server.ts:16-71`). The class doc reads "Represents a
  Triplit server for a specific tenant" (`triplit-server.ts:13-15`). A Cloudflare variant runs the
  same thing inside a single Durable Object named `'triplitDB'`
  (`packages/cf-worker-server/src/standard.ts:6-32`).
- **All live-query state is in memory in that process.** Each WebSocket gets a `SyncConnection`
  (`triplit-server.ts:81-89`); every connection's queries subscribe into the one shared IVM of the
  DB (`sync-connection.ts:331-341`; `db.withSessionVars` is a `Proxy` that only swaps `session`,
  `packages/db/src/session.ts:30-48`). A 10 ms interval flushes buffered results to every
  connection (`triplit-server.ts:66-70`). No horizontal scaling story exists in the code
  (**UNVERIFIED** whether a hosted product does more).
- **Client.** `TriplitClient` wraps a local `DB` whose entity store is `EntityStoreWithOutbox`
  (`packages/client/src/client/triplit-client.ts:114-120`) plus a `SyncEngine`
  (`triplit-client.ts:224-228`). An optional `WorkerClient` runs the client in a
  `SharedWorker`/`Worker` (`packages/client/src/worker-client/worker-client.ts:42-51`).
- **Who decides.** The server stamps every accepted batch with its own HLC
  (`sync-connection.ts:390`) and validates schema plus permissions. The client skips permission
  rules entirely (`triplit-client.ts:54-55`, `SKIP_RULES = true`).

## 2. Data model and schema

**Definition.** A schema is a plain object of collections, each with `schema`, optional
`relationships` and `permissions` (`packages/db/src/schema/types/models.ts:26-33`). The builder is
the `Schema` class, imported by users as `S`
(`packages/integration-tests/tests/outbox.spec.ts:3`):

```ts
import { TriplitClient, Schema as S } from '@triplit/client';

const schema = {
  roles: { user: { match: { sub: '$userId' } } },
  collections: S.Collections({
    posts: {
      schema: S.Schema({ id: S.Id(), title: S.String(), authorId: S.String() }),
      permissions: {
        user: {
          read: { filter: [true] },
          insert: { filter: [['authorId', '=', '$role.userId']] },
        },
      },
    },
  }),
};
```
(adapted from `packages/integration-tests/tests/outbox.spec.ts:289-327`)

**Types** (`packages/db/src/schema/builder.ts:21-192`): `Id`, `String`, `Number`, `Boolean`,
`Date`, `Record` (nested object), `Set` (of primitives), `Json`, `Optional(...)`, plus relation
helpers `RelationMany`, `RelationOne`, `RelationById` (`builder.ts:92-149`). Options include
`nullable`, `default`, `enum` (enum is checked in schema diffs, `diff-issues.ts:351-366`). Arrays
inside `Json` are replaced wholesale on update (`packages/db/src/db-transaction.ts:366-371`).
`Set` is stored as a map `value → true|false` (`db-transaction.ts:350-361`, `:400-450`).

**Storage shape of a change.** `DBChanges = Record<collection, { sets: Map<id, Change>,
deletes: Set<id> }>`; a `Change` with an `id` key is an insert, without is an update patch
(`packages/db/src/types.ts:16-27`, `entity-data-store.ts:129-133`).

**Ids.** Generated **client-side** at insert time if absent:
`parsed.id = Type.defaultValue(S.Id())` (`db-transaction.ts:142-145`). Default format is
`nanoid`; `uuidv4`/`uuidv7` are options (`builder.ts:25-30`, `:202-215`;
`schema/data-types/type.ts:499-505`). The server accepts any id it is sent; the `id` attribute is
immutable after insert (`db-transaction.ts:190-194`).

**Relationships** are named sub-queries, not foreign keys: `RelationMany(collection, { where,
order, limit })` returns `{ query, cardinality: 'many' }` (`builder.ts:92-108`). Nothing enforces
referential integrity.

**Schema evolution.**
- `DB.overrideSchema` diffs old vs new (`packages/db/src/db.ts:604-708`). A list of
  "dangerous edits" (`schema/diff-issues.ts:259-366`) — removing an attribute, optional→required,
  type change, adding a non-optional attribute to an existing collection, nullable→non-nullable,
  enum change — is checked against existing data (`getSchemaDiffIssues`, `db.ts:663-678`). If
  data violates, the change fails with `EXISTING_DATA_MISMATCH`; with
  `failOnBackwardsIncompatibleChange` any issue fails it (`db.ts:682-692`). No data migration
  hook exists; the "cure" is advice text such as "make 'x' optional" (`diff-issues.ts:283-285`).
- **Server side compatibility list.** On a successful change the server stores a list of schema
  hashes that are backwards compatible (`triplit-server.ts:31-65`). A connecting client may send
  its schema hash; the server either accepts it, asks for the schema (`SCHEMA_REQUEST`), or closes
  with `SCHEMA_MISMATCH` (`sync-connection.ts:97-129`, `:436-485`).
- **But the shipped client never sends a hash**: `SyncEngine.createConnection` passes
  `syncSchema: false, schema: undefined` (`packages/client/src/sync-engine.ts:821-826`). The
  server then treats it as schemaless and lets it sync; writes are still validated against the
  server schema (`sync-connection.ts:99-104`). So "client on N+1 meets data on N" is handled only
  by per-write validation rejection and by decode on read.
- **Client cache on a new schema.** `createDB` loads the stored schema and calls
  `overrideSchema` with the app's schema; on failure the client keeps the old stored schema and
  logs `SCHEMA_UPDATE_FAILED` (`db.ts:978-1025`; `triplit-client.ts:169-183`).
- Optional `syncSchema` subscribes to `_metadata/_schema` from the server
  (`triplit-client.ts:153-167`).

## 3. Identity and auth

- **Credential: a JWT.** WebSocket: `?token=` query param (`websocket-transport.ts:85-91`).
  HTTP: `Authorization: Bearer` (`hono.ts:358-385`).
- **Verification** happens once at socket open (`hono.ts:210-231`) and on every HTTP request
  (`hono.ts:358-385`), with `jose.jwtVerify` (`packages/server-core/src/token.ts:49-127`).
  Key source: Triplit's own `jwtSecret` for tokens carrying `x-triplit-token-type`, else
  `externalJwtSecret` (`token.ts:76-101`). The secret may be a PEM SPKI (RS256), a JWK JSON (RS256)
  or a raw HMAC secret (`token.ts:35-47`). **No JWKS URL fetch** — a static key only.
  `claimsPath` lets claims sit nested inside an external token (`token.ts:80-88`).
- **Token types** `test | anon | secret` (`token.ts:18-31`). `secret` is the service key: it
  skips all permission rules (`session.ts:49-51` in server-core, used at
  `sync-connection.ts:393`, `:324-326`).
- **Expiry enforcement.** The server stores `exp` on the socket and closes with
  `TOKEN_EXPIRED, retry:false` before sending *any* outgoing message or handling any incoming one
  after expiry (`hono.ts:246-259`, `:277-285`).
- **Refresh.** `startSession(token, connect, { refreshHandler, interval })`
  (`triplit-client.ts:1075-1106`). The sync engine sets a timer for `exp − 1 s`
  (`sync-engine.ts:243-283`), calls `refreshHandler`, then `updateSessionToken`, which refuses a
  token whose roles differ (`sync-engine.ts:289-325`) and POSTs `/update-token` with the new
  bearer (`sync-engine.ts:494-513`). The server checks role equivalence again and only updates
  the stored expiry — **the connection keeps the old token's claims as its session variables**
  (`hono.ts:387-420`, sets only `ws.tokenExpiration`).
- **Better Auth.** No integration in code. Any provider works if it signs a JWT with a key
  that can be pasted into `EXTERNAL_JWT_SECRET` (**UNVERIFIED** for Better Auth's JWT plugin;
  there is no JWKS fetch). **Clerk** is documented, not coded
  (`packages/docs/src/pages/auth/integration-guides/clerk.mdx:35`, `:60-75`):

  ```ts
  getToken().then((token) => {
    client.startSession(token, true, { refreshHandler: getToken });
  });
  ```
- **Auth.js** adapter stores users/sessions in Triplit collections via `HttpClient`
  (`packages/authjs-adapter/src/index.ts:25-60`).
- **Device identity.** None. The client id is `Math.random().toString(36)` per `TriplitClient`
  construction (`triplit-client.ts:119`; the `clientId` option is ignored), and the server
  assigns a fresh UUID per socket (`hono.ts:238`). No device keys or signatures.

## 4. Permissions

- **Declared** in the schema per collection, per role, per operation `read | insert | update |
  postUpdate | delete`, each a `filter` in the query `where` language
  (`schema/types/models.ts:100-119`).
- **Roles** match JWT claims with patterns; `$`-prefixed values bind role variables
  (`packages/db/src/session.ts:55-71`). Defaults: `anonymous` matches
  `x-triplit-token-type: 'anon'`, `authenticated` matches any `sub` into `$role.sub`
  (`schema/roles.ts:3-14`).
- **Read = query rewrite.** `prepareQueryFilters` appends `OR(role filters)` to the user's
  `where` (`query/prepare-query.ts:369-455`). Role variables are bound as `$role`
  (`prepare-query.ts:425`). Nested relational filters inside a write rule are checked with **read**
  rules (`prepare-query.ts:395-408`).
- **Write = per-row predicate over the delta**, evaluated inside the write transaction after the
  change is applied to the tx (`entity-data-store.ts:142-160`; `db.ts:829-889`). The entity
  checked: insert → `next`; update → `prev` (rule `update`) and then `next` (rule `postUpdate`);
  delete → `prev` (`db.ts:836-849`). `$prev` is available to write rules (`db.ts:862`).
  Evaluation is `satisfiesFilters(entity, preparedPermissions, queryEngine)`, so relational
  filters (`exists`) read through the same transaction (`db.ts:875-880`).
- **Default.** If a collection has **no** `permissions` key it is open
  (`db.ts:854-855`, `prepare-query.ts:380-381`). If it has permissions but none of the session's
  roles define the operation, access is denied with a `[false]` filter, except `postUpdate`, which
  is optional (`prepare-query.ts:440-447`). An empty filter array means deny (`:391-393`).
- **Asymmetry.** Reads silently filter rows; writes throw `WritePermissionError` (HTTP 401
  status, `errors.ts:172-193`). The client enforces nothing (`triplit-client.ts:54-55`), so a
  client can optimistically show a write the server will reject.
- **Context variables.** `$role.*`, `$session.*` (all token claims), `$global.*` (DB variables),
  `$prev.*` (write rules), query `vars` (`db.ts:799-804`, `:862`; `prepare-query.ts:425`).
- **Reuse.** `S.Filter(...)` is an identity helper for typing a filter (`builder.ts:185-191`);
  `or`, `and`, `exists` helpers (`packages/db/src/filters.ts:427-470`). Reuse is by plain JS
  constants; there is no rule composition language.

## 5. Reads and lookups

- **Query API.** Builder `client.query('posts').Where(...).Order(...).Limit(n).After(cursor)
  .Include('author').Select([...]).Vars({...})`
  (`packages/db/src/query/query-builder.ts:65-293`); the result is a plain `CollectionQuery`
  object (`query/types/index.ts:41-55`).
- **By id.** `.Id(id)` (`query-builder.ts:91`), `client.fetchById(collection, id)`
  (`triplit-client.ts:375-385`). Unique keys other than `id` are not a concept.
- **Joins.** `Include(alias)` of a named relationship, or ad hoc `SubqueryOne/SubqueryMany`
  (`query-builder.ts:159-293`); `exists(...)` in `where` (`filters.ts:455-470`).
- **Ordering / pagination.** `Order`, `Limit`, `After([cursor, inclusive])`
  (`query-builder.ts:107-145`). Client helpers `subscribeWithPagination` (re-subscribes with
  limit+2 window, forces a final `id` order, `triplit-client.ts:769-960`) and
  `subscribeWithExpand` (`:971-1031`).
- **Fetch policies.** `local-first` (default; if the query was never synced, wait for server
  once), `local-only`, `remote-first`, `remote-only` (HTTP), `local-and-remote` with timeout
  (`triplit-client.ts:299-352`; seen-state is stored as `query-state/<hash>` metadata,
  `sync-engine.ts:575-586`).
- **Live queries.** `client.subscribe(query, onResults, onError, opts)` subscribes the local IVM
  first and fires local results immediately (`triplit-client.ts:558-565`), then sends
  `CONNECT_QUERY` to the server (`:567-574`; `sync-engine.ts:672-757`). On the server the query is
  rewritten with read permissions and subscribed into the shared IVM
  (`sync-connection.ts:307-370`). `subscribeWithStatus` exposes
  `{ results, error, fetching, fetchingLocal, fetchingRemote }`
  (`triplit-client.ts:611-713`); React's `useQuery` wraps it
  (`packages/react/src/use-query.ts:85-99`).
- **Granularity.** Server → client is **whole entities**: query results are turned into
  `sets` of full entity docs (`ivm/utils.ts:341-366`), diffed per connection against what that
  connection already holds, and entities that left every query on the connection are sent as
  **deletes** (`sync-connection.ts:169-198`; `ivm/utils.ts:295-339`). Client side, the IVM recomputes
  views and calls listeners with a freshly mapped array (`db.ts:1039-1083`) — no identity
  preservation of result objects (**UNVERIFIED** for React-level memoisation).
- **Partial replication.** The client cache holds the union of its connected queries. When an
  entity leaves every query's window it is deleted from the client cache. Queries with `exists`
  sub-queries or relational order are re-fetched instead of incrementally updated
  (`ivm/ivm.ts:267` region).
- **Background sync.** `subscribeBackground(query)` syncs into the cache without local listeners
  (`triplit-client.ts:739-754`).

## 6. Writes

- **API.** `client.insert(collection, obj)` returns the decoded inserted entity;
  `client.update(collection, id, patchOrFn)` and `client.delete(collection, id)` return
  `void`; `client.transact(async (tx) => …)` returns the callback's output
  (`triplit-client.ts:267-279`, `:440-491`). Updates accept either a patch object or a mutator
  function over an update proxy that records changes (`db-transaction.ts:155-215`, `:308-398`).
- **Optimistic application.** `DB.transact` builds a change buffer in a `DBTransaction`
  (`db-transaction.ts:52-73`), then `entityStore.applyChanges` — on the client that only writes
  into the **outbox** double buffer (`entity-store-with-outbox.ts:40-46`). Reads overlay the
  outbox on top of the synced cache (`entity-store-with-outbox.ts:88-116`;
  `overlay-change-buffer.ts:12-58`).
- **Validation on the client.** Encoding against the schema throws `DBSerializationError` on
  type mismatch (`schema/data-types/type.ts:109-200`, called from `db-transaction.ts:457-466`).
  Permission rules are skipped (`SKIP_RULES`, `triplit-client.ts:54-55`).
- **Batching.** A `transact` is one change set; it merges into the outbox, where later patches to
  the same entity are deep-merged (`durable-write-buffer.ts:24-49`). After commit a 20 ms
  trailing throttle refreshes views and calls `syncWrites()` (`triplit-client.ts:134-145`).
- **The promise resolves on local commit.** It never reflects server acceptance; there is no
  write handle.

## 7. Backend ingest, rejection and rollback

### How the server receives a write

1. **Transport/frame.** One JSON text frame `{"type":"CHANGES","payload":{"changes":<SuperJSON>}}`
   (`sync-engine.ts:183-190`; type `ClientChangesMessage`,
   `packages/client/src/@triplit/types/sync.ts:106`). Messages above 0.5 MB are split into `CHUNK`
   frames and reassembled server side (`websocket-transport.ts:9`, `:45-71`;
   `sync-connection.ts:417-434`).
2. **What is sent.** The whole *locked* half of the outbox double buffer, i.e. every pending
   change merged into one `DBChanges` (`sync-engine.ts:346-408`). At most one batch is in flight
   (`syncInProgress`, `sync-engine.ts:350-355`, `:390`).
3. **HTTP path** (no outbox): `POST /insert | /update | /delete | /bulk-insert | /apply-changes`
   (`hono.ts:446-493` → `triplit-server.ts:99-202` → `session.ts:145-275`).

### Validation order for a `CHANGES` frame (exact)

1. **Token expiry**: closes with `TOKEN_EXPIRED` (`hono.ts:277-285`).
2. **JSON parse** of the frame; on failure `ERROR MalformedMessagePayloadError`
   (`hono.ts:286-295`).
3. **Handshake gate** `canSync`; otherwise `ERROR 'Server not ready for messages'`
   (`sync-connection.ts:500-505`).
4. **Deserialize** (SuperJSON) and **stamp**: `const timestamp = this.db.clock.next();`
   (`sync-connection.ts:389-390`). The client's own clock is not used.
5. `db.applyChangesWithTimestamp(changes, timestamp, { skipRules: hasAdminAccess(token) })`
   (`sync-connection.ts:392-394`) opens one KV transaction for the whole batch (`db.ts:576-595`):
   1. **Metadata LWW prune** — per-entity timestamp compare; on the server the fresh timestamp is
      always newest so nothing is pruned (`entity-metadata-store.ts:28-96`).
   2. **Deletes first**, removing the entity row (`entity-data-store.ts:123-128`).
   3. **Sets**: a change with `id` is an insert, or an *upsert* if the row exists; it is schema
      validated with `Type.validateEncoded` (partial for upserts). A patch without `id` is an
      update: **silently skipped if the entity no longer exists**, else partially validated
      (`entity-data-store.ts:60-94`, `:129-139`; validator at `db.ts:806-826`).
   4. **Permission checks per delta**, after all writes are staged in the tx: insert → `insert`;
      update *and upsert* → `update` then `postUpdate`; delete → `delete`
      (`entity-data-store.ts:142-160`).
   5. `kvTx.commit()` (`db.ts:593`).
6. **Ack**: `sendMessage('CHANGES_ACK', { timestamp })`, then update views and broadcast
   (`sync-connection.ts:395-398`).

```ts
async handleChangesMessage(msgParams) {
  const changes = SuperJSON.deserialize<DBChanges>(msgParams.changes);
  const timestamp = this.db.clock.next();
  try {
    await this.db.applyChangesWithTimestamp(changes, timestamp, {
      skipRules: hasAdminAccess(this.token),
    });
    this.sendMessage('CHANGES_ACK', { timestamp });
    …
  } catch (e) {
    this.sendErrorResponse('CHANGES', error, {
      failures: Object.keys(changes).map((collection) => ({
        txId: JSON.stringify(timestamp), collection, error: error.toJSON(),
      })),
    });
  }
}
```
(`packages/server-core/src/sync-connection.ts:388-415`)

### Can it reject? What triggers it?

Yes, and **the whole batch is all-or-nothing**: any throw aborts the transaction (no commit,
`db.ts:581-593`). Triggers: schema validation (`DBSerializationError`, `db.ts:816-825`), a
permission predicate failing (`WritePermissionError`, `db.ts:881-888`), an invalid delta
(`entity-data-store.ts:155-158`), or any unknown exception (wrapped as a generic
`TriplitError`, `sync-connection.ts:401-405`). An update to a deleted entity is **not** a
rejection — it is dropped silently (`entity-data-store.ts:86`).

**Gotcha found in code:** an insert of an id that already exists is an `upsert` and is checked
against the **update** rule (`entity-data-store.ts:66`, `:76`, `:147-152`). A retried insert (see
idempotency below) can therefore be rejected for a user who may insert but not update.

### What the author sees

- The original `insert/update/transact` promise has long resolved; nothing rejects.
- Server sends `ERROR { messageType: 'CHANGES', error, metadata: { failures: [{ txId,
  collection, error }] } }` (`sync-connection.ts:407-413`; type at
  `@triplit/types/sync.ts:53-66`). Every collection in the batch gets the same error.
- Client callbacks: `onFailureToSyncWrites((error, failedChanges) => …)` and per-entity
  `onEntitySyncError(collection, id, (error, change) => …)` (`sync-engine.ts:1199-1218`;
  registration `:540-556`). Deletes in the failed batch do not reach per-entity callbacks
  ("TODO: layer in deletes", `sync-engine.ts:1203`). `onSyncMessageReceived` sees the raw frame.

### Rollback / rebase of optimistic state

**There is no automatic rollback.** On `ERROR` for `CHANGES` the client merges the newer
unlocked buffer *into* the failed locked buffer, clears the unlocked one and swaps, so all pending
writes (failed plus newer) become the active outbox again (`sync-engine.ts:1179-1198`):

```ts
const failedChanges = await outbox.getLockedBuffer().getChanges(kvTx);
await outbox.getLockedBuffer().write(kvTx, await outbox.getUnlockedBuffer().getChanges(kvTx));
await outbox.getUnlockedBuffer().clear(kvTx);
await kvTx.commit();
outbox.lockAndSwitchBuffers();
this.syncInProgress = false;
```

The optimistic state stays visible via the overlay. Undo is manual:
`client.clearPendingChangesForEntity(collection, id)` or `client.clearPendingChangesAll()`
compute a rollback change set from the synced cache, drop the outbox entries and refresh views
(`sync-engine.ts:410-489`).

**Rebase on success.** On `CHANGES_ACK` the client writes the acked batch into its synced cache
with the server timestamp (bypassing IVM), clears the locked buffer, fires
`onEntitySyncSuccess`, and syncs the next batch (`sync-engine.ts:909-952`). Incoming server data
for an entity with pending outbox changes is pruned/merged so the outbox still wins locally
(`entity-store-with-outbox.ts:48-86`).

### The queue after a rejection: blocks

The rejected changes are resent with every later batch (next local commit via the throttle, or
next connect via `initializeSync`, `sync-engine.ts:837-848`) and the server rejects the whole
batch again. **The outbox is stuck until the app clears the offending entries.** The integration
test states it: "user attempts to insert another post but the delete sitting in their outbox is
blocking it" (`packages/integration-tests/tests/outbox.spec.ts:519-534`), then
`clearPendingChangesForEntity('posts', '1')` unblocks it and a `CHANGES_ACK` follows
(`outbox.spec.ts:534-541`).

### Idempotency and dedup

None. No mutation id or client sequence number exists in `ClientChangesMessage`
(`@triplit/types/sync.ts:106`). If the socket drops after the server committed but before the
ack arrives, `resetSyncConnectionState` clears `syncInProgress` and the locked buffer is resent
on reconnect (`sync-engine.ts:1144-1150`, `:371-377`). The server stamps it again with a newer
timestamp: patches re-apply (state-based, mostly harmless, but they can overwrite another
client's write that landed in between) and inserts become upserts checked by the update rule.
The `txId` in errors is just the server timestamp (`sync-connection.ts:409`).

### Writes made directly to the backend database

- Through Triplit with a `secret` token: HTTP `/insert`, `/update`, `/delete`, `/bulk-insert`,
  `/apply-changes` skip rules and go through the same `DB` (`session.ts:145-275`). `transact`
  fires `onCommit` listeners (`db.ts:556-559`), and the server's listener updates views and
  broadcasts (`triplit-server.ts:27-30`); `/apply-changes` broadcasts explicitly
  (`session.ts:223-224`).
- Behind Triplit's back (editing the SQLite/LMDB file): there is no change capture; only
  `onCommit` and explicit calls drive the IVM, so connected clients see nothing until they
  re-query. This is inferred from the above (**UNVERIFIED** by test).

## 8. Conflict resolution and merge

- **Server-arrival order wins, at entity-timestamp granularity with field-level patch merge.**
  Each entity has one timestamp in the metadata store (`entity-metadata-store.ts:56-66`,
  `:77-92`). Because the server stamps every batch with `clock.next()` on arrival
  (`sync-connection.ts:390`), the last batch to reach the server wins. Within an entity only the
  patched fields change: `applyChange` deep-merges objects and replaces scalars and arrays
  (`entity-data-store.ts:196-232`).
- **Client side.** Server data carries the server timestamp and is LWW-pruned against the
  per-entity timestamp (`entity-metadata-store.ts:28-96`); pending outbox changes overlay it
  (`entity-store-with-outbox.ts:48-116`).
- **Delete vs update.** Delete removes the row; a later patch to that id is dropped
  (`entity-data-store.ts:80-94`); a later full insert resurrects it. Metadata timestamps for
  deleted entities persist (they are never removed in `entity-metadata-store.ts`), which is the
  only tombstone.
- **Sets** are element-wise add/remove maps (`db-transaction.ts:400-450`). **Counters, lists,
  text:** no merge types; arrays live in `Json` and are replaced wholesale
  (`db-transaction.ts:366-371`). No CRDTs.
- **Clocks.** `HybridLogicalClock` `[physicalMs, logical, clientId]`
  (`hybrid-clock.ts:5-53`), not persisted ("TODO use KV / make durable", `hybrid-clock.ts:4`). On
  the client it matters little because client timestamps are never sent.

## 9. Sync protocol

**Wire format.** JSON text frames `{ type, payload }`; `DBChanges` (Maps/Sets) are serialized
with SuperJSON (`sync-engine.ts:183-190`, `:867`). Messages
(`packages/client/src/@triplit/types/sync.ts:45-129`):

| Direction | Type | Payload |
|---|---|---|
| C→S | `CONNECT_QUERY` | `{ id: hash(query), params: CollectionQuery, state?: { timestamp, entityIds } }` |
| C→S | `DISCONNECT_QUERY` | `{ id }` |
| C→S | `CHANGES` | `{ changes }` |
| C→S | `CHUNK` | `{ data, total, index, id }` |
| C→S | `UPDATE_TOKEN` | `{ token }` (WS path; client uses HTTP `/update-token` instead) |
| C→S | `SCHEMA_RESPONSE` | `{ schema }` |
| C→S | `PING` | `{ clientTimestamp }` |
| S→C | `READY` | `{ clientId }` |
| S→C | `ENTITY_DATA` | `{ changes, timestamp, forQueries: string[] }` |
| S→C | `CHANGES_ACK` | `{ timestamp }` |
| S→C | `ERROR` | `{ messageType, error, metadata? }` |
| S→C | `CLOSE` | `{ type, retry, message? }` |
| S→C | `SCHEMA_REQUEST` | `{}` |
| S→C | `PONG` | `{ clientTimestamp, serverTimestamp }` |

**Handshake.** Socket open → token check → `SyncConnection.start()` → `READY`
(`hono.ts:210-275`; `sync-connection.ts:97-129`). On `READY` the client flushes its outbox and
sends `CONNECT_QUERY` for every mounted query (`sync-engine.ts:972-981`, `:837-848`).

**Cursor / checkpoint.** A single client-wide `latest_server_timestamp` is stored on every
`ENTITY_DATA` (`sync-engine.ts:876-879`, written in a separate tx: "TODO do in same
transaction"). On (re)connect a query sends `state = { timestamp: latest_server_timestamp,
entityIds: ids currently matching in the synced cache }` (`sync-engine.ts:693-740`). The server
skips entities whose stored timestamp is older than the checkpoint, and for ids no longer in the
result re-fetches them by id to send updates or deletes (`sync-connection.ts:200-285`). So
catch-up = **re-run the query, send the delta against the client's id list**. There is no log.

**Live.** Each commit → `updateQueryViews` → per-connection diff buffered → flushed every
10 ms as one `ENTITY_DATA` covering all changed queries (`triplit-server.ts:66-70`;
`sync-connection.ts:294-305`). Its `timestamp` is `clock.current()` (`sync-connection.ts:298`).

**Gaps / resumption.** No sequence numbers on frames; correctness on reconnect relies on the
checkpoint re-query above. **Compaction / GC:** n/a — no op log is kept; per-entity metadata
timestamps grow forever. **Partial sync** is query-scoped (section 5).

## 10. Storage

- **KV abstraction** `get/set/delete/scan/count` with transactions and prefix scopes
  (`packages/db/src/types.ts:98-138`). Layout: `data/<collection>/<id> → entity`,
  `metadata/<collection>/<id> → timestamp`, `metadata/highestTimestamp`
  (`entity-store.ts:18-24`; `entity-metadata-store.ts:12-18`), `_metadata/*` for schema, query
  state, compatibility list (`db.ts:710-720`), and on the client `buf0/*`, `buf1/*` for the outbox
  (`entity-store-with-outbox.ts:24-29`).
- **Client.** Default storage is **memory** (`packages/client/src/storage.ts:59`). `indexeddb`
  persists, with an in-memory BTree cache loaded at open (`kv-store/storage/indexed-db.ts:20-60`).
  Expo SQLite and others are importable (`packages/client/src/storage/*.ts`).
- **Server.** `lmdb`, `sqlite` (better-sqlite3 or `bun:sqlite`), `sqlite-worker`, `memory`
  (`packages/server/src/storage.ts:8-82`). SQLite is one table
  `data (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID` in WAL mode
  (`kv-store/utils/sqlite.ts:43`, `:113-118`). Cloudflare: Durable Object storage
  (`kv-store/storage/cf-durable-object.ts`).
- **Persisted = state, not log.** Current entity documents plus per-entity timestamps; the client
  additionally persists the outbox.

## 11. Offline and durability

- **Offline writes** go to the durable outbox (with IndexedDB) and are visible locally at once.
  `syncWrites` is a no-op while the socket is not open (`sync-engine.ts:356-367`); they are sent
  on the next `READY` (`sync-engine.ts:837-843`).
- **Offline reads** are local queries over cache + outbox. `local-first` fetch of a never-synced
  query falls back to local data when the client does not intend to connect
  (`triplit-client.ts:312-325`).
- **Restart.** Outbox halves are durable, but which half is "locked" is an in-memory index
  (`double-buffer.ts:17`), reset to 0 on restart, so the send order of the two halves across a
  restart is not guaranteed (code-derived; **UNVERIFIED** in tests). Query "seen" flags and
  `latest_server_timestamp` persist in `_metadata` (`sync-engine.ts:575-586`, `:876-879`).
- **Multi-tab.** Separate `TriplitClient`s on one IndexedDB each keep their own in-memory cache
  and outbox index; the supported multi-tab path is `WorkerClient`, which runs one client in a
  `SharedWorker` (`worker-client.ts:42-51`).

## 12. Transports

- **WebSocket** is the only working sync transport (`websocket-transport.ts`). Chunking above
  512 KB (`:9`, `:45-71`). A pluggable `SyncTransport` interface exists
  (`packages/client/src/transport/types/index.ts:18-41`).
- `HttpTransport` (SSE + `POST /message`) exists client-side
  (`transport/http-transport.ts:30-75`) but the server routes are commented out
  (`packages/server/src/legacy-node-server.ts:338`, `:430`) and absent from the Hono server — dead.
- **Reconnect.** Exponential backoff starting 250 ms, doubling to 5 min, reset on open
  (`sync-engine.ts:1064-1073`, `:1258-1261`). Close reasons carrying `retry:false`
  (`UNAUTHORIZED`, `TOKEN_EXPIRED`, `ROLES_MISMATCH`, `SCHEMA_MISMATCH`) stop reconnection and fire
  `onSessionError` (`sync-engine.ts:1000-1057`).
- **Keepalive.** Client `PING` every 45 s by default (`triplit-client.ts:223`;
  `sync-engine.ts:161-181`). The server only answers `PONG` (`sync-connection.ts:487-492`); the
  `'No Pong Received': 3000` close code is declared but unused (`server-core/src/errors.ts:9`).
- No P2P, BLE, WebRTC or LAN transport.

## 13. Presence, ephemeral state and blobs/files

n/a — no presence, ephemeral channel, or blob/file API exists in `packages/db`, `client`,
`server-core` or `server` (searched for presence/ephemeral/blob/upload; only unrelated hits in
storage code and multipart parsing of `/bulk-insert-file`, `hono.ts:459-480`).

## 14. Errors, observability and devtools

- **Errors.** Everything extends `TriplitError { name, message, baseMessage, contextMessage,
  status }` with `toJSON`/`fromJson` (`packages/db/src/errors.ts:21-62`); 32 subclasses in db
  (`errors.ts`), server-core adds auth/message errors (`server-core/src/errors.ts:14-238`), client
  adds connection/session errors (`packages/client/src/errors.ts:3-118`).
- **Hooks.** `onSyncMessageReceived`, `onSyncMessageSent`, `onEntitySyncSuccess`,
  `onEntitySyncError`, `onFailureToSyncWrites`, `onSessionError`, `onConnectionStatusChange`
  (`triplit-client.ts:1123-1225`).
- **Logging.** `@triplit/logger` with handlers; `logLevel: 'debug'` also keeps logs in a
  `MemoryHandler` (`triplit-client.ts:194-202`). Server logs every message and response
  (`hono.ts:297`, `triplit-server.ts:198-200`); Sentry optional (`server/src/server.ts:10-37`).
- **Devtools.** `@triplit/console` web app (`packages/console/src`). The server exposes
  `globalThis.db`, `globalThis.server` and `showSubscribedQueries()` for debugging
  (`hono.ts:138-163`). No telemetry/metrics export found.

## 15. Testing

Nothing is shipped as a public test kit. The private `integration-tests` package
(`packages/integration-tests/package.json:4`) has:
- `TestTransport` — an in-process `SyncTransport` wired straight to a `Server`, with a latency
  knob (`utils/test-transport.ts:26-128`, `simulateNetwork` at `:146-148`).
- `tempTriplitServer()` — a real Hono server on a random port with in-memory storage, disposable
  with `using` (`utils/server.ts:4-60`).
- Token helpers (`utils/token.ts`), message spies (`utils/client.ts`).
- `DB` itself defaults to an in-memory BTree KV (`db.ts:109`), so unit tests construct it
  directly (`packages/db/test/*.spec.ts`). No time-control utility.

## 16. Public API catalog

`@triplit/client` re-exports all of `@triplit/db` (`packages/client/src/index.ts:2`).

| Package | Export | Signature (as declared) | Purpose |
|---|---|---|---|
| client | `TriplitClient` | `new TriplitClient<M>(options?: ClientOptions<M>)` (`triplit-client.ts:105`) | Local DB + sync engine |
| client | `.transact` | `transact<Output>(callback: (tx: DBTransaction<M>) => Promise<Output>, options?: Partial<ClientTransactOptions>): Promise<Output>` (`:267`) | Multi-op local tx |
| client | `.insert` | `insert<CN>(collectionName: CN, object: WriteModel<M, CN>)` (`:440`) | Insert, returns entity |
| client | `.update` | `update<CN>(collectionName: CN, entityId: string, data: UpdatePayload<M, CN>)` (`:460`) | Patch or mutator fn |
| client | `.delete` | `delete<CN>(collectionName: CN, entityId: string)` (`:480`) | Delete |
| client | `.query` | `query<CN>(collectionName: CN)` (`:287`) | Query builder |
| client | `.fetch` / `.fetchOne` / `.fetchById` | `fetch<Q>(query: Q, options?: Partial<ClientFetchOptions>): Promise<FetchResult<M, Q, 'many'>>` (`:299`, `:420`, `:375`) | One-shot reads with policy |
| client | `.subscribe` | `subscribe<Q>(query: Q, onResults, onError?, options?: Partial<SubscriptionOptions>)` → `() => void` (`:516`) | Live query |
| client | `.subscribeWithStatus` | `(query, callback: (state: SubscriptionSignalPayload<M, Q>) => void, options?) => () => void` (`:594`) | Live query + loading flags |
| client | `.subscribeBackground` | `(query, options?: SubscribeBackgroundOptions)` (`:739`) | Sync to cache only |
| client | `.subscribeWithPagination` / `.subscribeWithExpand` | returns `PaginatedSubscription` / `InfiniteSubscription` (`:769`, `:971`) | Paging helpers |
| client | `.startSession` / `.endSession` / `.updateSessionToken` | `startSession(token: string \| undefined, connect = true, refreshOptions?: TokenRefreshOptions)` (`:1075-1121`) | Auth session |
| client | `.connect` / `.disconnect` / `.ping` / `.syncWrites` | (`:1166-1236`) | Connection control |
| client | `.clearPendingChangesForEntity` / `.clearPendingChangesAll` | `(collection: string, id: string)` / `()` (`:1251-1261`) | Manual rollback |
| client | `.on*` hooks | see section 14 | Observability |
| client | `.clear` / `.reset` | `clear(options: ClearOptions = { full: false })` (`:394`) | Wipe local DB |
| client | `HttpClient` | `new HttpClient<M>(options?: HttpClientOptions<M>)`; `fetch/fetchOne/fetchById/insert/bulkInsert/update/delete/deleteAll` (`http-client/http-client.ts:37-239`) | REST client |
| client | `WorkerClient` (`@triplit/client/worker-client`) | `new WorkerClient<M>(options?, workerEndpoint?, sharedWorkerPort?)` (`worker-client.ts:62-73`) | Client in a (Shared)Worker |
| client | `SyncEngine`, `WebSocketTransport` | (`sync-engine.ts:82`, `transport/websocket-transport.ts:19`) | Internals, exported |
| db | `Schema` (`S`) | `Id, String, Number, Boolean, Date, Record, Set, Json, Optional, RelationMany, RelationOne, RelationById, Schema, Collections, Filter, Default` (`schema/builder.ts:21-192`) | Schema builder |
| db | `DB`, `createDB` | `createDB<M, E>(options: DBOptions<M, E> & { failOnBackwardsIncompatibleChange?: boolean }): Promise<{ db; event }>` (`db.ts:978`) | Embedded DB |
| db | `queryBuilder`, `or`, `and`, `exists` | (`query/query-builder.ts:29`; `filters.ts:427-470`) | Query construction |
| db | `TriplitError` + subclasses | (`errors.ts:21`) | Errors |
| db | `HybridLogicalClock`, `EntityStoreWithOutbox`, `ServerEntityStore`, IVM (`@triplit/db/ivm`), storages (`@triplit/db/storage/*`) | (`index.ts:1-24`) | Building blocks |
| react | `useQuery`, `useQueryOne`, `useEntity`, `usePaginatedQuery`, `useInfiniteQuery`, `useConnectionStatus` | `useQuery<M, Q>(client: TriplitClient<M> \| WorkerClient<M>, query: Q, options?: Partial<EnabledSubscriptionOptions>): SubscriptionSignalPayload<M, Q>` (`react/src/use-query.ts:85`) | React bindings |
| server | `createServer` | `createServer(options: ServerOptions & { useNodeInspector?: boolean }) => (port, onOpen?) => { close }` (`server/src/server.ts:39-77`) | Node server |
| server | `createTriplitHonoServer` (`@triplit/server/hono`) | `(options: ServerOptions, upgradeWebSocket: UpgradeWebSocket, captureException?, honoApp?: Hono) => Promise<Hono>` (`hono.ts:64-69`) | Embed in any Hono runtime |
| server | `createTriplitStorageProvider`, `storeKeys` | `(storage: StoreKeys) => Promise<KVStore>` (`server/src/storage.ts:65`) | Storage factory |
| server-core | `Server` | `new Server(db: DB<any>, exceptionReporter?)`; `openConnection`, `closeConnection`, `handleRequest(route, params, token)` (`triplit-server.ts:16-202`) | Tenant server |
| server-core | `SyncConnection` | `new SyncConnection(token, db, options: ConnectionOptions)`; `start`, `dispatchCommand`, `addListener` (`sync-connection.ts:58-547`) | Per-socket protocol |
| server-core | `Session` | HTTP verbs as methods (`session.ts:53-330`) | Per-request handler |
| server-core | `parseAndValidateToken` (`/token`) | `(token, triplitSecret, projectId, { payloadPath?, externalSecret? }) => Promise<ParseResult<ProjectJWT, TriplitError>>` (`token.ts:49`) | JWT verify |

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

**Steal**
- **Server-stamped arrival order** (§7, §8): the server assigns the timestamp
  (`sync-connection.ts:390`), so client clocks never decide a conflict. Fits a server authority
  that orders events it accepts.
- **Read permissions as query rewrite, write permissions as predicates on `prev`/`next` deltas
  inside the write tx** (§4). The `update`/`postUpdate` split over `$prev` is a clean shape for
  "who may change what into what".
- **Overlay reads** (§6): synced cache + pending outbox merged at read time
  (`overlay-change-buffer.ts`), so optimistic state never pollutes the confirmed store and a
  rollback is just "drop the overlay entry".
- **Checkpointed re-subscribe** (§9): client sends `{ timestamp, entityIds }`; server sends only
  changed entities plus deletes for ids that left the window. A good catch-up shape for a device
  returning from a long offline period without a server op log.
- **Per-entity success/error callbacks** (`onEntitySyncError`) (§7) as the author-facing
  rejection signal.

**Avoid**
- **Batch-level rejection with a blocking outbox** (§7): one bad change stalls every later write
  until the app calls `clearPendingChanges*` (`outbox.spec.ts:519-534`). A syncmesh rejection must
  be per event and must let the queue advance.
- **No mutation ids, no dedup** (§7): resend-after-drop re-applies with a new timestamp, and a
  retried insert is checked as an update. Every event needs a stable id the authority dedups on.
- **Errors fan out to every collection in the batch** (`sync-connection.ts:408-412`); the client
  can't tell which change failed. Reject per event with the event id.
- **Schema handshake that the shipped client disables** (§2,
  `sync-engine.ts:821-826`), and a token refresh that keeps the old claims (§3,
  `hono.ts:416-417`). Pick one evolution path and wire it end to end.
- **Unpersisted outbox ordering and HLC** (§8, §11): order of pending writes across a restart is
  not guaranteed. A device log must persist its own order.
- **Single in-memory server process holding all IVM state** (§1) — not a model for a
  multi-device mesh where peers carry each other's data.

**Open questions**
- Triplit's permissions run on the server only (§4). In syncmesh, peers relay events before the
  authority sees them: should a relaying peer evaluate read rules (like Triplit's query rewrite)
  to decide what it may carry, and write rules only at the authority?
- Triplit drops a patch to a deleted entity silently (§7, §8). Should syncmesh treat that as a
  rejection the author hears about, or as a no-op?
- The checkpoint is one client-wide timestamp (§9). With several authorities or scopes, does a
  peer need one checkpoint per scope?
