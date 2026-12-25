# Tandem — engine dossier

- **Engine:** Tandem (Tanishq Kancharla). It is a client database plus a reference server that implement Replicache's push / pull / poke / rebase loop, with a bundled `TandemServer`, SQL storage onto existing app tables, and "live" text-append pokes for streaming.
- **Repo:** https://github.com/tanishqkancharla/tandem
- **Commit:** `1ebb0b071416eb83d10c58b248f6bcc72eb78d77` (2026-11-18). Shallow clone, depth 50; `git rev-list --count HEAD` = 110. Authors in the clone: "Mochael" 60, "Muchael" 26, "Amp" (agent) 20, Tanishq Kancharla 4 (`git log --format=%an`). Stars, forks and creation date are GitHub metadata, **UNVERIFIED** from code.
- **Clone root:** `/tmp/tandem-eval-fEqm/tandem` — every `path:line` below is relative to it.
- **Main package:** `@tanishqkancharla/tandem-core` **0.3.1** (`packages/core/package.json:3`). Also `@tanishqkancharla/tandem-server` 0.3.1 (`packages/server/package.json:3`), `@tanishqkancharla/tandem-react` 0.3.1 (`packages/react/package.json:3`), `@tanishqkancharla/gatekeeper` 0.0.0 (`packages/gatekeeper/package.json:3`). MIT (`LICENSE.md:1`). ~11.7k lines of non-test source under `packages/*/src`.
- **Storage substrate:** both client and server are built on `tuple-database`, pinned to a **git fork commit**, not an npm release (`packages/core/package.json:57`, `packages/server/package.json:48`).

**How it relates to Replicache and Zero.** The protocol shape is Replicache's (see `replicache.md` §7, §9): per-client sequential mutation ids, a server `lastMutationId` written in the same transaction as the effects, pulls that return `{cookie, patch, lastMutationId}`, and a client that drops acknowledged mutations and replays the rest on top of the server snapshot. Tandem departs from both Replicache and Zero in five places that matter for §7: (1) the push **response** carries per-mutation rejections (Replicache ignores the push body, `replicache.md` §7.2 step 4; Zero delivers results as replicated rows, `zero.md` §7.4); (2) rebase replays **recorded operations**, not mutator code (Replicache and Zero re-run mutators with `reason:'rebase'`, `replicache.md` §7.5, `zero.md` §7.5); (3) there is **no automatic retry or backoff** at all (Replicache retries forever, `replicache.md` §7.6); (4) the server ships in the box and stores records in app SQL tables, but keeps cookies, views and revisions in process memory (Zero persists a CVR, `zero.md` §9); (5) the reference SQL adapters keep `lastMutationId` **in memory**, so idempotency does not survive a restart (§7.7).

---

## 1. Topology and roles

- **Client/server star.** A `TandemClient` holds a local replica and talks to anything implementing `RemoteApi` — `connect`, `push`, `pull` (`packages/core/src/sync/SyncEngine.ts:121-134`). `TandemServer` implements `RemoteApi` directly (`packages/server/src/TandemServer.ts:423-428`). The app owns the HTTP/SSE routes in between (`examples/todo/apps/server/src/app.ts:133-176`, `examples/todo/apps/web/src/TodoHttpRemote.ts:76-111`).
- **The server is authoritative.** Clients write optimistically, the server re-runs named mutations (or applies raw ops) and the pull result replaces the client's confirmed state (§7.5).
- **Processes:**
  - browser tabs. With shared storage, one tab wins a Web Lock and becomes the **leader**: it alone owns IndexedDB and the remote connection; other tabs keep an in-memory replica and forward commits over `BroadcastChannel` (`packages/core/src/TandemClient.ts:209-262`, `packages/core/src/tabs/TabSession.ts:113-125`, §11);
  - one `TandemServer` instance per storage. Pushes, pulls and server commits are serialized through an in-process promise queue (`TandemServer.ts:458-460`, `:617-628`). The SQL adapter states "The host … must serialize writers through one TandemServer" (`packages/server/src/storage/TandemServerSqlStorage.ts:97-102`). There is no multi-instance coordination (§7.9).
- **No P2P, no relay.** Revisions are per server instance (`{server: instanceId, commit}`, `TandemServer.ts:446-447`, `:991-993`), and are not comparable across instances (`SyncEngine.ts:64-72`).

## 2. Data model and schema

- **Collections of records with an `id`.** Schema is a module const built with `defineSchema({ todos: collection({ id: t.id(), text: t.string(), complete: t.boolean() }) })` (`README.md` example; `packages/core/src/schema/Schema.ts:233-238`, `:240-292`, `:294-317`). Three ways to declare a collection: a runtime shape of `t.*` fields, a codec, or `collection<Record>({ fields })` (`Schema.ts:240-268`).
- **Field types:** `t.id()`, `t.string()`, `t.number()`, `t.boolean()` only (`Schema.ts:233-238`). Anything else rides as JSON through an optional `PartialObjectCodec` (`Schema.ts:146-152`; codecs `codec, string, literal, date, partialObject, oneOf` exported from `packages/core/src/index.ts:112-119`).
- **Shapes are not validators.** The runtime `shape` is read only by the SQL table mapper (`TandemServerSqlStorage.ts:279`) and the relation checker uses `fields` (`Schema.ts:416-428`). Neither client nor server validates record values against the schema; `MutationApi.codec` checks only that the collection exists, the op type is known, and the id is a string/number tuple (`packages/core/src/transaction/Transaction.ts:173-290`).
- **IDs:** scalar `string | number` or a compound tuple (`Schema.ts:3-6`); stored as tuple keys `["record", collection, ...idParts]` (`Schema.ts:139-144`). **The app generates record ids**; there is no id helper. `clientId` is generated by `randomId()`, which is `Math.floor(Math.random() * 1e10).toString()` (`packages/core/src/utils/randomId.ts:5-11`; used at `TandemClient.ts:205-206`, with `// TODO: use a real uuid` at `:160`). Mutation ids are a per-client counter starting at 1 (`Transaction.ts:121-125`, `Database.ts:455`).
- **Relations:** `defineRelations(schema, ({one, many}) => …)` with only many-to-one (`from` field → target `id`) and one-to-many (`id` → target field) (`Schema.ts:80-117`, `:433-532`). Validated at definition time against `fields` (`Schema.ts:470-516`).
- **Schema evolution:** **none in code.** No schema version appears in any request, storage key or IndexedDB name (`grep schemaVersion` finds nothing; IndexedDB `version = 1`, store `"tupledb"`, `packages/core/src/clientStorage/TandemClientIndexedDbStorage.ts:19-21`, `:164-166`). The docs tell apps to add their own `syncVersion` query parameter and return 409 (`docs/migrations.md:9-48`) — an app convention, not engine code. A client on N+1 meeting data from N: records decode through whatever codec the client has; nothing detects the mismatch. Contrast Replicache's `schemaVersion` in the IDB name and `VersionNotSupported` (`replicache.md` §2) and Zero's hard `SchemaVersionNotSupported` (`zero.md` §17).

## 3. Identity and auth

- **Credential:** none defined by the engine. `RemoteApi` calls carry only `{clientId, …}` (`SyncEngine.ts:121-134`). The app's transport adds cookies or headers.
- **Who verifies:** the app's endpoint. `TandemServer.push/pull/connect` trust the `clientId` they are given (`TandemServer.ts:581-615`). The documented pattern authenticates the session, checks membership and "verif[ies] your server-held binding between the client ID, user, and workspace" before calling `server.push(input.args, { context: session, allowOps: false })` (`docs/permissions.md:9-48`, **docs only**). The shipped example does **none** of this: `/api/tandem/events?clientId=` and `POST /api/tandem` have no auth (`examples/todo/apps/server/src/app.ts:133-176`).
- **Request context into mutators:** `push(args, { context })` passes `context` to the `hooks(request)` factory, whose `authorize`/`afterCommit` close over it (`TandemServer.ts:83-85`, `:205-209`, `:523-538`).
- **Token refresh:** n/a — no token concept. Better Auth / Clerk: n/a — nothing in the repo.
- **Device identity and keys:** a random `clientId` persisted in the replica tuple `["replica"]` (`Database.ts:268-284`; `packages/core/src/clientStorage/TandemClientStorage.ts:33-39`). No keys, no signatures. `clear()` rotates the clientId (`SyncEngine.ts:654-666`).

## 4. Permissions

