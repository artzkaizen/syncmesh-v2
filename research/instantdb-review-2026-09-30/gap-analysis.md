# What syncmesh should take from InstantDB, and what it should not

Written 2026-09-30 as the product and architecture companion to `review.md` in this directory.
That review covers correctness findings, write outcomes, confidentiality boundaries and the
onboarding story; none of that is repeated here. This document is about surface: what an app
author can say to Instant that they cannot yet say to syncmesh, and which of those gaps are
worth closing without bending the mesh design.

Paths below are relative to two roots. `instant:` is
`/tmp/instant-syncmesh-review-20260930` at commit `b97a1164`. `syncmesh:` is
`/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce` at `638eed6` plus the
uncommitted worktree. Every claim was checked against a file listed at the end.

## 1. Capability table

| Instant capability | Where in Instant | syncmesh today | Status |
|---|---|---|---|
| One-object init with schema: `init({ appId, schema })` | `client/packages/react/src/init.ts` | `createClient({ schema, procedures, storage, trust, transports })` in `packages/orpc/src/client.ts`; bound once by `syncmeshReact` in `packages/react/src/factory.ts` | has |
| Declarative live query: `db.useQuery({ posts: { comments: {} } })` | `client/packages/react-common/src/useQuery.ts`, `core/src/instaql.ts` | `useQuery(api.issues.list({ teamId }))` over a Drizzle handler; descriptor in `packages/orpc/src/read.ts`, hook in `packages/react/src/use-query.ts` | has, different shape |
| Relations in the schema (`links`, forward and reverse labels, cardinality) | `core/src/schemaTypes.ts` `LinkDef`, docs `modeling-data/page.md` | Foreign keys live only in the app's Drizzle tables; `fromDrizzle` in `packages/schema/src/from-drizzle.ts` reads `isUnique` but not references; the manifest has no relation concept | missing |
| Nested relation fetch with `has: 'one'` returning an object | `core/src/queryTypes.ts` `ResponseOf` | Joins written by hand in each `query` handler (`apps/issues/src/procedures/reads.ts`) | partial |
| Cursor pagination and `useInfiniteQuery` (`pageInfo`, `after`, `canLoadNextPage`) | `core/src/infiniteQuery.ts`, `queryTypes.ts` `Cursor` | `limit` only. `windowOf` in `packages/drizzle/src/window.ts` maintains an `ORDER BY ... LIMIT` result incrementally but exposes no paging API | partial |
| Optimistic write, server rejection rolls it back | `core/src/Reactor.js` `_handleMutationError`, `_applyOptimisticUpdates` | Local commit is the truth: `Write.committed` in `packages/orpc/src/write.ts`, `OperationRecord.status` and `mesh.corrections`; no `rejected` state by design (`packages/client/src/sync-state.ts`). Covered in `review.md` | partial, reviewed |
| Pending mutations persisted and replayed on reconnect | `Reactor.js` `_onMergeKv`, `_flushPendingMessages` | The event log is durable; `createSyncStates.recover` reloads the unacknowledged tail; `syncOf` column | has |
| Chunked transaction builder `db.tx.ns[id].update().link()` | `core/src/instatx.ts` | Drizzle statements inside one `mutation` handler are one signed event (`packages/drizzle/src/index.ts`) | has, different shape |
| `merge` for deep JSON, key-wise, `null` deletes a key | `core/src/instatx.ts` `merge`, docs `instaml/page.md` | `json` column is one cell; per-column strategies are `counter`, `max`, `min`, LWW (`packages/schema/src/column.ts`) | missing |
| `create` strict vs `update` upsert | `instatx.ts`, `UpdateOpts.upsert` | `insert` and `update` are distinct SQL verbs with distinct rules; a colliding insert is the P1 in `review.md` | has |
| `delete()` removes the entity and every link | docs `instaml/page.md`, `cli/src/renderSchemaPlan.ts` cascade flags | No cascade anywhere; `remove` in `apps/issues/src/procedures/writes.ts` deletes only the `issue` row and orphans comments, labels, activity | missing |
| `lookup('email', v)` by unique attribute | `instatx.ts` `lookup` | `unique()` exists but `from-drizzle.ts:165` warns it cannot be enforced across offline devices | partial, by design |
| Rules per namespace: `view/create/update/delete`, `$default`, `bind` | `core/src/rulesTypes.ts`, `server/src/instant/model/rule.clj` | `allow: ({ role, owner, any, patchOnly }) => ({ $default, read, insert, update, delete })` from `packages/policy/src/ast.ts`, evaluated on every peer | has |
| `newData` in update rules | `db/permissioned_transaction.clj` `pre-checks`, `cel.clj` bindings | Overlay in `packages/engine/src/overlay.ts` (P2 bug in `review.md`); `patchOnly`, `rowIs` | has |
| `data.ref('creator.id')` cross-entity lookups in rules | `db/cel.clj` `ref-fn`, docs `permissions/page.md` | `owner(column)` compares against the row's own column only; no node reaches another row | missing |
| `ruleParams` (a secret carried by the query or tx) | docs `permissions/page.md` `### ruleParams` | Grant `claims` (`claimHas`, `claimEquals`) fixed at issue time; link access is RFC-0024 §4.5 | partial, planned |
| Field-level read rules (`fields: { email: "auth.id == data.id" }`) | `rulesTypes.ts` `fields`, `rule.clj` `get-field-program!` | `patchOnly` narrows writes; reads are all-or-nothing per row (`packages/storage/src/read-filter.ts`) | partial |
| View rules compiled to where clauses | `cel.clj` `where-clauses-program` | `readPredicate` in `packages/drizzle/src/read.ts`, Postgres RLS via `rls: true`; parity bug in `review.md` | has |
| Rate limits declared in rules (`$rateLimits`) | `rulesTypes.ts` `InstantRulesRateLimit` | Per-socket traffic classes in `packages/relay/src/limits.ts`; nothing in policy | partial |
| Auth product: magic codes, OAuth, guest, Clerk; `useUser`, `<SignedIn>` | `core/src/authAPI.ts`, `react-common/src/InstantReactAbstractDatabase.tsx` | Bring-your-own `SessionProvider` (`packages/client/src/auth.ts`), `useSession`; Better Auth issuer plugin is RFC-0024 | partial, planned |
| Typed rooms with presence in the schema | `core/src/schema.ts` `rooms`, `presence.ts` | `presence:` block in `syncSchema`, `mesh.presence(instance).topic`, row topics `file(id).cursor`, `usePresence`/`usePublish` | has |
| Topics: fire-and-forget broadcast | `Reactor.js` `publishTopic`, `subscribeTopic` | Only conflated state topics with TTL (`packages/client/src/presence-types.ts` `Topic.set/clear`) | partial |
| `<Cursors>` component, `useTypingIndicator` | `react/src/Cursors.tsx`, `react-common/src/InstantReactRoom.ts` | none | missing |
| Storage: `$files` is a queryable namespace, `uploadFile`, `getDownloadUrl` | `core/src/StorageAPI.ts`, docs `storage/page.md` | `mesh.blobs.put/fetch/stream` content-addressed (`packages/client/src/blobs.ts`); `t.blob()` column; no file-as-row | partial |
| Admin SDK: `query`, `transact`, `asUser`, `subscribeQuery` | `client/packages/admin/src/index.ts`, `subscribe.ts` | Authority over Postgres: `mesh.on(instance, { as })`, `watch()` in `packages/orpc/src/watch.ts`, `procedure().authority()` | has |
| Schema-as-code with `push`/`pull` and interactive rename | `cli/src/commands/push.ts`, `renderSchemaPlan.ts` | Schema is code (`syncSchema`) but no CLI, no diff; `syncmesh migrate` is proposed in RFC-0013 | partial, planned |
| `query --as-email` from the terminal | docs `cli/page.md` | none | missing |
| Devtool and explorer | `core/src/devtool.ts`, docs `explorer-component` | `@syncmesh/devtools` panels: events, storage, writes, peers, custody, stranded | has |
| LLM rules file, `npx skills add`, MCP server, `create-instant-app` | docs `using-llms/page.md`, `packages/mcp`, `create-instant-app/src/claude.ts` | `.agents/skills` are internal conventions; no consumer-facing rules file; no scaffolder (`@syncmesh/docs` is CRDT document references, not documentation) | missing |
| Connection and app status hooks | `InstantReactAbstractDatabase.tsx` `useConnectionStatus` | `useStatus` with per-source health (`packages/react/src/use-status.ts`) | has |
| IndexedDB versioned cache, reconnect on `onclose` | `core/src/IndexedDBStorage.ts` | OPFS SQLite with `navigator.locks` tab election (`adapters/browser/src/tabs.ts`) | has |
| SyncTable: whole-table local sync with resync token | `core/src/SyncTable.ts` | This is syncmesh's base model: full partitions (`packages/engine/src/interest.ts`) | has |
| Webhooks with retries and signatures | docs `webhooks/page.md` | CDC out of Postgres (`packages/cdc`) and `watch()`; no delivery/retry | missing |