- **No permission system.** "Tandem has no built-in users, roles, or read permission rules" (`docs/permissions.md:3`) — confirmed: no rule language, no read filter anywhere in `packages/server/src`.
- **Writes:** the only hook is a named mutator's server-side `authorize(tx, args, ctx)`, run in the same transaction before `run` (`TandemServer.ts:170-174`, `:823-833`). It refuses **only** by returning an `Error` or throwing; `return false` allows the write (`TandemServer.ts:831`: `if (authorized instanceof Error) return authorized`).
- **Raw-op writes bypass all hooks.** `allowOps` defaults to `true` when no mutators are registered (`TandemServer.ts:722`), so a server without mutators is **default-allow** for any set/update/remove on any collection from any caller. With mutators registered the default flips to refuse raw ops (`:758-767`).
- **Reads:** the client sends its `scanWindow` (the list of subscribed queries) and the server executes it as-is (`TandemServer.ts:925-951`). Default-allow. Row-level filtering is the app's job "on the server before calling `pull`", and filtering the returned patch is "too late because later live payloads use the view Tandem recorded during the pull" (`docs/permissions.md:52`).
- **Asymmetry:** write auth can be expressed per named mutation; read auth cannot be expressed in Tandem at all. Contrast Zero's server-side query transform (`zero.md` §4).

## 5. Reads and lookups

- **API:** `client.query({ collection, select, where, orderBy, limit, offset, with })` (sync, local) and `client.subscribe(query, cb) → { result, destroy }` (`TandemClient.ts:367-399`; query types `packages/core/src/query/Query.ts:7-105`). `where` supports equality and `eq/gt/lt/gte/lte` (`Query.ts:7-13`); comparisons only between two numbers or two strings, else equal (`packages/core/src/query/executeQuery.ts:369-381`).
- **Lookup by id:** inside a transaction `tx.get(collection, id)` (`Transaction.ts:412-424`); React `useEntity(collection, id)` (`packages/react/src/TandemClientProvider.tsx:175-180`). Typed prefix scans over compound ids: `tx.scan(collection, { prefix, limit, reverse })` (`Schema.ts:26-30`, `Transaction.ts:399-410`).
- **Relations / joins:** `with: { relationName: true | subquery }` (`Query.ts:50-67`).
- **Execution is a full collection scan, always.** Every `scan` step reads `["record", collection]` whole, then filters, sorts and paginates in memory (`executeQuery.ts:296-328` client, `:330-367` server, `:420-443`). There are no indexes. On the server this means every pull runs `select * from <table>` for each collection in the window (§10).
- **Live queries:** `tuple-database`'s `subscribeQuery` re-runs the query when any tuple it read changes (`Database.ts:784-796`). Because the read set is the whole collection, any write to the collection re-runs every query on it. Identity preservation / structural sharing: **UNVERIFIED** (none seen in `Database.ts` or the React hook).
- **First delivery:** `subscribe` returns the current local `result` synchronously (`TandemClient.ts:373-399`), and also adds the query to the scan window, which queues a pull (`SyncEngine.ts:469-481`). There is no "not yet synced" flag on the result.
- **Partial replication = the union of active subscriptions.** The scan window is the de-duplicated list of subscribed queries (`SyncEngine.ts:484-489`), sent on every pull. The server records a per-client view of record keys plus SHA-256 fingerprints and diffs against it (`TandemServer.ts:120-150`, `:941-981`; fingerprint `packages/server/src/recordFingerprint.ts:19-28`). Removing a subscription queues a pull that removes records no query still covers (`SyncEngine.ts:475-480`, `TandemServer.ts:970-972`).
- **Pending writes outside every subscription.** They stay visible while pending, then **vanish locally once acknowledged** because no query covers them. The test states it: "Once the server acknowledges it, the write leaves too: no query covers it" (`packages/core/test/sync/subscriptions.spec.ts:224-256`; mechanism `Database.ts:608-625`, base restored then dropped). The same applies after restart (`packages/core/test/persistence.spec.ts:278-283`). An app that writes into a collection it is not subscribed to sees its own write disappear.

## 6. Writes

- **Raw transaction:**
  ```ts
  const tx = client.transact()
  tx.set("todos", { id: "1", text: "Try Tandem", complete: false })
  await client.commit(tx)
  ```
  (`README.md` example; `TandemClient.ts:401-433`). Ops: `set` (whole record), `update` (top-level field merge), `remove` (`Transaction.ts:426-489`).
  - `update` on a record the client does not have locally is a **silent no-op and records no op** (`Transaction.ts:463-464`), so it is never pushed.
  - `remove` is recorded even when the record is absent (`Transaction.ts:485-486`).
- **Named mutators (shared client/server):**
  ```ts
  const mutators = defineMutators(schema, {
    send: { args: sendArgs, async run(tx, args) { tx.set("messages", args) } },
  })
  await client.mutate.send({ id: "1", threadId: "t", text: "hi" })
  ```
  (`packages/core/src/mutator/Mutator.types.ts:23-43`; `Mutator.ts:72-128`). `args` is a Standard Schema validator or a parse function, checked on the client and again on the server (`Mutator.ts:33-36`, `:143-167`). The client deep-copies args through `JSON.parse(JSON.stringify(...))` at call time (`TandemClient.ts:300`).
- **Optimistic application:** `Database.commitMutation` commits the transaction to the in-memory replica, captures a per-record **base** (the confirmed server value under the edit), appends the ops to `["outbox", id]`, stores the mutator call under `["mutator", id]`, and bumps `lastIssuedMutationId` — atomically in one tuple transaction (`Database.ts:448-484`).
- **Conflict retry on the client:** a named mutator whose read set was overwritten while it awaited (`ReadWriteConflictError`) is re-run up to 3 times (`TandemClient.ts:35-36`, `:346-353`).
- **Batching:** pushes send the **whole outbox** in id order (`SyncEngine.ts:620-643`); the task queue coalesces requests within `syncInterval` (default 150 ms, `TandemClient.ts:193`; `packages/core/src/utils/TaskQueue.ts:22-51`).
- **Return value:** `Promise<void>` that resolves "after the push that carries the mutation; rejects on refusal" (`SyncEngine.ts:579-613`). See §7.4 for when that is not true.
- **Server-side writes:** `server.transact()` / `server.commit(tx)` (`TandemServer.ts:508-521`) and `server.mutate.name(args)`, which runs the registered mutator with `ctx.source = "server"` and `clientId = instanceId` (`TandemServer.ts:540-579`).

## 7. Backend ingest, rejection and rollback

### 7.1 How the server receives a write

- **Transport:** whatever the app wires. The example uses `POST /api/tandem` with `{action:"push", args:{clientId, mutations}}`, decoded with `MutationApi.codec(schema)` (`examples/todo/apps/server/src/app.ts:39-55`, `:148-176`).
- **Frame** (`SyncEngine.ts:121-134`, `Transaction.ts:126-134`):
  ```ts
  push(args: { mutations: Mutation<Schema>[]; clientId: ClientId }): Promise<PushResponse>
  type Mutation = { id: MutationId; ops: MutationOp[]; mutator?: { name: string; args: Json } }
  type PushResponse = { ok: true; rejected?: { id: MutationId; message: string }[] }
                    | { error: "unavailable" | "invalid-request"; message: string }
                    | { error: "mutation-gap"; expectedMutationId: number; receivedMutationId: number }
  ```
- A named mutation is sent with `ops: []`; the server computes its writes (`SyncEngine.ts:622-628`).
- Like Replicache, the client pushes **every pending mutation** each time (`replicache.md` §7.1). Unlike Zero, it does not track `lastMutationIDsSent` (`zero.md` §7.1).
- Entry: `TandemServer.push(args, options)` → `run()` queue → `applyPush` (`TandemServer.ts:596-606`, `:717-790`).

### 7.2 The exact validation order

All of this runs inside the instance's serial queue (`TandemServer.ts:617-628`). For **each** mutation in request order (`TandemServer.ts:736-788`):

1. **Read the acknowledgement** `["client", clientId].lastMutationId ?? 0` from storage, **outside** the mutation's transaction (`:737-738`, `:911-923`). A storage error ends the whole push as `unavailable` (`:602-604`).
2. **Duplicate:** `mutation.id <= lastMutationId` → `continue`. No effect, no poke, no rejection reported (`:739`).
3. **Gap:** `mutation.id !== lastMutationId + 1` → return `{error:"mutation-gap", expectedMutationId, receivedMutationId}`. Processing stops; earlier mutations in this batch stay committed (`:740-746`).
4. **Named mutation** (`mutation.mutator` set) → `applyMutator` (`:747-757`, `:797-860`):
   - a. `registered(name, context)`: runs the app's `hooks(request)` factory. If it throws → **reject** with that message (`:523-538`, `:803-805`).
   - b. Unknown name → **reject** `Unknown mutator <name>` (`:806-807`).
   - c. `validateMutatorArgs` → failure → **reject** with the validator's message (`:808-814`).
   - d. Open a push transaction that will carry both the effects and the acknowledgement (`:816`, `:883-900`).
   - e. `authorize(tx, args, ctx)`; a returned `Error` or a throw → step g (`:824-833`).
   - f. `run(tx, args, ctx)` with `ctx = {location:"server", source:"client", clientId, mutationId}`; a throw → step g (`:817-822`, `:832`).
   - g. On e/f failure: cancel the transaction. If the cause chain contains a **storage adapter error** (marked in a `WeakSet` when storage `scan`/`commit` throws, `:391-421`), return `unavailable` and leave the mutation pending. Otherwise **reject** (`:837-847`).
   - h. Stage `["client", clientId] = {lastMutationId: id}` in the same transaction (`:848-852`).
   - i. `commitTransaction` → storage commit. **A failure here returns `unavailable`, not a rejection** (`:853-857`, `:995-1018`).
   - j. Fire-and-forget `afterCommit(args, ctx)`; its errors are only logged (`:858-859`, `:902-909`).
5. **Raw ops, `allowOps` false** → **reject** "This server accepts only named mutations" (`:758-767`).
6. **Raw ops, allowed:** stage each op on a push transaction (`:769-776`, `applyMutationOperation` `:345-389`).
   - An `update` whose payload fails `validateUpdatePayload` (non-object, or contains `id`) ends the **whole push** as `{error:"invalid-request"}`, without acknowledging (`:369-382`, `:772-775`).
   - A server `update` of a missing record is a silent no-op (`packages/server/src/TandemServerTransaction.ts:175-179`).
   - No value is validated against the schema (§2).
   - Then stage the acknowledgement and commit (`:777-787`).
7. Return `{ok:true, rejected?}` (`:730-735`, `:789`).

**"Rejecting" = acknowledging with no effect.** `reject()` commits a transaction that writes only the acknowledgement, which also pokes the pusher so it pulls the rollback (`TandemServer.ts:862-881`). This is Replicache's / Zero's "error mode" (`replicache.md` §7.3, `zero.md` §7.3), done up front instead of as a retry after a failed transaction.

### 7.3 Can it reject? What triggers it?