## 2. Pick from Instant

### P1

**Relations in the manifest, with cascade.** Instant declares links once in `i.schema({ links })`
(`instant: core/src/schemaTypes.ts` `LinkDef`) and `delete()` retracts every link with the entity
(`docs/instaml/page.md`). The `push` plan even prints `SET ON DELETE ... CASCADE` (`cli/src/renderSchemaPlan.ts`).
An app author never writes the orphan cleanup, and never forgets it. In syncmesh the sample app
already forgets it: `remove` in `apps/issues/src/procedures/writes.ts` leaves comments, labels
and activity rows pointing at a deleted issue. The Drizzle tables already carry `.references()`;
`fromDrizzle` reads `isUnique` at `packages/schema/src/from-drizzle.ts:162` and can read the FK
and its `onDelete` the same way, so the manifest gains `references: { table, column, onDelete }`
per column with no new syntax. Enforcement belongs in the write proxy, not the fold: when
`packages/storage`'s writer captures a `delete` on a parent, it expands the statement into child
deletes inside the same signed event, so every peer folds one event and converges by the rules
that already exist. A child inserted concurrently on another device is the RFC-0014 repair case
and should be left to it. `read` rules stay per table; a cascade never widens what a caller may see.

**A key-wise merge strategy for `json` columns.** Instant's `merge` (`core/src/instatx.ts`,
`docs/instaml/page.md`) exists because two clients writing different keys of one JSON object
clobber each other under whole-value replace, and `null` removes a key. syncmesh has exactly the
same hazard: a `json` column is one cell under LWW, and the only alternatives are `counter`,
`max`, `min` (`packages/schema/src/column.ts`, D25). The fix is a fourth strategy, `merge`, on
`t.json()`: the kernel treats the cell as a map of LWW cells keyed by top-level key, a patch
carries only the keys it touched, `null` tombstones a key. This is kernel work and needs a frozen
vector (README rule 3), which is why it is P1 rather than a client convenience. It also gives the
Rust crate one more strategy to conform to, which is cheaper than an app-level workaround on both sides.

**Cursor pagination on top of the window the live layer already keeps.** Instant's
`useInfiniteQuery` (`core/src/infiniteQuery.ts`) turns a `limit` query into chunks, with new rows
appearing at the head and `loadNextPage` extending the tail. syncmesh already has the hard part:
`windowOf` in `packages/drizzle/src/window.ts` knows a query's `order`, `limit` and `keyOf`, and
`probe` re-reads only the keys a fold touched. What is missing is the app-facing half. Add
`page` on the read descriptor (`QueryCall["~mesh"]` in `packages/orpc/src/api.ts`) so
`useQuery(api.issues.list({ teamId }), { pages: true })` returns `canLoadNextPage` and
`loadNextPage` beside `data`, implemented as keyset `after` on the window's own `order`. Offset
paging should not be offered; a full replica makes keyset cheap and offsets drift under folds.

### P2

**Cross-row predicates in policy.** Instant rules can say `auth.id in data.ref('creator.id')`
(`server/src/instant/db/cel.clj` `ref-fn`; `docs/permissions/page.md`). syncmesh's AST reaches only
the row being written (`packages/policy/src/ast.ts`: `owner`, `rowIs`, `claim*`). With full-partition
replication the related row is local on every peer, so a node `via(column, table, node)` that
evaluates `node` against the row `column` points at is deterministic wherever the related row is
present. It must also compile to SQL (`packages/storage/src/read-filter.ts`) as an `EXISTS`
subquery, and it must be rejected at definition time when it crosses a partition kind, since a
peer may not hold the other partition. Ordering (parent not yet folded) is the same admission
question as `review.md`'s first P1 and should be decided with it, which is why this is P2.