| Trigger | Server outcome | Response | Queue |
|---|---|---|---|
| Unknown mutator, bad args, hooks factory throws, `authorize` returns/throws an Error, `run` throws (non-storage cause) | ack only, no effects (`TandemServer.ts:803-847`, `:862-881`) | `{ok:true, rejected:[{id, message}]}` | advances |
| Raw ops while `allowOps` is false | ack only (`:758-767`) | `rejected` | advances |
| `id <= lastMutationId` | skipped (`:739`) | `ok`, nothing reported | advances |
| `id > lastMutationId + 1` | stop (`:740-746`) | `mutation-gap` | **blocks** (§7.6) |
| Storage error during read, `authorize`/`run`, or commit (incl. constraint violations from the app's SQL tables) | tx cancelled, no ack (`:844-846`, `:853-857`) | `unavailable` | **blocks** |
| Raw `update` with an invalid payload | no ack (`:369-382`, `:772-775`) | `invalid-request` | **blocks** |

Your code chooses the message by throwing or returning an `Error` from `authorize` or `run`; `rejectionMessage` uses `error.message` (`TandemServer.ts:216-218`).

### 7.4 What the author sees

- **`client.commit(tx)` / `client.mutate.x(args)`** resolve after the push that carried the mutation (`SyncEngine.ts:580-613`):
  - if that push's `rejected` list names the mutation → the promise **rejects with `MutationRejectedError`** `{mutationId, reason}` ("Mutation $mutationId was rejected: $reason", `packages/core/src/mutator/Mutator.ts:130-134`; matching at `SyncEngine.ts:647-651`, `:599-607`). This is per-mutation reporting in the push response, which Replicache lacks (`replicache.md` §7.4).
  - if the push fails (`unavailable`, `invalid-request`, `mutation-gap`) → the promise rejects with a `RemoteResponseError` whose `cause` is the protocol object (`SyncEngine.ts:644-646`, `:106-109`). The mutation stays pending.
  - if a named mutator throws **locally**, nothing is committed and the promise rejects with the mutator's own error (`TandemClient.ts:316-319`).
- **The promise resolves when no push happened.** `push()` returns early, successfully, when disconnected — "skipping push while disconnected" (`SyncEngine.ts:635-638`) — so the commit promise resolves as if delivered. Its `rejections` entry is deleted on settlement (`:600-601`), so a later push that rejects the mutation is only logged as `"server rejected mutation"` (`:647-651`) and the author gets no error.
- **Rejections are lost when the push fails partway.** `applyPush` collects `rejected` in a local array but returns early on any error (`TandemServer.ts:730-735`, `:754`, `:764`, `:787`). If mutation 3 is rejected and mutation 4 hits a storage error, the response is `unavailable` and the rejection of 3 is never sent. On the next push, 3 is a duplicate (`:739`) and is skipped silently. The reason is gone, and the rollback happens silently on the next pull.
- **Rejection reasons are not persisted** anywhere on the server, unlike Zero's `mutations` table (`zero.md` §7.4). A lost push response loses the reason.
- **Tabs:** a follower tab gets `{error:"rejected", mutationId, message}` relayed by the leader (`packages/core/src/tabs/TabProtocol.ts:34-37`; `TabHub.ts:443-467`).

### 7.5 How the client rolls back or rebases

`Database.reconcile`, run on every pull (`Database.ts:558-560`, `:574-631`), in one tuple transaction:

1. If `patch.reset`: remove every record, and mark every tracked base as `remove` (`:585-590`).
2. Apply `patch.set` / `patch.remove`; each updates the record **and**, if the record has a base, the base's server value (`:591-594`, `:758-782`).
3. Drop outbox and mutator entries with `id <= lastMutationId` (`:595-598`).
4. Keep only live poke records newer than the pull's revision (`:602-607`).
5. **Rebuild:** for every tracked base, write its server value; overlay remaining live records; then **replay every remaining outbox op in order** (`:608-616`). Ops are replayed with plain `set`/`update`/`remove` semantics (`applyOp`, `:83-105`). **Mutator code is not re-run** — the recorded ops from the optimistic run are reused. This departs from Replicache (`replicache.md` §7.5 step 3) and Zero (`zero.md` §7.5 step 2).
6. Drop bases whose `lastWrittenBy <= lastMutationId` and that no live record needs (`:619-625`).
7. Save the cookie (`:626`).

Effect: a rejected mutation's id is now `<= lastMutationId`, so its ops are not replayed and its records revert to the base (the server value). An accepted mutation reverts too, but the patch has already put the server's result into the base.

**Missing invariant checks.** `reconcile` does not check that `lastMutationId` moves forward or that the cookie is newer. The cookie is a random UUID with no order (`TandemServer.ts:973`). Replicache rejects both cases (`replicache.md` §9). A pull that reports `lastMutationId: 0` after a restart is accepted silently (§7.7).

### 7.6 The client's queue after a rejection

- **Rejected:** the server has acknowledged it; the next pull removes it from the outbox; the queue advances.
- **`unavailable` / `invalid-request` / `mutation-gap`:**
  - the mutation and everything after it stay in the outbox (`SyncEngine.ts:644-646`);
  - **there is no automatic retry, backoff or timer.** `TaskQueue` runs each task once and has no retry (`packages/core/src/utils/TaskQueue.ts:22-51`). The spec says the retry experiment "has been removed: delivery waits for another commit or reconnect" (`specs/retry-unacknowledged-pushes.md:3`). The outbox is resent by the next `commit`, by `connect()` (`SyncEngine.ts:389-397`), or by `TabHub`'s `queuePush` (`SyncEngine.ts:616-618`; `TabHub.ts:489-517`).
  - **Poison mutations block the client forever.** A mutation whose commit fails deterministically blocks every later mutation from that client on every attempt, because the server stops at it (`TandemServer.ts:740-746`, `:853-857`) and the client always resends from the oldest pending id. Examples: a unique-constraint or NOT NULL violation in the app's SQL table, or an invalid raw `update` payload. Replicache documents the same deadlock for "temporary" errors (`replicache.md` §7.6); Tandem makes every storage-level failure temporary on purpose (`TandemServer.ts:391-396`, `:842-846`) and has no "consume with error" fallback for commit failures. Zero's retry-without-mutator covers only mutator throws (`zero.md` §7.3).
  - **`mutation-gap` has no recovery path.** Nothing in `packages/core/src` branches on `"mutation-gap"`; it is only a type (`SyncEngine.ts:38-42`). The spec says a gap naming an id absent locally should "report missing client history instead of retrying forever" (`specs/retry-unacknowledged-pushes.md:63`). That is not implemented. The only escape is `client.clear()`, which discards pending writes and rotates identity (`TandemClient.ts:474-490`).
- **Local throw during rebase:** n/a. Rebase replays recorded ops, which cannot throw application errors (§7.5).

### 7.7 Idempotency and dedup

- **Mechanism:** per-`clientId` `lastMutationId` stored as the tuple `["client", clientId]` beside the records (`packages/server/src/storage/TandemServerStorage.ts:9-16`), staged in the **same tuple transaction** as the mutation's effects (`TandemServer.ts:883-900`). Duplicates (`id <= lmid`) are skipped (`:739`). Concurrent pushes of the same client are serialized by the instance queue, not by a DB lock (`:458-460`). The spec explains why: tuple-database does not snapshot reads across async storage commits (`specs/retry-unacknowledged-pushes.md:183-187`).
- **Durability depends on the adapter:**
  - **JSON file:** `lastMutationId` is written in the same whole-file atomic rename as the records (`packages/server/src/storage/TandemServerJsonFileStorage.ts:70-78`, `:131-174`). It survives a restart.
  - **SQL (Postgres, MySQL, D1, generic):** application rows go to SQL, but `["client", …]` tuples go to an `InMemoryTupleStorage` that is updated only after the SQL commit succeeds. "Client acknowledgements are instance-local: this adapter does not yet support restart-safe retries" (`TandemServerSqlStorage.ts:97-106`, `:186-190`; also `docs/sql.md:35`).
- **What a SQL server restart does** (traced through `TandemServer.ts:736-746`, `Database.ts:595-598`, `SyncEngine.ts:620-652`):
  1. Every client's `lastMutationId` reads back as `0` (`TandemServer.ts:922`).
  2. A client whose **first-ever** mutation (id 1) was applied but not yet acknowledged by a pull pushes it again. The server sees `1 == 0+1` and **applies it twice**: a non-idempotent named mutator runs twice, and a raw `set` re-overwrites newer edits by other clients.
  3. Every other client with persisted state (`lastIssuedMutationId` ≥ 1 survives in IndexedDB, `Database.ts:377-392`) pushes id k+1 ≥ 2 → `mutation-gap` (expected 1) **on every push, forever**. Its pull still succeeds and reports `lastMutationId: 0`, which `reconcile` accepts (§7.5). **The client can read but can never write again** until `clear()`, which drops its pending writes.
  4. Cookies, views and revisions also reset (`TandemServer.ts:440`, `:446-447`), so the next pull is a full `reset` snapshot (`:941-942`, `:984`). Pending writes survive that reset (`Database.ts:585-616`), which is better than Zero dropping the local DB (`zero.md` §7.7).

  This sequence is not exercised by tests: DST crashes and restarts **clients only** (`dst/DstSimulation.ts:44-45`, `:176-188`; `dst/DstWorld.ts:607`, `:974-981`), and the SQL DST test never restarts the server (`dst/sql.spec.ts:47-95`). The steps above are traced from code and **not run**.
- **Multi-instance:** two `TandemServer`s on one SQL database each keep their own acknowledgement map and their own queue. A client whose requests alternate between instances gets gaps (or double-application) as above, and read-then-write of the acknowledgement is not transactional against the other instance (`TandemServer.ts:737`, `:911-923`). Not supported by design (`TandemServerSqlStorage.ts:100-101`).
- **clientId collisions:** `randomId()` draws from 10¹⁰ values with `Math.random()` (`randomId.ts:5-11`). Two clients with the same id share one `lastMutationId`. Each will see the other's ids as duplicates (silently skipped, then rolled back) or as gaps. By the birthday bound, collisions become likely around 10⁵ clients over the server's lifetime (~39% at 100k). Only a host-provided `rng` avoids this.
- **Spoofed clientId:** if the app does not bind `clientId` to a session (the example does not, `examples/todo/apps/server/src/app.ts:133-176`), anyone who learns a victim's clientId (it is in the SSE URL query string, `TodoHttpRemote.ts:82`) can push ids ahead of the victim. The victim's own pending mutations then fall under `id <= lmid` and are **silently skipped** (`TandemServer.ts:739`) and rolled back on its next pull.
- **No GC.** `["client", clientId]` rows are never removed (no delete of a `client` key anywhere in `packages/server/src`). Every `clear()` or new install adds one.

### 7.8 Writes made directly to the backend database

- **Allowed and visible on the next pull.** The SQL adapter reads current rows on every scan (`TandemServerSqlStorage.ts:136-174`), and the server re-fingerprints every record in the window on every pull (`TandemServer.ts:959-969`), so direct changes are picked up and diffed.
- **No push notification.** Pokes come only from this instance's commits or from an optional `storage.subscribe(onChange)` (`TandemServerStorage.ts:23-29`; handler `TandemServer.ts:492-497`, `:1237-1244`). None of the shipped adapters implements `subscribe` (`TandemServerSqlStorage.ts:103-265`, `TandemServerJsonFileStorage.ts:52-175`). Clients learn of direct writes only through the event-source fallback pull, default every 60 s (`packages/core/src/sync/TandemEventSource.ts:28`, `:88`, `:132-133`).
- **A bad row fails every reader.** With schema-derived mappings, `decode` throws when a column's runtime type is not the declared one (for example a SQL `NULL` in a `t.string()` column), and the whole `scan` throws (`TandemServerSqlStorage.ts:158-168`, `:309-325`). Every pull whose window includes that table then returns `unavailable` for every client, until the row is fixed.
- **App-owned columns.** Upserts are written as `UPDATE … WHERE pk` followed by `INSERT … SELECT … WHERE NOT EXISTS`, so existing rows keep columns Tandem doesn't map. A new row in a table with a required unmapped column fails the INSERT (comment at `TandemServerSqlStorage.ts:234-235`, code `:242-252`). That failure is a storage error, so it becomes a poison mutation (§7.6).

### 7.9 Further correctness risks found in code

| # | Finding | Evidence | Impact |
|---|---|---|---|
| T1 | SQL acknowledgements live in memory | `TandemServerSqlStorage.ts:97-106`, `:186-190` | After a restart: double-apply of a retried first mutation, then a permanent `mutation-gap` for every persisted client (§7.7) |
| T2 | No client handling of `mutation-gap`; no lmid-monotonic check on pull | `SyncEngine.ts:644-646`; `Database.ts:574-631` | Bricked writers with no surfaced cause other than a rejected promise |
| T3 | Storage-level failures never consume the mutation | `TandemServer.ts:842-846`, `:853-857`, `:772-775` | One constraint violation blocks a client's queue forever |
| T4 | No automatic retry; commit resolves while offline | `TaskQueue.ts:22-51`; `SyncEngine.ts:635-638` | Writes sit until the next user action; `await commit()` is not a delivery receipt |
| T5 | Rejections dropped on partial-batch failure and after offline commits | `TandemServer.ts:730-754`; `SyncEngine.ts:598-607`, `:647-651` | Silent rollback with no reason |
| T6 | Weak, guessable `clientId` | `randomId.ts:5-11`, `TandemClient.ts:160`, `:205-206` | Collisions and spoofing corrupt dedup (§7.7) |
| T7 | Raw ops default-allowed without mutators; no schema validation of values | `TandemServer.ts:722`; `Transaction.ts:173-290` | Any caller can write any shape to any collection |
| T8 | Server view state in memory per clientId; freed only when the last connection closes | `TandemServer.ts:120-150`, `:581-594`, `:702-715`; `docs/server.md:55` | One key plus a 64-char fingerprint per record per client; a client that pulls without connecting holds it until restart |
| T9 | Full-table scans per pull and per query | `executeQuery.ts:330-367`; `TandemServerSqlStorage.ts:150-153` | Pull cost is O(all rows of every subscribed collection) × clients, plus a SHA-256 per row (`recordFingerprint.ts:19-28`) |
| T10 | JSON adapter reads and rewrites the whole file per scan and commit | `TandemServerJsonFileStorage.ts:59-78` | Dev-only scale |
| T11 | Client loads the entire IndexedDB into memory at startup | `Database.ts:373-392` ("What if storage too big to load all at once?") | Startup and memory scale with the replica |
| T12 | `authorize` returning `false` allows the write | `TandemServer.ts:831` | Easy auth bypass by convention error |
| T13 | `afterCommit` is fire-and-forget, in memory | `TandemServer.ts:902-909` | Lost on crash after commit; no outbox for side effects |
| T14 | Known unresolved DST ghost: a removed record stays visible on one client after crashes | `dst/known-failures/README.md` "Historical, unresolved" | Root cause not isolated |

## 8. Conflict resolution and merge

- **Server order wins.** Pushes are applied in the order the instance's queue receives them (`TandemServer.ts:617-628`).
  - Named mutators re-run against current server state, so their logic decides (`TandemServer.ts:832`).
  - Raw `set` replaces the whole record: per-record last-writer-wins.
  - Raw `update` merges top-level fields into the stored record: per-field last-writer-wins. Server: `{...existing, ...assignments}` (`TandemServerTransaction.ts:181-182`). Client: the same in `applyOp` (`Database.ts:95-100`).
  - An update to a record deleted on the server is dropped silently (`TandemServerTransaction.ts:179`).
- **Client side:** replays recorded ops over the server value (§7.5). So a client's prediction for a named mutator is "the ops it produced the first time", not a re-computation against the new base. Example: an optimistic `increment` replays as `set count=6` even if the server base moved to 10, until the server's result arrives.
- **No CRDTs.** No counters, lists or text types. **Text append is special-cased for delivery, not for merge.** The server diffs before/after values and, if a commit only appended to string fields, sends `{field, offset, text, after}` instead of the record (`TandemServer.ts:299-330`, `:1045-1103`). The client applies it only if the field's length equals `offset` and the revision covers `after`; otherwise it waits for the pull (`Database.ts:143-158`, `:677-691`). Concurrent appends by two writers are just two sequential server commits.

## 9. Sync protocol

- **Wire format:** app-defined JSON. Engine-level shapes:
  - push / pull / response types (`SyncEngine.ts:33-62`, `:121-134`);
  - patches `{reset?, set?: {collection, value}[], remove?: {collection, id}[]}` (`SyncEngine.ts:136-155`);
  - codecs `MutationApi.codec`, `PokeApi.codec` (`Transaction.ts:171-290`, `SyncEngine.ts:185-306`).
- **Pull:** `pull({clientId, cookie?, scanWindow})` → `{cookie, patch, lastMutationId, revision?}` (`SyncEngine.ts:55-62`, `:129-133`). Server algorithm (`TandemServer.ts:925-989`):
  1. Read `lastMutationId`.
  2. If `cookie === client.cookie`, diff against the remembered view. Otherwise send a full `reset`.
  3. Execute the scan window against storage.
  4. Fingerprint every record. Send the new or changed ones, plus `remove` for keys that left the view.
  5. Record the new view, dependencies and cookie (a fresh random UUID). Clear the live buffer.
  6. Return `revision = {server: instanceId, commit: commitCount}`.
- **Cookies:** opaque random strings, **in server memory**, one per client (`TandemServer.ts:123`, `:973-976`). Any mismatch, including after a lost pull response, gives a full reset (`docs/server.md:55`; test list in `specs/query-subscription-efficiency.md:143`). The client also **drops its saved cookie on hydration**, so every client restart starts with a full snapshot (`Database.ts:385-391`).
- **Poke:** `ClientApi.poke(payload?)` (`SyncEngine.ts:111-119`).
  - **Bare poke:** sent when a commit touches a collection in the client's last scan window, or to the pusher. The server runs no query to decide (`TandemServer.ts:1135-1170`).
  - **Live payload:** `{revision, set?, remove?, append?}` (`SyncEngine.ts:74-104`). In practice the server builds only `append` entries, or a whole-record `set` when appends can't chain (`packages/server/src/LivePayloadBuffer.ts:13-22`, `:99-113`). It sends one only when every change the client can see is an append to a record it already holds at the exact pre-image, the field is not used for filter, order or join, and no invalidated collection can shift membership (`TandemServer.ts:1179-1202`, dependencies `executeQuery.ts:750-808`).
  - Payloads per client are merged and throttled at `livePokeInterval` (default 50 ms) (`TandemServer.ts:87-92`, `:476-485`, `:1208-1224`).
  - The client shows a payload at once, then defers its confirming pull until no payload has arrived for `livePullDelay` (200 ms) or until `livePullMaxDelay` (1 s) has passed (`SyncEngine.ts:409-431`, `:509-536`; defaults `TandemClient.ts:194-195`).
  - Live records are tagged with a revision and replaced by any pull at or after it (`Database.ts:111-131`, `:599-607`, `:637-701`).
- **Initial vs live:** the first pull, every pull after a restart, and every cookie mismatch are full `reset` snapshots. Later pulls are fingerprint diffs.
- **Gaps and resumption:** there is no change log and no server version. Resumption is "pull the whole window again and diff by fingerprint". A lost poke leaves the client stale until the next pull. "The configured sync timer debounces queued work; it is not periodic polling" (`dst/known-failures/README.md` "Ordinary recovery limitation"). The SSE client's 60 s fallback pull is the only safety net (`TandemEventSource.ts:132-133`).
- **Compaction / GC:** client outbox entries and bases are pruned on acknowledgement (`Database.ts:595-625`). The server has no log to compact. Client acknowledgement rows are never GC'd (§7.7). The server's `lastWrites` map is capped at 10,000 records (`TandemServer.ts:219-220`, `:1116-1127`).
- **Partial sync:** the scan window (§5). Replacing it is a full pull with the new window. Overlapping queries are de-duplicated by `JSON.stringify` (`SyncEngine.ts:484-489`).

## 10. Storage

- **Client:**
  - a `tuple-database` in memory, always (`Database.ts:306-308`), optionally checkpointed to IndexedDB (`TandemClientIndexedDbStorage`, one object store `"tupledb"`, `TandemClientIndexedDbStorage.ts:19-21`, `:131-166`). Writes are batched every `clientStorageWriteInterval` (default 120 ms, `TandemClient.ts:188`; `Database.ts:310-339`, `:394-428`).
  - Tuple namespaces: `record`, `base`, `replica` (clientId, `lastIssuedMutationId`, cookie), `outbox`, `mutator`, `tab-write`, `session` (`TandemClientStorage.ts:20-60`). Persisted = state plus pending ops plus bases, not a log.
  - A commit waits for the checkpoint before queueing its push (`SyncEngine.ts:589-597`; push flushes again `:632-633`), so an un-checkpointed write is never sent. A crash within the ~120 ms window loses a write the UI already showed.
- **Server:** `TandemServerStorageApi { scan; commit; subscribe?; close }` over tuples (`TandemServerStorage.ts:18-32`).
  - **JSON file:** the whole store in one file, atomic rename (`TandemServerJsonFileStorage.ts:52-175`).
  - **SQL:** maps collections onto **existing app tables**, either derived from the `t.*` shape (scalar fields only, id column `id`) or via explicit `{table, idColumns, encode, decode}` mappings, including compound keys (`TandemServerSqlStorage.ts:42-50`, `:267-329`; DST mapping example `dst/sql.spec.ts:17-45`). Scans compile to `select * from <table> [where idcol = ?…]` and re-sort in memory to tuple order (`:136-174`). Commits are a batch of `DELETE` / `UPDATE` / `INSERT … WHERE NOT EXISTS` statements run in one host transaction (`:176-191`, `:197-255`; Kysely transaction `packages/server/src/storage/kyselyToTandemSqlExecution.ts:15-22`; D1 `batch` `packages/server/src/storage/TandemServerD1Storage.ts:36-42`). Tandem never creates or migrates tables (`docs/server.md` "Tandem does not create or migrate application tables").
  - Server **state** is persisted. Server **sync metadata** (cookies, views, revisions, live buffers, and for SQL the acknowledgements) is process memory (`TandemServer.ts:120-150`, `:440-457`).

## 11. Offline and durability

- **Offline writes:** always accepted and applied locally. They queue in the outbox and the commit promise resolves (§7.4). Reads are local.
- **Restart:** hydration restores every namespace before `ready` (`Database.ts:345-354`, `:377-392`). It rebuilds records from bases plus pending ops to drop transient live values (`:726-756`) and drops the cookie. Connect pulls first, then pushes the outbox (`SyncEngine.ts:389-397`). Identity and mutation ids survive (`packages/core/src/sync/AGENTS.md:42`, matches `Database.ts:340-341`).
- **No mutation recovery** for orphaned databases or old client identities (contrast Replicache, `replicache.md` §11). `clear()` drops pending writes by design (`TandemClient.ts:474-490`).
- **Multi-tab** (`TandemClient.ts:209-262`; `packages/core/src/tabs/*`):
  - each tab holds a lifetime lock `tandem:<name>:tab:<tabId>` and competes for the leader lock `tandem:<name>` (`TabSession.ts:100-125`; `TabEnvironment.ts:25-28`);
  - the leader opens the persisted `Database` and a `TabHub` with the real `SyncEngine` (`TandemClient.ts:229-259`). Followers are in-memory `Database`s with their own session `ClientId` and counter (`TandemClient.ts:214-221`);
  - a follower's commit is forwarded as `{method:"commit", mutation}` (`TabProtocol.ts:14-32`). The leader checks the session's next id (`TabHub.ts:391-397`), re-applies the ops, and commits them as **its own** mutation, writing a `tab-write` receipt and the session's last id atomically (`TabHub.ts:398-420`; `Database.ts:472-481`). Then it replies `saved` and later `complete`, or `rejected` (`TabHub.ts:428-474`);
  - the leader broadcasts each session's **whole scan-window record set** as a `view` message on every change, grouped when identical (`TabHub.ts:565-603`, `:626-665`);
  - a follower's write is durable only once the leader has flushed it (`saved` stage, `TabHub.ts:428-436`). Before that it lives only in the follower's memory and is resent by `retryWrites()` (`TabSession.ts:127-137`);
  - on leader handover the new leader inherits sessions, scan windows and receipts from storage (`Database.ts:506-530`; `TabHub.ts:485-517`).
  - In-memory tabs for tests and non-browser hosts: `InMemoryTabs` (`TabEnvironment.ts:56-179`, exported from `internal`).
- **Server restart:** see §7.7. Live records are never saved as server state (`Database.ts:222-224`).

## 12. Transports

- **Engine-agnostic `RemoteApi`** (`SyncEngine.ts:121-134`). Shipped helpers are SSE only:
  - **Server:** `createTandemEventStreamResponse({remote, clientId, schema?, signal?, heartbeatInterval?})` returns an SSE `Response`. It sends `ready` on (re)connect, `poke` with an optional JSON payload, and a keep-alive comment every 15 s (`packages/server/src/TandemEventStream.ts:12-22`, `:50-136`). Under back-pressure it drops payloads and keeps a single pending bare poke (`:61-81`, `:87-92`).
  - **Client:** `connectTandemEventSource({url, poke, schema?, pullInterval = 60_000, reconnectDelay = 5_000, EventSource?, eventSourceInit?})` (`TandemEventSource.ts:19-40`, `:81-141`). It pulls on every `ready`, reopens a stream the browser stopped retrying after 5 s, and runs a fallback pull every 60 s.
- Push and pull go over app HTTP; the example uses `fetch` POST (`TodoHttpRemote.ts:24-74`). No WebSocket helper. No backoff anywhere on push/pull (§7.6).
- **Timers:** `VisibilityAwareTimer` falls back to `MessageChannel` ticks in hidden tabs to dodge timer throttling for the leader (`packages/core/src/utils/Timer.ts:17-66`; `TandemClient.ts:117-123`).
- **P2P:** none.

## 13. Presence, ephemeral state and blobs/files

- **Presence:** none.
- **Ephemeral state:** the closest thing is **live records**: server-only, revision-tagged text appends shown before the confirming pull and never saved as server state (`Database.ts:111-117`, `:222-224`). The docs pitch this for agent-chat streaming, with the server running `server.mutate.appendX` per chunk (`docs/agent-chat.md`; e2e `examples/agent-chat/apps/server/test/AgentChat.e2e.spec.ts`).
- **Blobs/files:** none.

## 14. Errors, observability and devtools

- **Errors** are `errore` tagged errors and JSON protocol objects:
  - client: `MutationRejectedError` (`Mutator.ts:130-134`), `MutatorArgsError` (`:136-140`), `RemoteResponseError` (`SyncEngine.ts:106-109`), `PokeCodecInputError`, `MutationCodecInputError`, `ClientStorageError`, `TandemEventSourceError`, `MissingEventSourceError`;
  - server: `TandemServerError` with `$operation` (`packages/server/src/TandemServerError.ts:3-25`), `MutatorRunError`, `TandemSqlStorageError`, `TandemServerJsonFileStorageError`;
  - protocol: `{error: "unavailable" | "invalid-request" | "mutation-gap"}` (`SyncEngine.ts:32-45`).
- **Logging:** `Logger` with pluggable sinks and scopes (`packages/core/src/utils/Logger.ts:1`, `:96`); a Node sink at `/node` (`packages/core/package.json` exports). Server effect, poke and disconnect failures go to `console.error` (`TandemServer.ts:902-909`, `:1250-1257`).
- **No status signal:** there is no `onOnlineChange`, no sync status and no pending-mutation introspection API (compare `replicache.md` §14). `PatchApi.toString` and `MutationApi.toString` exist for debugging (`SyncEngine.ts:157-170`, `Transaction.ts:307-314`).
- **Devtools:** none. `tools/dst-video` renders DST traces into videos (`tools/dst-video/src/videos.ts`).

## 15. Testing

- **Gatekeeper** (`@tanishqkancharla/gatekeeper`, `packages/gatekeeper/src/Gatekeeper.ts`) is a harness for real, stateful services wired by factories:
  ```ts
  new Gatekeeper()
    .add("store", () => new Store())
    .add("server", ({ store }) => new Server(store))
    .add("client1", ({ server }) => new Client(server))
    .build()
  ```
  (`packages/gatekeeper/test/Gatekeeper.spec.ts:85-92`).
  - Every cross-service call goes through a `Proxy`. While gates are active, each handoff (enter and exit) is held, so a test can `call.continueTo("server")`, `call.fail(new Error(...))`, `assertSentBy` / `assertWaitingFor`, list `pendingCalls()`, or `crash(name)` / `restart(name)` a service (`Gatekeeper.ts:20-57`, `:93-103`, `:259-313`, `:357-378`).
  - A crashed service's outgoing calls never settle (`:275-277`).
  - Call ancestry is tracked with Node `AsyncLocalStorage`, so it is **Node-only** (`:1`, `:173`).
  - Timers are services too, so time is a gated dependency (`Gatekeeper.spec.ts:66-103`).
- **DST** (`dst/`, private workspace package):
  - a seeded SplitMix32 PRNG (`dst/SimPrng.ts:1-40`) drives a random schedule of mutations, network drops, client crashes and restarts, subscription churn, tab toggles, server writes and appends, all over Gatekeeper (`dst/DstSimulation.ts:41-95`, `:166-300`; harness built in `dst/DstWorld.ts:1669-1700`);
  - oracle: after healthy settlement, every client's active subscriptions must equal the server's records computed by direct filtering; a "movedBackwards" check runs per step (`dst/known-failures/README.md` "What DST checks"; `specs/deterministic-simulation-testing.md:523`);
  - runs record JSONL artifacts that replay deterministically and report divergence (`dst/DstReplay.ts:54`, `:101`; CLI `pnpm dst:run --seed … --steps … --fault-rate … --crash-rate … | --replay path.jsonl | --runs N`, `dst/cli.ts:1-5`);
  - one run uses real Postgres via PGlite with mapped tables (`dst/sql.spec.ts:47-95`);
  - **gaps:** the server is never crashed (§7.7), and one historical failure is unresolved (`dst/known-failures/`).
- **Shipped test utilities:** `InMemoryTabs` / `InMemoryTab` (`internal`), injectable `rng`, `TimerApi` for every interval (`TandemClientArgs`, `TandemClient.ts:79-106`; server `livePokeInterval`, `TandemServer.ts:87-92`), and an in-memory client (no `clientStorage`). There is no packaged fake server; the real `TandemServer` with JSON or in-memory storage serves that role in tests.

## 16. Public API catalog

| package | export | signature (as declared) | purpose |
|---|---|---|---|
| `tandem-core` | `TandemClient` | `class TandemClient<Schema, Relations = AnyRelations<Schema>, Mutators = {}> { constructor(args: TandemClientArgs<Schema, Relations, Mutators>) }` (`TandemClient.ts:140-197`) | client |
| | `TandemClient#mutate` | `readonly mutate: MutateApi<Mutators>` → `(args) => Promise<void>` (`TandemClient.ts:152`, `Mutator.ts:99-103`) | named mutations |
| | `#ready` | `readonly ready: Promise<void>` (`:158`) | hydration |
| | `#clientId` | `get clientId(): ClientId` (`:163-168`) | identity |
| | `#transact` / `#commit` | `transact(): Transaction<Schema>`; `commit(transaction: Transaction<Schema>): Promise<void>` (`:401-433`) | raw writes |
| | `#query` / `#subscribe` | `query<Query>(query): RelationalQueryResult<…>`; `subscribe<Query>(query, callback?): { result; destroy }` (`:367-399`) | reads |
| | `#pullFromRemote`, `#connect`, `#disconnect`, `#flushClientStorage`, `#clear`, `#close` | `pullFromRemote(): Promise<void>`; `connect(): Promise<AsyncUnsubscribe>`; `disconnect()`; `flushClientStorage(): Promise<void>`; `clear()`; `close()` (`:356-502`) | lifecycle |
| | `TandemClientArgs` | `{ schema?; relations?; mutators?; clientStorage?; clientStorageWriteInterval?; remote?; logger?; rng?; syncInterval?; livePullDelay?; livePullMaxDelay?; autoConnect?; tabs?: TandemTabsOptions \| false }` (`:64-115`) | options |
| | `TandemTabsOptions` | `{ name?: string; environment?: TabEnvironmentApi }` (`:51-62`) | tabs |
| | `SyncEngine` | `class SyncEngine<Schema> { constructor(args: SyncEngineArgs<Schema>) }` (`SyncEngine.ts:330-387`) | sync loop (exported) |
| | protocol types | `ClientApi`, `ClientId`, `Cookie`, `MutationRejection`, `Patch`, `PatchSetOp`, `PatchRemoveOp`, `RemoteApi`, `RemoteUnavailableError`, `RemoteInvalidRequestError`, `RemoteMutationGapError`, `RemoteRequestError`, `PokeAppendOp`, `PokePayload`, `PushResponse`, `PullResponse`, `Revision`, `SyncEngineArgs` (`index.ts:4-23`) | wire contract |
| | `PatchApi`, `PokeApi` | namespaces: `PatchApi.toString(patch)`; `PokeApi.codec(schema): Codec<PokePayload<Schema>, unknown>` (`SyncEngine.ts:157-306`) | debug / transport codec |
| | `connectTandemEventSource` | `<Schema, Init>(args: TandemEventSourceArgs<Schema, Init>): AsyncUnsubscribe` (`TandemEventSource.ts:81-94`) | SSE poke client |
| | `Transaction` | `class Transaction<Schema> { list; scan; get; set; update; remove; cancel }` (`Transaction.ts:341-494`) | write tx |
| | `MutationApi` | `codec(schema): Codec<Mutation<Schema>, unknown>`; `toString`; `intersectsQuery`; `intersectsScanWindow` (`Transaction.ts:171-339`) | transport codec |
| | mutation types | `AppendableField`, `Mutation`, `MutationId`, `MutationOp`, `SetMutationOp`, `UpdateMutationOp`, `RemoveMutationOp` (`index.ts:32-40`) | |
| | `defineMutators`, `defineMutator` | `defineMutators<Schema, Args>(_schema, mutators: { [N in keyof Args]: MutatorDefinition<Schema, Args[N]> })`; `defineMutator<Schema, Args>(_schema, definition): MutatorDefinition<Schema, Args>` (`Mutator.ts:112-128`) | shared mutators |
| | `MutationRejectedError` | tagged error `{mutationId, reason}` (`Mutator.ts:130-134`) | refusal |
| | mutator types | `AnyMutators`, `MutateApi`, `MutatorArgs`, `MutatorArgsOf`, `MutatorCall`, `MutatorContext`, `MutatorDefinition`, `MutatorTransaction`, `StandardSchemaV1` (`index.ts:47-57`) | |
| | `TandemClientStorage`, `WriteOpsApi` | storage wrapper class; write-op helpers (`TandemClientStorage.ts`) | client storage |
| | `TandemClientStorageApi` | `{ name?; codecs?; scan(args?); commit(writes); close(); clear() }` (`TandemClientStorage.ts:62-75`) | adapter contract |
| | `collection`, `defineSchema`, `defineRelations`, `t` | overloads at `Schema.ts:240-292`; `defineSchema(collections)` `:294-317`; `defineRelations(schema, define)` `:433-532`; `t = {id, string, number, boolean}` `:233-238` | schema |
| | schema / query types | `AnySchema`, `CollectionName`, `RuntimeSchemaDefinition`, …; `RelationalQuery`, `RelationalQueryResult`, `EncodedQuery`, `ScanWindow`, … (`index.ts:71-111`) | |
| | codecs | `codec`, `string`, `literal`, `date`, `partialObject`, `oneOf` (`index.ts:112-119`) | value codecs |
| | utils | `Logger`, `ConsoleLoggerSink`, `Stream`, `tag`, `untag`, `match`, `matchBy`, `unreachable`, `joinDestructors`, `Spans`, type helpers (`index.ts:127-168`) | |
| `tandem-core/indexeddb` | `TandemClientIndexedDbStorage` | `class … implements TandemClientStorageApi<Schema> { constructor({ dbName, schema?, codecs? }) }` (`TandemClientIndexedDbStorage.ts:34-42`, `:131-160`) | IndexedDB |
| `tandem-core/internal` | `executeQueryAsync`, `executeQuerySync`, `executeScanWindowAsync`, `InvalidScanWindowError`, `scanWindowDependencies`, `collectionIdToTuple`, `collectionIdsEqual`, `validateUpdatePayload`, `UpdatePayloadError`, `validateMutatorArgs`, `MutatorArgsError`, `InMemoryTab`, `InMemoryTabs`, tab types (`internal.ts:1-24`) | | server and test internals |
| `tandem-server` | `TandemServer` | `class TandemServer<Schema, Relations, Mutators = {}, RequestContext = unknown> implements RemoteApi<Schema> { constructor(args: TandemServerArgs<…>) }` (`TandemServer.ts:423-498`) | server |
| | `#push` | `push(args, options?: TandemServerPushOptions<RequestContext>): Promise<PushResponse>` (`:596-606`) | ingest |
| | `#pull` / `#connect` | `pull: RemoteApi<Schema>["pull"]`; `connect({clientId, poke}): Promise<AsyncUnsubscribe>` (`:581-615`) | sync |
| | `#mutate` | `readonly mutate: MutateApi<Mutators>` (`:432`, `:469-474`) | server-owned named calls |
| | `#transact` / `#commit` / `#query` / `#subscribe` / `#close` | `transact(): TandemServerTransaction`; `commit(tx): Promise<void>`; `query(q): Promise<…>`; `subscribe(q, cb, options?): Promise<{result; destroy}>`; `close(): Promise<void>` (`:508-686`) | server data access |
| | `TandemServerArgs` | `{ schema; relations; storage; mutators?; hooks?: (request?) => ServerMutatorHooks; rng?; livePokeInterval?: number \| TimerApi }` (`:73-93`) | options |
| | `ServerMutatorHooks`, `ServerMutatorContext` | `{[name]?: {authorize?(tx, args, ctx); afterCommit?(args, ctx)}}`; `{location:"server"; clientId; mutationId; source:"client"\|"server"}` (`:152-157`, `:187-203`) | write auth |
| | `TandemServerPushOptions` | `{ context?: RequestContext; allowOps?: boolean }` (`:205-209`) | per-request |
| | `TandemServerSubscription(Options)` | `{result; destroy}`; `{onError?}` (`:95-102`) | |
| | `TandemServerTransaction` | `query`, `list`, `scan`, `get`, `set`, `update`, `remove`, `cancel` (`TandemServerTransaction.ts:73-234`) | server tx |
| | `TandemServerStorageApi`, `TandemTuple` | `{ scan(args?); commit(writes); subscribe?(onChange): () => void; close() }` (`TandemServerStorage.ts:14-32`) | adapter contract |
| | `TandemServerJsonFileStorage` | `new TandemServerJsonFileStorage({ filePath })` (`TandemServerJsonFileStorage.ts:13-57`) | dev storage |
| | `createTandemEventStreamResponse` | `(args: TandemEventStreamArgs<Schema>): Promise<Response>` (`TandemEventStream.ts:50-58`) | SSE pokes |
| `tandem-server/sql` | `TandemServerSqlStorage` | `new TandemServerSqlStorage({ dialect, query, commit } & ({schema, tables?} \| {tables}))` (`TandemServerSqlStorage.ts:61-72`, `:103-134`) | SQL onto app tables |
| | `TandemServerPostgresStorage`, `TandemServerMysqlStorage`, `TandemServerD1Storage` | `({ schema, database: PostgresPool \| MysqlPool \| TandemD1Database })` (`TandemServerPostgresStorage.ts:10-25`, `TandemServerMysqlStorage.ts:10-25`, `TandemServerD1Storage.ts:19-44`) | dialect adapters |
| | types | `TandemServerSqlStorageArgs`, `TandemSqlDialect`, `TandemSqlRow`, `TandemSqlStatement`, `TandemSqlTable`, `TandemD1Database`, `TandemD1Statement` (`packages/server/src/sql.ts:1-16`) | |
| `tandem-react` | `TandemClientProvider` | `({ client, ready?, connect? = false, fallback? = null, children }: TandemClientProviderProps)` (`TandemClientProvider.tsx:25-45`) | provider |
| | `useTandemClient`, `useTandemQuery`, `useTandemTransaction`, `useEntity` | `useTandemQuery(query \| undefined): Result \| undefined`; `useTandemTransaction(callback: (tx, ...args) => void): (...args) => void`; `useEntity(collection, id \| undefined)` (`TandemClientProvider.tsx:88-180`) | hooks |
| `gatekeeper` | `Gatekeeper`, `CallHandle`, `GatekeeperError`, types `Harness`, `ServiceProxy`, `PendingCall`, `ServiceGates`, `ServiceOptions`, `GatekeeperEvents`, `GatekeeperListener`, `ServiceFactoryContext` | `new Gatekeeper().add(name, factory, options?).build(): Harness<Services>` (`Gatekeeper.ts:4-145`) | call-order and fault harness |

Note: `useTandemTransaction` fires `void db.commit(tx).then(() => db.flushClientStorage())` (`TandemClientProvider.tsx:117`), so a rejected mutation becomes an unhandled rejection on that derived promise. The client attaches a logger only to the original promise (`TandemClient.ts:427-430`).

## 17. Verdict for a peer-to-peer, offline-first engine with a server authority

Read against syncmesh as described in `syncmesh.md`: signed per-author logs, cell-level LWW, every peer runs the validator, no rebase, silent remote refusal (`syncmesh.md` §7.4–7.6, P8), multi-tab unhandled (`syncmesh.md` §17 open questions, §11), and an existing `testing/chaos` harness (`syncmesh.md` §15).

**Steal**

- **Gatekeeper-style call gating (§15).** syncmesh's chaos harness injects faults by plan and checks convergence at the end (`syncmesh.md` §15). Gatekeeper adds what that lacks: stop one specific handoff (device → relay, relay → device, engine → store), fail it, or crash a service between "store committed" and "reply sent", then assert. That is exactly how the "authority committed but ack lost" and "relay held the event but the device crashed" cutpoints of `syncmesh.md` P9 and N6 would be pinned down as regression tests. The pattern (a factory-registered service graph, a Proxy on every cross-service call, gates at enter/exit) ports to Bun if `AsyncLocalStorage` is available. Keep services real; only gate communication.
- **DST artifacts that replay (§15).** Seeded schedules, recorded as JSONL with checkpoints and final inventories, replay and report *divergence* separately from *violation* (`dst/DstReplay.ts`, `dst/known-failures/README.md`). syncmesh's chaos ledger plus oracle is close. Add replay of a recorded schedule and a `known-failures/` folder that keeps unresolved seeds as tests. Also steal the oracle split between "ordinary recovery" and "forced repair" so that "converges only after a manual resync" counts as a failure.
- **Per-mutation refusal returned to the author (§7.4).** `MutationRejectedError` on the author's promise plus "acknowledge with no effect" on the authority (`TandemServer.ts:862-881`) is the minimal fix for `syncmesh.md` P8. But make the verdict durable and replicated (signed, keyed by event id, as Zero does in `zero.md` §7.4), not carried only on a push response. §7.4 shows how Tandem loses reasons on partial-batch failure and offline commits.
- **Tab leader election with Web Locks and BroadcastChannel (§11).** It answers syncmesh's open "one process per identity?" question (`syncmesh.md` §17): one leader tab owns storage and the transports; followers keep in-memory replicas and forward writes in order with a per-session counter and an atomic receipt (`TabHub.ts:385-474`, `Database.ts:472-481`). For syncmesh the leader should also own the signing key and the BLE radio, so a device stays one peer. Do not copy the full-view broadcast per change (`TabHub.ts:626-665`); send diffs.
- **Live append pokes for streaming (§9, §13).** The idea is sound: an append-only change to a string field ships as `{field, offset, text, after}`, and the receiver applies it only when its current value is exactly the pre-image (`Database.ts:143-158`). That is a cheap, self-checking delta for AI-streamed text over BLE, where full-row resends are expensive. In syncmesh it maps onto a cell-level "append" change kind, judged by length plus stamp, falling back to full LWW cell replacement when the pre-image check fails.
- **Schema-driven SQL mapping onto existing app tables, with app-owned columns preserved (§10).** `UPDATE … WHERE pk` then `INSERT … WHERE NOT EXISTS` keeps unmapped columns intact (`TandemServerSqlStorage.ts:234-252`). It is a useful reference next to syncmesh's projection UPSERT, which overwrites by cell (`syncmesh.md` N5). But note the required-column INSERT failure mode (§7.8).

**Avoid**

- **Volatile idempotency state (§7.7).** Tandem's SQL adapters forget `lastMutationId` on restart, which leads to double-apply and then a permanent `mutation-gap`. In syncmesh, the authority's per-author coverage and dedup (`${author}-${seq}`) must stay durable and committed with the projection. Never ship an adapter where it is "instance-local".
- **Storage failures that never consume (§7.6, T3).** Any deterministic commit failure (constraint, decode, missing required column) blocks a Tandem client forever. A syncmesh authority must turn a deterministic ingest failure into a signed refusal, not a retry loop. It already has the parking machinery (`syncmesh.md` §7.6); it lacks the verdict.
- **"Resolves" without delivery (§7.4, T4).** `await commit()` resolves offline. syncmesh's `delivered()` versus local fold is the better split; keep it.
- **Replaying recorded ops instead of re-running intent (§7.5, §8).** It is simple, but it makes predictions stale against a moved base, and it couples rebase to op shape. syncmesh has no rebase at all today (`syncmesh.md` §7.5). If it adds one, prefer re-running from intent or cell-level replay with stamps.
- **Read auth as "the app filters the window" (§4, §5).** A client-chosen scan window, executed as-is, plus pokes keyed by an unauthenticated `clientId`, is the same hole as `syncmesh.md` N2 and P2. Do not import it as a model for scoped sync.
- **Weak ids (T6).** A `Math.random()` 10¹⁰ client id corrupts dedup by collision. syncmesh's key-derived peer ids are already correct; keep them.
- **Full-scan queries and per-pull full-window fingerprinting (§5, §9, T9).** Fine for a demo; it does not scale to a "server is just a peer that holds rows" deployment.
- **Per-instance sync state (§1, §7.7).** Cookies, views and acknowledgements are tied to one process, so horizontal scale breaks. A syncmesh authority must be restartable and replicable from its store alone.

**Open questions**

- (§9) Tandem's scan window is "the union of live subscriptions, re-diffed by fingerprint". syncmesh's partitions are grant-scoped and log-based. Is there a place for a query-shaped window *within* a partition (for example for a low-bandwidth BLE peer), and who authorizes it if not the authority?
- (§13) Should text append be a merge type (concurrent appends from two peers interleave deterministically) or, as in Tandem, a delivery optimization over LWW? For multi-writer chat over BLE the former matters.
- (§11) If the leader tab owns the signing key, how does a follower tab sign offline when the leader dies mid-write? Tandem resends from follower memory (`TabSession.ts:127-137`). syncmesh would need the follower to hold a delegated key or to wait.
- (§15) Gatekeeper relies on Node `AsyncLocalStorage`. Does Bun's implementation preserve context across the promise chains the BLE and relay code use, or does syncmesh need explicit context passing?