**Query-time secrets for link access.** Instant's `ruleParams` (`docs/permissions/page.md`) lets a
view rule check `ruleParams.secret in data.ref('docLinks.secret')`, which is how "anyone with the
link" works without a membership row. RFC-0024 §4.5 plans link access at the relay and grant
level; what Instant adds is the client-side half: `api.docs.get({ id }).with({ secret })` carrying
a claim the read predicate and the validator both see for that call only. Note the RFC before
building, and keep the secret out of the descriptor key so it never lands in a query cache.

**Field-level read rules.** Instant hides a column with `fields: { email: "..." }`
(`core/src/rulesTypes.ts`). syncmesh has `patchOnly` for writes but a `read` rule is per row.
Add `columns: { email: role("admin") }` beside `read` in the allow block; `readPredicate` in
`packages/drizzle/src/read.ts` becomes a projection that emits `CASE WHEN <pred> THEN col ELSE NULL END`
for guarded columns. On Postgres with `rls: true` this cannot ride RLS and needs a view or column
grant, so document that the SQLite path and the Postgres path must be tested for parity the same
way the row predicates are.

**A `syncmesh` CLI with `query --as` and `schema diff`.** Instant's CLI runs a query as a given
user (`docs/cli/page.md`, `--as-email`) and prints a migration plan with rename prompts
(`cli/src/renderSchemaPlan.ts`, `--rename old:new`). syncmesh has no `bin` anywhere under
`packages/`, `adapters/` or `tooling/`. `query --as <account>:<role>` is a thin wrapper over
`mesh.on(instance, { as }).read`, and is the fastest way to answer "why is this row hidden"
without a React tree. `schema diff` is RFC-0013's `syncmesh migrate` and RFC-0011's inspector
CLI; name those RFCs rather than designing a third thing. Rename detection should be explicit
(`--rename`) from day one because a mesh cannot prompt every device.

**Agent-facing rules and a scaffolder.** Instant ships `AGENTS.md` for consumers,
`npx skills add instantdb/skills`, an MCP server and `create-instant-app`, which can hand the
new project straight to `claude` (`create-instant-app/src/claude.ts`). syncmesh's
`.agents/skills` are internal coding conventions and nothing is written for a consumer.
`review.md` already asks for onboarding docs; the specific artifacts to add are a consumer
`AGENTS.md` that states the invariants an agent breaks most (never write a synced table with
raw SQL, one handle per instance, `answered` before empty states) and a `common-mistakes` page.
An MCP server is not worth it until there is a hosted control plane to drive.

### P3

**Fire-and-forget topics.** Instant separates presence (state) from topics (events)
(`Reactor.js` `publishTopic`). syncmesh's `Topic` is state with `set` and `clear`. A live
reaction as set-then-clear is a hack. Add `emit(value)` and `onEmit(listener)` on the same topic
object, carried over the presence wire path with no store, so a declared topic can be used either way.

**`<Cursors>` and `useTypingIndicator`.** Both are thin over row-scoped presence
(`react-common/src/InstantReactRoom.ts`). syncmesh has the primitive (`file(id).cursor` row
topics, `usePublish`) and no helper. A `useTyping(topic, inputName)` returning `inputProps`
is twenty lines and removes the most common first presence bug (never clearing).

**Files as rows.** Instant makes `$files` a queryable namespace with a `url`
(`docs/storage/page.md`), so a gallery is one `useQuery`. syncmesh has content-addressed blobs
and a `t.blob()` column. A `t.file()` column kind that stores a `BlobHash` and whose Drizzle
face resolves to `mesh.blobs.fetch` on read would give the same one-query gallery without moving
bytes into the log (D18).

**Signed-in gates.** `<db.SignedIn>` and `<db.SignedOut>` are trivial over `useSession` and stop
every app rewriting the same ternary; add them to `syncmeshReact`'s returned object.

## 3. Leave behind

- **The central triple store and attr-id rewriting** (`Reactor.js` `_rewriteMutations`): it exists because attributes are created on the fly and ids are assigned by the server; syncmesh's manifest is fixed in code and `UnknownColumn` is a definition error.
- **Server rejection as the write outcome**: `sync-state.ts` is right that a receiver's refusal is not a fact the author can observe; keep `committed`, `delivered`, `corrections` rather than inventing `rejected`.
- **CEL strings as the rule language**: every peer, including `crates/syncmesh-client`, would need a CEL interpreter; the JSON AST in `packages/policy` is evaluated identically everywhere and is what makes the SQL compiler possible.
- **Allow-by-default rules** (`{}` means everything is permitted, `docs/permissions/page.md`): syncmesh's `$default: deny` pattern in `apps/issues/src/schema.ts` is the safer default for a system where every peer is also an enforcer.
- **Query-scoped caches** (`querySubs` in `IndexedDBStorage.ts`): full-partition replication (`interest.ts`) is the design; Instant's own `SyncTable.ts` is moving toward it.
- **Timeout-based pending-mutation cleanup** (`_cleanupPendingMutationsTimeout`, 30 seconds after confirm): syncmesh has cursor acknowledgements and does not need to guess.
- **Rate limits inside permission rules**: a token bucket evaluated on every peer cannot converge; keep limits at the relay (`packages/relay/src/limits.ts`) where one process owns the clock.
- **Upsert-by-default `update`**: insert and update carry different ownership rules, and conflating them is how the colliding-insert divergence in `review.md` gets worse, not better.
- **A platform-owned `$users` table with fallback rules** (`model/rule.clj` `fallback-program`): identity is keys and grants (RFC-0016), and accounts arrive through RFC-0024, not a reserved table the engine special-cases.
- **An admin token that bypasses permissions**: the authority is a peer with a grant and Postgres RLS; keep it that way so an authority procedure cannot quietly write what the schema forbids.
- **Streams** (`core/src/Stream.ts`): the event log is already append-only and Loro documents cover collaborative text.
- **Read-only and disabled app states** (`useAppStatus`): a hosting concern with no meaning on a mesh.

## Sources read

Instant: `README.md`; `client/packages/core/src/{Reactor.js, IndexedDBStorage.ts, queryTypes.ts, instaql.ts, instatx.ts, schema.ts, schemaTypes.ts, rulesTypes.ts, presence.ts, presenceTypes.ts, StorageAPI.ts, authAPI.ts, Stream.ts, SyncTable.ts, infiniteQuery.ts, createRouteHandler.ts}`; `client/packages/react/src/{index.ts, init.ts, Cursors.tsx}`; `client/packages/react-common/src/{InstantReactAbstractDatabase.tsx, InstantReactRoom.ts, useQuery.ts}`; `client/packages/admin/src/{index.ts, subscribe.ts}`; `client/packages/cli/src/{commands/push.ts, renderSchemaPlan.ts}`; `client/packages/create-instant-app/src/claude.ts`; `server/src/instant/db/{permissioned_transaction.clj, cel.clj}`; `server/src/instant/reactive/invalidator.clj`; `server/src/instant/model/rule.clj`; `client/www/app/docs/{instaml, instaql, permissions, presence-and-topics, storage, modeling-data, cli, backend, auth, using-llms, infinite-queries, webhooks, common-mistakes}/page.md`.

syncmesh: `research/instantdb-review-2026-09-30/review.md`; `packages/client/src/{surface.ts, index.ts, mesh.ts, options.ts, sync-state.ts, handles.ts, auth.ts, grants.ts, blobs.ts, presence.ts, presence-types.ts, drafts.ts, operations.ts, internal.ts, accounts.ts}`; `packages/react/src/{index.ts, factory.ts, use-query.ts, use-live-query.ts, use-operation.ts, use-session.ts, use-can.ts, use-presence.ts}`; `packages/schema/src/{index.ts, column.ts, from-drizzle.ts}`; `packages/policy/src/{index.ts, ast.ts}`; `packages/orpc/src/{procedures.ts, api.ts, client.ts, options.ts, read.ts, write.ts, watch.ts}`; `packages/drizzle/src/{index.ts, live.ts, window.ts}`; `packages/storage/src/read-filter.ts`; `packages/relay/src/limits.ts`; `packages/devtools/src/panels/`; `adapters/browser/src/`; `apps/issues/{README.md, src/schema.ts, src/procedures.ts, src/procedures/writes.ts, src/procedures/reads.ts, src/app/mesh.ts}`; `research/rfcs/{0009, 0013, 0016, 0018, 0020, 0021, 0024}`.
