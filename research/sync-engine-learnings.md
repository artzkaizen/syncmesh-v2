# What we learned comparing syncmesh with 23 sync engines

**What this is.** An explainer for engineers who know Firebase, Zero, InstantDB or Jazz but not
syncmesh. For each problem it says how other engines solve it, how syncmesh solves it, why the
answer is different, and where it stops. It is a record of a long design session, not a spec. The
spec is `research/engine-complete.md`.

**Where the facts come from.**
- Competitor facts come only from the dossiers in `research/engines/*.md`. Each dossier was
  written from the engine's source code. Citations here are written as
  `(zero.md, process-mutations.ts:600-611)`: the dossier, then the dossier's own `path:line`.
  When a dossier marks something **UNVERIFIED**, this file says so too.
- syncmesh facts come from `research/engine-complete.md`, cited as `(EC §8.3)`.
- A few outside facts (Postgres RLS, the Zanzibar paper, public WhatsApp and Telegram limits) are
  not from any dossier. They are marked **[outside the dossiers]** where they appear.

**Status labels.** Every syncmesh design below carries one of these:

| Label | Means |
|---|---|
| **[shipped]** | on `main` today |
| **[engine-complete]** | written into `research/engine-complete.md` (a design; ★ items there are not built) |
| **[agreed, not yet written]** | agreed in discussion, **not yet** in `engine-complete.md`. Not code, not spec |

Topics 5, 6, 7 and 8 were agreed in discussion and are now **[engine-complete]** (written in on
2026-10-05). The server read path (the caller's view of each table, EC §8.6) is **[engine-complete]** too.

**Contents**

1. The one idea
2. The backend: how writes arrive, get refused, and roll back
3. Procedures: one chain, the contract is the prefix
4. Which columns an update may change: `only` / `except`
5. Permissions shape: role-keyed `permissions` inside a full rule language
6. Claims: small typed facts about the person
7. Relationship-based access, asked from the object
8. Rules are small, facts are big: proof-carrying writes
9. Scale findings
10. Auth: Better Auth and grants
11. Glossary
12. Decisions log
13. Things this file states that are not from the dossiers

---

## 1. The one idea

### The problem

An app wants three things at once: writes that work offline for days, devices that sync with each
other with no server in reach (Bluetooth, LAN), and a server that can still say no. Most engines
pick two.

### How others do it

| Engine | Who decides what is true | Offline writes | Citation |
|---|---|---|---|
| Zero | Postgres, through your API server's mutators. The client is a Replicache with IVM on top | yes, but after 60 s offline new mutations are refused outright | zero.md, `zero.ts:282`, `mutator-proxy.ts:114-124` |
| Replicache | your push endpoint; the client rebases on every pull | yes | replicache.md, `replicache-impl.ts:979-1036` |
| Convex | the Rust backend; mutations are serializable OCC transactions; the client only predicts | in memory only; a page reload loses the queue | convex.md, `client.ts:397-415` |
| Firestore | the Google backend; rollback is recompute, not inversion | yes, queued in IndexedDB per user | firestore.md, `local_store_impl.ts:487-528` |
| Electric | Postgres. Electric is a read replica that turns the WAL into shapes; writes go to your own API | through TanStack DB, yours to build | electric.md, §1 and §7 |
| PowerSync | the source database and your backend. "PowerSync never accepts writes" | yes, a FIFO upload queue | powersync.md, §1, §7.1 |
| Jazz Classic | nobody. Signed, encrypted CRDT documents; every reader checks roles | yes | jazz.md, `C/permissions.ts:88-155` |
| Jazz 2 | one server, "Core", which assigns a fate to each transaction | yes, pending until Core decides | jazz.md, `L/node/src/node/mod.rs:1621-1645`, `mutations.rs:3058-3059` |
| Automerge, Yjs, Loro | nobody. The CRDT core merges any causally complete change | yes | automerge.md, `batch.rs:841-898`; yjs.md, `encoding.js:246-370`; loro.md §1 |
| Ditto | nobody for data; the cloud "Big Peer" is the certificate authority for identity | yes, peer to peer | ditto.md, §1 |

Two families fall out. **Server-authoritative** engines (Zero, Replicache, Convex, Firestore, Jazz 2)
can refuse a write but need the server in the path. **Peer-to-peer** engines (CRDT libraries,
Ditto, Jazz Classic) work without a server but cannot refuse anything after the fact. Ditto's
receivers appear to drop a diff the sender had no permission to write, and the author is never told
(ditto.md, §7.3-7.4; the dropping is read from a core log string, and the dossier marks the exact
behavior **UNVERIFIED**).

### How syncmesh does it [engine-complete]

From EC §1-§3:

- A **device** holds whole **partitions** (a workspace, a ward) and writes offline. Each write is
  one **signed event** in a per-author log. Keys are Ed25519; a device's `PeerId` is its public
  key in hex (EC §7.1).
- Every peer folds every write it can verify, right away. Phones sync with each other for weeks.
- One server, the **authority**, judges every write. Its verdicts travel inside **signed,
  hash-chained checkpoints**, so a relay can't hide or reorder them (EC §13.1).
- Each device keeps a **base** (state as of the last checkpoint, certified by a digest) and
  **everything above it** (writes not yet judged). A refused write is undone by recomputing from
  the base. Nothing is ever inverted (EC §13.2).

```ts
const write = client.issues.create({ workspaceId, title: "Fix footer" });
await write.committed;      // signed, stored, visible now — online or not (EC §11.1)

client.$operations.onOverruled((op) => {           // every refusal or correction, once (EC §11.3)
  toast(`${op.label}: ${op.verdict?.reason ?? op.correction?.reason}`);
});
```

### Why it's different

EC §1 names the parents: **Jazz 2's model** (one authority, a typed accept or reject per
transaction, settled state kept apart from the pending overlay) and **Zero's model** (results
delivered as replicated data, a queue that never blocks), carried onto a mesh. The checkpoint is
what makes that possible without a server in every path: a verdict is a signed fact that any peer
can carry and any peer can verify.

The invariants that follow (EC §2) are the short version of the whole design:

| # | Invariant | Who breaks it (from EC §2) |
|---|---|---|
| 1 | every write is accepted locally, offline or not | Zero after 60 s offline |
| 5 | every write gets exactly one final outcome, from the authority | syncmesh today, Ditto, LiveStore, Yjs: silence |
| 6 | a refusal never blocks the queue | PowerSync, LiveStore, TanStack DB, Triplit, RxDB |
| 7 | rollback recomputes from the certified base | LiveStore inverts changesets |
| 8 | no author-chosen input (clock, ids, grant dates) decides a security question | syncmesh today, Jazz Classic (author time) |
| 11 | a peer's verdict is advice; only a covering checkpoint is final | — |

### Limits

- A peer's verdict is **advice**. A write is final only when a checkpoint covers it (EC §2 #11).
- A revoked device can still get writes accepted for up to `lease` of authority-up time, if its
  basis predates the revocation (EC §13.6, §28 #1). Only a server in every path removes that.
- "Nothing here is proven by running code yet" (EC §28 #6).

---

## 2. The backend: how writes arrive, get refused, and roll back

### The problem

A client applies a write optimistically. Later the server says no. Three questions: what does the
author see, how is the optimistic state undone, and does the queue keep moving?

### How others do it

| Engine | Server re-runs logic? | Author sees a refusal | Rollback | Queue after a refusal | Citation |
|---|---|---|---|---|---|
| Zero | yes: the same mutator runs on the server; `defineMutators(base, overrides)` lets the server version differ | `.server` promise resolves `{type:'error', error:{type:'app'}}`. A disconnect resolves every outstanding `.server` as `{type:'zero'}`, which "does not mean the mutation failed" | the server bumps the last mutation ID in an "error mode" transaction; the client never replays that mutation on rebase | **advances** on an app error; a DB or HTTP error stops the push and pauses the run loop until `connect()` | zero.md, `process-mutations.ts:600-611`, `mutator-proxy.ts:85-96`, `pull.ts:356-382`, `zero.ts:2470-2485` |
| Replicache | your push endpoint runs the server mutator by name | nothing per mutation; only state changes | rebase on pull | advances if the server bumps the LMID; otherwise "blocked forever" | replicache.md, `server-push.md:167-169` (contract) |
| Convex | the handler runs only on the server, OCC retried up to 4 times | `mutation()` rejects with `ConvexError` | the failed optimistic update is dropped and the rest replayed | no head-of-line block on a user error | convex.md, `mod.rs:1066-1094`, `optimistic_updates_impl.ts:172-185` |
| InstantDB | re-validated and re-permissioned against current state | the `transact` promise rejects; offline (`enqueued`) promises have already resolved and lose the error | delete the pending entry; optimistic state is a read-time overlay | advances; a 6 s+ timeout also drops the write even if the server later commits it | instantdb.md, `Reactor:963-982`, `Reactor:1603-1630` |
| Triplit | schema and permission checks; the whole batch is all-or-nothing | the promise resolved long ago; `onFailureToSyncWrites` fires | none automatic | **blocks**: "the delete sitting in their outbox is blocking it" | triplit.md, `sync-engine.ts:1179-1198`, `outbox.spec.ts:519-534` |
| PowerSync | no; your `uploadData` backend decides | nothing per mutation; no error type, no reason | recompute each touched row from the server op log at the next checkpoint | a throw retries the head forever; "discard = call `complete()` anyway" | powersync.md, §7.3-7.7 |
| Jazz 2 | Core checks policy per row version | `PersistedWriteRejectedError`; `onMutationError` gets unclaimed ones exactly once | every node deletes the rejected versions; local descendants cascade-rejected | advances | jazz.md, `client.ts:786-797`, `fates.rs:1225-1325`, `peer_connection.rs:7653-7670` |
| Ditto | no server-side logic; receivers drop unpermitted diffs | nothing | none; the divergent document stays on the author's device | no queue | ditto.md, §7.4-7.5 |

### How syncmesh does it [engine-complete]

From EC §4, §9.5, §11-§13:

1. The device runs the procedure's `.handler` and the write lands now, as one signed event.
2. The event travels by any route (BLE, LAN, relay) to the authority. Every door runs the same
   **ladder** of checks: signature, dedup, equivocation, clock, causality, basis, grant,
   revocation, lease, partition, columns, rules (EC §12).
3. The authority runs the procedure's `.server` guard if there is one, then **replays `.handler`**
   with the same input against authoritative state (EC §13.4). The result is one of three outcomes:

   | Replay result | Outcome | Author sees |
   |---|---|---|
   | same effects | `accepted` | the write stays |
   | different effects (a rank or stock count moved) | `corrected`: the authority's effects win | the row updates; `correction.reason = "replayed"` |
   | the guard or handler throws a declared error | `refused` | rollback; the typed error goes to the author |

4. The verdict goes into the next signed checkpoint. On receipt, a device advances its base,
   recomputes every row a refused event touched, and records the verdict on the operation
   (EC §13.2).

```ts
// procedures/invoices.ts (EC §9.3)
export const create = createInvoice
  .server(async ({ input, db, errors }) => {                // ① the authority checks first
    if (input.amountCents > await creditLimit(db, input.customerId)) throw errors.CREDIT_LIMIT();
  })
  .handler(async ({ input, db, id, now, principal }) => {   // ② runs on the device now, replayed by the authority
    await db.insert(invoice).values({
      id: id(), customerId: input.customerId, amountCents: input.amountCents,
      createdBy: principal.account, createdAt: now, status: "draft",
    });
  });

// the UI
client.$operations.onOverruled((op) => { /* fires once per refusal, even after a restart */ });
const retry = client.invoices.create.retry(op.id, (input) => ({ ...input, amountCents: 5_000 }));
```

**Determinism.** `id()` and `now` come from the context and are derived from the event (`id()`
from `(author, seq, n)`, `now` from the event's stamp), so the device run and the authority's
replay compute the same thing. `crypto.randomUUID()` and `Temporal.Now` inside `.handler` are a lint
error (EC §4, §9.5).

**Basis and lease.** Every event names its **basis**: the newest checkpoint its author held when
writing. Grants, revocation and policy are judged **at the basis**, a time the authority signed, not
one the author chose. An event is acceptable only if its first covering checkpoint is within the
partition's `lease` of its basis, counted in authority-up time, so a weeks-long outage refuses
nobody (EC §13.6).

```ts
export const workspace = partition("workspace", {
  roles: ladder("owner", "admin", "member", "guest"),
  lease: Temporal.Duration.from({ days: 7 }),     // EC §6
});
```

**The queue** (EC §13.8): a final refusal is terminal and the cursor advances past it. An
unreachable authority is not a verdict; the write stays above the base. A lost ack reads "possibly
stored", never "failed".

### Why it's different

- **The replay is Zero's idea, moved to a mesh.** Zero re-runs the mutator on the server and the
  server result wins on rebase (zero.md §8). syncmesh does the same, but the input must travel inside
  the signed event (EC §15 key 11), because the event may reach the authority through three phones.
- **Refusals live inside signed checkpoints.** A separate refusal message could be withheld by a
  relay; a refusal inside the chain can't (EC §13.1). Prior art cited there: PowerSync's checksum gate
  and Jazz 2's `FateUpdate`.
- **Rollback is a recompute from a certified base,** like Firestore (firestore.md,
  `local_documents_view.ts:285-351`) and PowerSync (powersync.md §7.5), never an inverse operation.
- **`onOverruled` is persisted and exactly-once,** from Jazz 2's `wait()`-claims-the-rejection rule
  (jazz.md, `mutation_errors.rs:1-5`). Firestore shows the cost of the alternative: "Mutations
  restored from persistence won't have callbacks" (firestore.md, `sync_engine_impl.ts:908-909`).
- **`superseded` is not `refused`.** An update to a row a later delete removed was legal; it lost
  (EC §11.2, from Liveblocks' `ignored`).

### Limits

- Handlers must be deterministic. The lint can't catch every source, for example the iteration
  order of an unordered query (EC §28 #3).
- The replay uses the authority's **current** code. A week-offline phone's write is judged by
  today's handler; the fix is a procedure version in the core (EC §30.3 #9).
- The input on the event replicates to every peer today (EC §28 #7); the fix is commitments, with
  the input body going only toward the authority (EC §30.3 #7).
- Side effects in `.server` (an email, a charge) can run and roll back, or run twice. That needs a
  transactional outbox (EC §28 #8).

---

## 3. Procedures: one chain, the contract is the prefix

### The problem

Write logic has to run in two places: on the device (offline, optimistic) and on the server (the
final check, secrets). Developers need to see what runs where. Other services need a typed
contract without pulling in implementation code.

### How others do it

| Engine | Shape | Citation |
|---|---|---|
| Zero | `defineMutator(validator, fn)` runs on both sides; `tx.location` is `'client'\|'server'`; `defineMutators(base, overrides)` swaps in server versions | zero.md, `mutator.ts:57-145`, `custom.ts:21-29`, `mutator-registry.ts:78-96` |
| Replicache | mutators registered by name on the client; your push endpoint runs a server copy with the same name | replicache.md, §6, §7.2 |
| Convex | `query` / `mutation` / `action`, server-only; `public` vs `internal` visibility, with internal functions looking like "not found" | convex.md, `registration_impl.ts:259,320`, `validation.rs:268-317` |
| TanStack Start | a compiler turns `createServerFn` bodies into RPC stubs on the client and strips `createMiddleware().server()` from the client | EC §9.6, citing `start-plugin-core/src/start-compiler/handleCreateServerFn.ts`, `handleCreateMiddleware.ts:66-68` |
| oRPC | the procedure builder `main` already builds on; `toContract` / `contractJson` give a typed client and OpenAPI from the prefix data | EC §9.4 |

### How syncmesh does it [engine-complete]

`main` already has a unified `procedure()` builder (commit `3ccde96`, `packages/orpc/src/procedures.ts:250-350`).
Two ideas in it settle the design (EC §9.1):

1. **The HTTP method decides the kind.** GET/QUERY is a query, anything else a mutation. There is
   no `query` vs `mutation` choice and no POST on a query.
2. **The prefix is the contract.** Everything before the terminal (`.route`, `.input`, `.output`,
   `.errors`) is pure data. A prefix you `export` is a contract.

The design changes only the terminals. **Each terminal names where its code runs, and chain order
is execution order** (EC §9.2):

| Terminal | Runs on | Offline |
|---|---|---|
| `.handler(fn)` | the device, then replayed by the authority | works |
| `.server(guard)` then `.handler(fn)` | the authority runs the guard, then replays `fn`; the device runs `fn` | works; pending until judged |
| `.server(fn)` as the last step | the authority only; the device gets an RPC stub | fails now with `AuthorityUnreachable` (or queued with `queuedLink`) |
| `.client(fn)` before any of these | the device only (a draft, a toast) | — |

```ts
// contract/invoices.ts — WHAT each procedure is. No code runs.
export const claimInvoiceNumber = procedure()
  .route({ method: "POST", path: "/workspaces/{workspaceId}/invoices/{invoiceId}/number" })
  .input(z.object({ workspaceId: Id, invoiceId: Id }))
  .output(z.object({ number: z.int().min(1) }))
  .errors({ NO_SUCH_INVOICE: { message: "The invoice hasn't reached the server yet" } });

// procedures/invoices.ts — WHAT it does, and where
export const claimNumber = claimInvoiceNumber
  .server(async ({ input, db, errors }) => {     // last step is .server ⇒ the authority only
    const [row] = await db.select().from(invoice).where(eq(invoice.id, input.invoiceId));
    if (row === undefined) throw errors.NO_SUCH_INVOICE();
    const number = await nextNumber(db, input.workspaceId);
    await db.update(invoice).set({ number }).where(eq(invoice.id, input.invoiceId));
    return { number };
  });
```

**The build plugin `@syncmesh/vite`** splits per build, as TanStack Start's compiler does
(EC §9.6):

| Build | `.client` | `.server` before `.handler` | `.server` as last step | `.handler` |
|---|---|---|---|---|
| device | kept | removed | replaced by an RPC stub | kept |
| server | removed | kept | kept, registered by route | kept |

Imports used only inside removed code are tree-shaken. A server-only module that survives into a
device bundle fails the build.

### Why it's different

- **One visible chain instead of five seats.** An earlier draft spread write logic over a shared
  `.handler`, a `handlers` map in a `*.server.ts` file, a per-table `judge`, `watchdogs` and
  `hooks`. "A developer couldn't see what runs where" (EC §4). They are all gone (EC §9.9):

  | Was | Now |
  |---|---|
  | `.authority()` + a `handlers` map | `.server(fn)` as the last step |
  | `judge` per table | a `.server` step before `.handler` |
  | `settle: "authority"` + read sets | the authority replays `.handler` |
  | `watchdogs` | app code calling a `.server`-only procedure on a timer |
  | `hooks` | `onTelemetry` (shipped) |

- **No separate contract package.** A draft had `@syncmesh/contract`, `implement()` and
  `.serverOnly()`. They were dropped because `main`'s prefix already is the contract (EC §9.1). A
  remote caller imports only the prefixes and runs everything over HTTP; only a caller with a
  replica needs to know where a procedure runs, and that caller has the terminals (EC §9.4).
- **It combines three parents** (EC §4): Zero runs one mutator on both sides and lets the server
  override; Replicache runs the server copy by name; TanStack Start splits halves at build time.

### Limits

- **Security never depends on the bundle split.** Stripping `.server` keeps secrets and size out of
  the client bundle; enforcement comes from the authority's guard and replay, which a modified
  client can't skip. Without the plugin, behavior is identical (EC §4, §9.6).
- `.server` currently means two things (a guard before `.handler`, the body when last). Whether to
  add a separate `.guard(fn)` is open decision D1 (EC §31).
- Missing: middleware `.use(mw)`, typed server dependencies, live updates for server-only queries
  (EC §28 #11).

---

## 4. Which columns an update may change: `only` / `except`

**Status: [engine-complete]** (EC §6, §8.3). An `immutable: [...]` option was considered and
rejected by Jace.

### The problem

A rule like "you may delete an issue you created" reads `old.creatorId`. If some update can change
`creatorId`, the rule can be beaten: change the column, then delete. On a mesh there is a second,
subtler problem: **writes arrive in different orders on different peers.** A rule that reads a
column some other write can change gets different answers on different peers.

The race the reviews found (EC §8.3): a delete guarded by a changeable `locked` column.

```ts
update: role("admin"),                                   // admins may change anything, including `locked`
delete: all(role("member"), old.locked.equals(false)),  // members may delete unlocked rows
```

Peer A receives "admin locks row 7", then "member deletes row 7": it refuses the delete. Peer B
receives them the other way round: it accepts. Same events, two verdicts.

**Why plain SQL doesn't have this problem:** one database applies writes in one serial order, so
`old.locked` has one value at the moment the delete runs **[outside the dossiers]**. A mesh has no
single order until the authority's checkpoint.

### How others do it

| Engine | How a rule sees "before" and "after", and which columns changed | Citation |
|---|---|---|
| InstantDB | `data` (before) and `newData` (an approximate post-image); `request.modifiedFields`, e.g. `update: "isOwner && request.modifiedFields.all(f, f in ['text','done'])"` | instantdb.md, `cel.clj:441-488`, `proto.clj:7-50`, `rulesTypes.ts:86-122` |
| Jazz 2 | `allowUpdate.whereOld(...)` / `.whereNew(...)`; compiles to `using` + `with_check`. An update also needs read permission on the old row | jazz.md, `jt/permissions/index.ts:243-275, 2614-2672`, `policy.rs:808-860` |
| Triplit | `update` checks the previous entity, `postUpdate` the next; `$prev` in write rules. The `id` is immutable after insert | triplit.md, `db.ts:836-849, 862`, `db-transaction.ts:190-194` |
| Postgres RLS | `USING` on the old row, `WITH CHECK` on the new; column grants with `GRANT UPDATE (cols)` | **[outside the dossiers]**; Jazz 2 maps to these clauses (jazz.md, `jt/permissions/index.ts:2614-2672`) |
| convex-helpers RLS | `patch`/`replace`/`delete` check the **existing** document only. "The new value of a patch is not checked", so a writer can move a row out of its own scope | convex.md, `rowLevelSecurity.ts:342-363` |
| syncmesh today | rule helpers read the patch before the stored row, so `owner("createdBy")` passes for a patch that sets `createdBy` to the attacker | EC §26 (P4, P5); review `policy/src/evaluate.ts:75-79` |

All of these assume one database. None has to make two peers agree.

### How syncmesh does it [engine-complete]

Like SQL's `GRANT UPDATE (title, …)`, the `update` rule says which columns an update may change:

- `only([...])` lists what an update may change;
- `except([...])` lists what it may not;
- the primary key never changes, and its cell must equal the row key.

There is nothing else to declare. From the `update` rule, `syncSchema` **derives** which columns
are **stable**: columns no branch of `update` can change. **A rule may read `old.x` only on a
stable column** (EC §8.3). The derivation, per branch of `update`:

- a branch with `only([...])` may change the listed columns;
- a branch with `except([...])` may change every other column;
- a branch with neither may change every column.

```ts
issue: drizzleTable(db.issue, {
  partition: workspace,
  permissions: ({ role, account, old, next, except, any, all }) => ({
    read:   role("guest"),
    insert: all(role("member"), next.creatorId.equals(account)),
    update: all(role("member"), except(["creatorId", "createdAt"])),  // creatorId is now stable
    delete: any(role("admin"), old.creatorId.equals(account)),       // safe: reads a stable column
  }),
}),
```

A violation fails at startup and names the branch (EC §8.3):

```
delete reads old.creatorId, but the admin branch of update can change creatorId — add
except(["creatorId"]) there, or check it in .server
```

### Why it's different

Because a stable column never changes after insert, every peer sees the same `old` value whatever
order the writes arrive in. The `locked` example above becomes a startup error, not a production
divergence. Anything that truly needs changeable state ("only unlocked rows") goes in a `.server`
guard, which runs once, at the authority, in one order.

`immutable: [...]` was rejected because it is a second place to say the same thing. With
`only`/`except`, the update rule already says which columns can change; a separate list could
disagree with it.

### Limits

- A rule that needs a changeable column can't be checked by peers. It moves to `.server`, and peers
  see the write as pending until the authority judges it.
- `syncSchema` also refuses a `.check()` spanning two columns, since peers could disagree on it
  (EC §6, from cr-sqlite's merge-safety check at table creation).

---

## 5. Permissions shape: role-keyed `permissions` inside a full rule language

**Status: [engine-complete]** (EC §6, §8.1–8.3, §23.2). It replaced the combinator-only form.
The table option is `permissions` (it was `allow` on `main`; the block holds refusals too, and
Triplit uses the same word).

### The problem

Rules must be checkable by every peer, offline, with no code running at check time. They must also
cover every common model. Jace's requirement: **role-based, attribute-based, row-based and
relationship-based access control must all be expressible.** And the common case (a few roles,
each with a rule) must read cleanly.

### How others do it

| Engine | Language | Default | Where evaluated | Citation |
|---|---|---|---|---|
| InstantDB | Google CEL **strings**, per namespace per op (`view/create/update/delete/link/unlink`); `bind` for reuse; `data`, `newData`, `auth` (the `$users` row), `data.ref('owner.id')` graph walks | **allow** for user namespaces with no rule | server only, inside the write transaction; the client's optimistic path validates schema only | instantdb.md, `rulesTypes.ts:86-122`, `ptx:389`, `ptx:638-748`, `Reactor:1514-1534` |
| Zero | plain TS: read helpers rewrite queries, write helpers assert inside mutators. Legacy `definePermissions` is deprecated | custom queries: whatever you return; legacy: deny | your API server | zero.md §4, `queries.ts:15-20`, `read-authorizer.ts:69` |
| Triplit | per collection, per role, per op `{ filter }` in the query `where` language; roles matched from JWT claims (`match: { sub: '$userId' }`); `$role`, `$session`, `$prev` | **open** if a collection has no `permissions` key | server only; the client sets `SKIP_RULES = true` | triplit.md, `models.ts:100-119`, `session.ts:55-71`, `db.ts:854-855`, `triplit-client.ts:54-55` |
| Jazz 2 | TS builder: `allowRead/allowInsert/allowUpdate.whereOld/whereNew/allowDelete`, `exists`, `allowedTo.read("relation")` compiling to `Inherits`, `anyOf/allOf` | **deny**, for reads and writes | Core only; clients get `"allowed"\|"denied"\|"unknown"` advice | jazz.md, `jt/permissions/index.ts:849-866, 2065-2093`, `policy.rs:943-944`, `jt/runtime/db.ts:2419-2470` |
| Firestore | Security Rules on the server; `request.resource` vs `resource` | deny without a rule | server | firestore.md §4: language, evaluation and default all **UNVERIFIED** (closed server) |
| PowerSync | read side only: SQL sync streams, `auth.user_id()`, `subscription.parameter()` (flagged unauthenticated) | deny: only rows in a resolved bucket are sent | the service, at replication and connection time | powersync.md §4, `detect_dangerous_parameters.ts:15-37` |
| Electric | no rule language: your proxy rewrites the shape's `where` + `params` | 401 with a secret; insecure mode allows all | your proxy plus Electric's evaluator | electric.md §4 |
| Supabase (via PowerSync) | Postgres RLS on writes; SQLSTATE `42501` treated as fatal | — | Postgres | powersync.md, `SupabaseConnector.ts:26-27` |
| Convex | code; optional convex-helpers `Rules` wrapper | **allow** (`defaultPolicy` is `"allow"`) | server | convex.md, `rowLevelSecurity.ts:30-37` |

### How syncmesh does it [engine-complete]

**How the shape evolved.**

1. **Combinators**: `all(role("member"), next.creatorId.equals(account))`.
   Fully expressive, but a table with four roles reads as a nest of `any`/`all`.
2. **Role-keyed objects**: `{ admin: true, member: cond }`. Readable. Two variants were rejected on
   the way: **arrays** of rules, and **named grant objects** (rejected for repetition).
3. **Role-keyed alone loses expressiveness.** "A member but not an admin", or "a condition for
   every role", can't be said as one key per role.
4. **So the role-keyed object is shorthand inside a full rule language.** It is one more kind of
   value, and every combinator accepts it.

**The value of an operation** (`read`, `insert`, `update`, `delete`) can be:

| Value | Means |
|---|---|
| `"member"` | that role and every senior role |
| `true` | anyone holding the partition |
| `deny("reason")` | no one; the reason rides the verdict (`main` spells it `deny({ because })`) |
| any rule | `role(...)`, `old.x.…`, `next.x.…`, `claims.x.…`, `is(...)`, `any/all/not` |
| `{ admin: …, member: … }` | an object keyed by role |

**The value per role key** can be:

| Per-role value | Means |
|---|---|
| `true` | allowed for this role |
| a condition | allowed when it holds |
| `only([...])` / `except([...])` | allowed, limited to these columns (update) |
| `{ when, columns }` | a condition **and** a column limit |

- `old.…` is the row before the write, `next.…` the row after. So one key, `when`, covers both;
  there is no separate `check`.
- `columns` may be a per-column map whose values are `true` or a condition: "a member may change
  `title` if they created the row, and `status` always".
- **Seniors keep juniors' rights.** A key grants to that role and every senior role. A senior with
  its own key gets the union.
- **The authority's own events skip `permissions`** (`.server` steps, CDC rows), as InstantDB's
  `admin?` and Jazz 2's `SYSTEM` do. "Only the server may insert" means leaving `insert` out.
  There is no `authority` key (EC §8.3).
- `any`/`all`/`not` combine anything, roles included. "Member but not admin" is
  `all(role("member"), not(role("admin")))`. A condition for every role is
  `all(cond, { …roles })`.

```ts
permissions: ({ role, account, old, next, claims, is, any, all, not, except, deny }) => ({
  read: any(
    role("admin"),                                  // role-based
    old.creatorId.equals(account),                  // row-based
    is("viewer"),                                   // relationship-based (§7)
    claims.department.equals(old.department),       // attribute-based (§6)
  ),
  insert: { member: next.creatorId.equals(account) },
  update: all(next.estimate.atMost(100), {          // a condition for every role, then per role
    admin:  except(["creatorId", "createdAt"]),
    member: { when: is("editor"), columns: { title: old.creatorId.equals(account), status: true } },
  }),
  delete: { admin: true, guest: old.creatorId.equals(account) },  // guest's right flows up to member and admin
}),
```

**Columns and claims are values**, like `account`, typed from the table and the partition (EC §8.2):

```ts
old.creatorId.equals(account)              // also .oneOf, .atMost, .atLeast, .lessThan, .greaterThan, .isNull
claims.plan.equals("pro")                  // a claim against a literal
claims.department.equals(old.department)   // a claim against a column
claims.projects.has(old.projectId)         // a list claim holds the row's value
claims.flags.includes("beta")              // a list claim holds a literal
```

### Why it's different

| | InstantDB | Triplit | Jazz 2 | syncmesh |
|---|---|---|---|---|
| Rule form | strings (CEL) | filter objects | TS builder → Rust `PolicyExpr` | TS builders → an AST (EC §8.1); no strings, no code at check time |
| Default | allow | open with no `permissions` key | deny | **deny** (EC §8.3) |
| Who evaluates | server | server | Core | **every peer** (advice), then the authority (final) (EC §8.4) |
| Before / after | `data` / `newData` | `update` / `postUpdate` | `whereOld` / `whereNew` | `old` / `next` in one `when` |

The big difference is the last two rows. Every other engine evaluates rules only on a server.
syncmesh rules run on every phone, so they must be **data** (an AST a phone can evaluate), they must
be **deterministic** (§4), and they **ship to devices and are not secrets**. Secrets go in `.server`
code (EC §8.3).

### Limits

- Rules read only `next`, the grant at the event's basis, `authority()`, and `old` on stable
  columns. No clock, no network (EC §8.3). §7 adds bounded relation checks.
- On the mesh, read rules work at **partition** granularity: every device holding a partition can
  read every replicated row in it. Table-level read limits require `replicate: "authority-only"`;
  row and column read limits are enforced only at the HTTP door (EC §8.6). §7 proposes changing
  this for rows.

---

## 6. Claims: small typed facts about the person

**Status: [engine-complete]** (EC §7.3, §23.1). It replaced the untyped `claims: JsonObject`.

### The problem

A grant is an issuer-signed certificate (EC §7.3):

```ts
{ account, device, partition, role, claims, issuedAt, validFor, issuer, mayIssue? }
```

`claims` was an untyped `JsonObject`. A rule comparing the caller's department with the row's had no
type to check against, the issuer could sign anything, and peers had nothing to validate.

### How others do it

| Engine | Where per-person facts come from | Citation |
|---|---|---|
| Triplit | JWT claims: `$role.*` (bound by role match patterns) and `$session.*` (all token claims) | triplit.md, `session.ts:55-71`, `db.ts:799-804` |
| Jazz 2 | extra JWT payload fields become `session.claims.<name>`; **claims derived from identity overwrite provider claims**, so a provider can't shadow identity | jazz.md, `policy_claims.rs:17-74`, `examples/auth-betterauth-chat/permissions.ts:9` |
| InstantDB | `auth` is the current `$users` row, with `auth.ref(...)` | instantdb.md, `cel.clj:441-488` |
| PowerSync | `auth.parameters()` reads the full JWT payload | powersync.md, `request_functions.ts:97-133` |
| Ditto | rules are minted per user by your webhook at login; `identityServiceMetadata` is signed and visible to every peer | ditto.md §4 |

In all of these the facts are a JWT payload or a database row, untyped, and read only by a server.

### How syncmesh does it [engine-complete]

Claims are **declared on the partition** with a Standard Schema:

```ts
import { ladder, partition } from "@syncmesh/schema";
import * as z from "zod";

export const workspace = partition("workspace", {
  roles: ladder("owner", "admin", "member", "guest"),
  claims: z.object({
    department: z.enum(["sales", "eng", "ops"]),
    plan: z.enum(["free", "pro"]),
  }),
});
```

- **Set** in `createGrantExchange`'s `memberships`, type-checked against the schema. Values come from
  Better Auth (the member row, the organization, `additionalFields`) or from the app's own database.
- **Validated by the issuer before it signs**, and by every peer on receipt.
- **Changed** by pushing a new grant plus a `_revocations` row naming the old one (the same path as
  a role change, EC §7.3).
- **Delegated grants carry a subset** of the parent's claims (EC §7.4 (c)).
- **Size cap, about 1 KiB**, because a grant travels on every link.
- **Not secret.** Every peer that checks the grant reads them.
- **Additive evolution**, like the rest of the schema.

```ts
export const grants = createGrantExchange({
  memberships: async ({ request }) => {
    const session = await auth.api.getSession({ headers: request.headers });
    const orgs = await auth.api.listOrganizations({ headers: request.headers });
    return Promise.all(orgs.map(async (org) => {
      const { members } = await auth.api.listMembers({
        headers: request.headers,
        query: { organizationId: org.id, filterField: "userId", filterValue: session.user.id },
      });
      const held = members[0].role.split(",");
      return {
        partition: workspace.of(org.id),
        role: workspace.roles.senior(held),
        claims: { department: members[0].department, plan: org.plan },   // type-checked against workspace.claims
      };
    }));
  },
  validFor: Temporal.Duration.from({ hours: 12 }),
});
```

(`member.department` and `org.plan` stand for wherever the app keeps those values, for example a
Better Auth `additionalFields` column.)

**Rule of thumb: which tool for which fact.**

| Fact | Use | Example |
|---|---|---|
| seniority | **role** | owner > admin > member > guest |
| small facts about the person | **claim** | department, plan |
| facts about the row | **row condition** | `old.creatorId.equals(account)` |
| who is connected to an object | **access set** built from relations (§7) | assignee, project member, shared with |

### Why it's different

A JWT claim is read by one server that just verified the token. A syncmesh claim is read by every
phone that receives the author's write, possibly weeks later, with no server in reach. So it must be
signed (it is: it rides in the grant), typed (so the issuer and every peer validate the same shape),
and small (it travels with the grant everywhere).

### Limits

- Not for secrets, and not for large lists. A list of every project a user belongs to is a relation
  (§7), not a claim.
- A claim change reaches peers when the new grant does. Until then a peer judges with the old grant
  (judged at the event's basis, EC §7.3).

---

## 7. Relationship-based access, asked from the object

**Status: [engine-complete]** (EC §8.7, §8.6 row subsets). It replaced EC §8.3's old "No graph
walks" rule. One refinement made while writing it in: column edges are versioned in the relation
index like every other edge, so a relation may start from a column that changes (`assigneeId`).

### The problem

"Who can view issue 42?" is rarely a role. It is "the assignee, anyone the issue was shared with,
and members of its project". Flattening that into grant claims doesn't scale (a claim list of every
project) and goes stale (a new share needs a new grant).

### The model to borrow [outside the dossiers]

The Zanzibar model (Google's paper; SpiceDB and OpenFGA implement it; the auth review summarises
OpenFGA/SpiceDB as "relation tuples plus `editor from parent`; CEL conditions … a central check
service", `research/2026-10-05-auth-permissions-review.md` §5):

- Facts are **tuples** `object#relation@subject`, e.g. `issue:42#assignee@user:bob`.
- A subject can be a **userset**: `issue:42#viewer@team:eng#member`.
- **Rewrite rules** compose permissions: `viewer = assignee + shared + project→member`.
- Three questions: **Check** ("can Bob view issue 42?"), **Expand** ("who can view issue 42?"),
  **ListObjects** ("which issues can Bob view?").
- **The question is asked from the object.** You start at issue 42 and walk its definition.

### How others do it

| Engine | Relationship checks | Citation |
|---|---|---|
| InstantDB | `data.ref("owner.id")` graph traversal inside CEL; missing refs fetched in a batch and the program re-run; server only | instantdb.md, `cel.clj:415-424, 679-726` |
| Jazz Classic | groups: `g.addMember(parentGroup, "inherit")`; `child.extend(parent, role)`; a write's role is taken from the group **at the author's own timestamp** | jazz.md, `group.ts:102-155, 1292-1361`, `C/permissions.ts:107` |
| Jazz 2 | `allowedTo.read("relation")` compiles to `Inherits{operation, via_column, max_depth}`; `gather` is recursive with `maxDepth`; `exists.where(...)` | jazz.md, `policy.rs:58-150`, `jt/permissions/index.ts:243-275, 2065-2093` |
| Zero | `relationships(...)` in the schema; `whereExists` and `related` in queries; read auth is your query function | zero.md, `schema.ts:149-171`, `query.ts:412-445` |
| Triplit | `exists(...)` sub-queries in permission filters, checked with **read** rules | triplit.md, `filters.ts:455-470`, `prepare-query.ts:395-408` |

All of these evaluate on a server, against the whole database.

### How syncmesh does it [engine-complete]

**Edges come from where they already live.** No duplicate tuple store for facts the app already
has:

| Edge source | Example |
|---|---|
| a column | `issue.projectId`, `issue.assigneeId` |
| a membership table | `projectMember(projectId, accountId, role)` |
| the system table `_relations(table, objectId, relation, subjectKind, subjectId, subjectRelation?)` | direct shares. It syncs like any row |

**Declared per table, in two keys** (EC §6, §8.7). `relations` says what a row points at, using
Drizzle's vocabulary and Drizzle's own column objects. `access` says who counts as a viewer or
editor, built from those relations and direct shares:

```ts
issue: drizzleTable(db.issue, {
  partition: workspace,
  relations: ({ one }) => ({
    project:  one(db.project, { from: db.issue.projectId }),     // `to` defaults to the primary key
    assignee: one(accounts,   { from: db.issue.assigneeId }),    // `accounts` comes from @syncmesh/schema
  }),
  access: ({ shared, any }) => ({
    viewer: any(shared({ grantedBy: "editor" }), "assignee", "project.members"),
    editor: any("assignee", "project.admins"),
  }),
}),
project: drizzleTable(db.project, {
  partition: workspace,
  relations: ({ many }) => ({
    members: many(accounts, { through: db.projectMember, from: db.projectMember.projectId, to: db.projectMember.accountId }),
    admins:  many(accounts, { through: db.projectMember, from: db.projectMember.projectId, to: db.projectMember.accountId,
                              where: { role: "admin" } }),
  }),
}),
folder: drizzleTable(db.folder, {
  partition: workspace,
  relations: ({ one }) => ({ parent: one(db.folder, { from: db.folder.parentId }) }),
  access: ({ shared, any, via }) => ({
    viewer: any(shared({ grantedBy: "viewer" }), via("parent", "viewer", { depth: 8 })),   // recursion is explicit and bounded
  }),
}),
```

- **Why not Drizzle's `defineRelations`:** it would put Drizzle's relational query builder in device
  bundles and type the whole schema at once. `drizzleTable` already reads Drizzle tables
  structurally, so `relations` does the same, on the drizzle-orm version the repo has.
- **Typing:** the first segment of `"project.members"` is typed from the entry's own `relations`;
  later segments live on another table's entry, so `syncSchema` checks them at startup.

`is("viewer")` uses an access set inside `permissions` (§5). Two APIs answer the Zanzibar questions:

```ts
await client.$access.check("issue", issueId, "viewer", account);   // Check
await client.$access.who("issue", issueId, "viewer");              // Expand
```

**The check algorithm.** Walk the definition from the object. Two indexes: forward
`(table, objectId, relation)` and reverse `(subject)`. Keep a visited set, a depth limit (default 8)
and a node budget.

**On Postgres,** relation definitions compile to SQL (`EXISTS` plus a recursive CTE) for the read policy (EC §8.6), for
server-filtered sync subsets, and for the authority's checks.

**Determinism.** Every peer checks relations **as of the event's basis checkpoint**. This is
Zanzibar's "zookie" idea **[outside the dossiers]**: a consistency token saying "evaluate at this
snapshot". Relation rows keep `(validFrom, validTo)` checkpoint versions, compacted once they are
older than `lease`. The authority checks at current state, and its verdict is final.

**Who sees edges.** You see the edges of objects you can read.

**Reads.**
- **Through the server:** the server keeps each device's visible set and sends move-outs when a row
  leaves it, as Zero's client view records do (zero.md, `cvr.ts`, refcounted rows) and as Electric's
  `move-in`/`move-out` events do (electric.md, `move_broadcast.ex:13-48`).
- **Phone to phone:** the sender sends a row only if the receiver can read it **both** at the
  sender's base **and** at the sender's current local state. This answers Zanzibar's "new enemy"
  problem **[outside the dossiers]**: someone just removed from a share must not receive the next
  edit because a peer is still behind.

### Why it's different

Everyone else asks "can this user see this?" on a server holding the whole graph. syncmesh asks it
on phones, offline, holding only some partitions. That forces four choices: edges from where they
already live (so nothing is duplicated), checks pinned to the basis (so peers agree), bounded depth
and budget (so a phone can't be made to walk forever), and an honest third answer, `unknown`, when a
phone lacks the facts.

### Non-goals

| Not doing | Instead |
|---|---|
| a global, cross-app graph | per-partition relations |
| unbounded recursion | depth default 8, a node budget; cycles in definitions are a startup error |
| a definite answer on an over-budget device | `unknown` advice, as Jazz 2's `canRead` returns `"unknown"` (jazz.md, `jt/runtime/db.ts:2419-2470`) |
| secret relationships | `replicate: "authority-only"` |
| instant effect on peers | the next checkpoint; the authority applies changes immediately |
| un-sending bytes already delivered | nothing. Jazz 2 makes the same choice (INV-RLS-6, **UNVERIFIED (spec-only)** in jazz.md §4) |
| arbitrary code in rules | the AST |
| conditional edges or caveats in v1 | later |
| a Leopard-style flattened group index **[outside the dossiers]** | later |

---

## 8. Rules are small, facts are big: proof-carrying writes

**Status: [engine-complete]** (EC §8.8, §13.1 `relations` root, §30.3 #1 and #3).

### The problem

Rules are kilobytes and ship everywhere. The facts they read can be huge. Take a Telegram channel
with millions of subscribers: a phone receiving a post can't hold the member list to check "is the
author an admin of this channel?" or "is the author banned?".

### How syncmesh does it [engine-complete]

**The writer carries the proof.** Grants already do this for roles: a receiver checks one issuer
signature, and needs no member list. The same idea extends to relations:

- The authority keeps a **sparse Merkle tree** of relation edges per partition.
- Each signed checkpoint includes the tree's **root**.
- The author attaches **inclusion proofs** for the edges its check used: about 24 hashes, about
  800 bytes, at 10 million members.
- A sparse Merkle tree also proves **absence**, so `not(is("banned"))` works.
- Proofs travel **beside** the signed core, like bodies under the commitments design
  (EC §30.3 #7), and are attached only when the receiver lacks the facts.
- Authors fetch proofs about themselves with grant refresh, cache them, and use them offline within
  `lease`. The authority keeps old roots for that window.
- **Fallback:** a check that can't be proven is `unknown`. The receiver stores it, relays it, and
  shows it as pending. The authority is final.
- **Security never depends on peer checks.** Peer checks are advice (EC §2 #11).
- Cross-partition relations become checkable, since any device can verify another partition's
  signed root.

A sketch of what travels (illustrative only; the wire format is not designed):

```ts
// beside the signed event core, only when the receiver lacks the facts
type Proofs = {
  root: CheckpointRef;                         // the signed checkpoint whose root the proof is against
  edges: { edge: RelationEdge; path: Hash[] }[];   // inclusion (or absence) proofs, ~24 hashes each
};
```

**Three tiers of a check:**

| Tier | What | How a receiver gets it |
|---|---|---|
| rules | the `permissions` AST | ships everywhere |
| facts about the author | role, claims, relations of the author | **carried**: the grant plus Merkle proofs |
| facts about the row | the stored row | **held**, or a row proof, or `unknown` |

**Prior art, as analogy only.** Certificate Transparency's inclusion proofs (already cited for
signing one root per tick, EC §30.3 #8). Capability tokens (UCAN, macaroons, biscuit) carry
authority with the request instead of looking it up **[outside the dossiers]**.

### Scale, by product shape

The member limits below are public product figures **[outside the dossiers]**, used only to size
the problem.

| Shape | Size | How syncmesh handles it | Problem |
|---|---|---|---|
| WhatsApp group | up to 1,024 members | a partition per group; membership = grants; small enough to replicate. WhatsApp clients already hold participant lists for Sender Keys **[outside the dossiers]** | none |
| Telegram supergroup | up to 200,000 members | posts verified by the attached grant; the member list is `authority-only` | **"partition held whole" means years of history on every phone.** It needs windowed subsets inside a partition (EC §30.3 #1) |
| Telegram channel | unlimited subscribers, few admins | writers hold admin grants; readers hold a read-only role, or no grant for a public channel; fan-out through the relay fleet (EC §30.3 #5) | reader grant issuance: an estimate of hundreds of signatures per second with the native signer (not measured) |
| Linear-style workspace | thousands of issues, tens to hundreds of people | relations replicated and checked locally | none |

### Issues this raises for us

1. **Partition-held-whole breaks first.** Windowed subsets are needed (EC §30.3 #1).
2. **LtHash can't produce inclusion proofs.** EC §30.3 #3 picks LtHash for state digests. So: LtHash
   for state digests, and a sparse Merkle tree only over relation edges.
3. **Proof freshness is bounded by `lease`.** A proof against an old root is good only within the
   window the authority keeps old roots.
4. **Huge-channel fan-out is a relay problem,** not a permissions one (EC §30.3 #5).

---

## 9. Scale findings

**Status: [engine-complete]** (EC §30). "The model holds at scale; today's code and three design
choices don't." The targets are a proposal; the repo states none.

### Proposed targets (EC §30.1)

| Dimension | Target |
|---|---|
| accepted writes per authority Postgres primary | 5–10k/s sustained |
| connected devices per relay node | 50k |
| device write → visible on a peer, same region | p99 < 250 ms |
| partition size | 1M rows / 1 GB |
| distinct authors per partition | 10k |
| a new phone joining a 1M-row partition | < 60 s, from a certified snapshot |

### Measured ceilings on `main` (EC §30.2)

| Ceiling | Evidence |
|---|---|
| join ≈ 761 events/s, cut off past 20 min, 1.87 GB log per device | `research/rfcs/0019-join-and-backfill.md:23-26` |
| ~7 ms per Ed25519 verify on Hermes; the native hook exists (`wire/src/identity.ts:57`) but only React Native installs it (`adapters/react-native/src/crypto.ts:111`) | `wire/src/signing.ts` |
| `applyChange` is quadratic in state; `encodeCbor` takes 3,125 µs at 256 KiB; `mergeCells` grows with columns. Three of four scale paths fail, and the bench isn't in CI | `bench/README.md:30-39` |

### Problems and fixes, worst first (EC §30.3)

| # | Problem | Fix |
|---|---|---|
| 1 | a partition is held whole, no subsets (`kernel/src/event.ts:27`) | whole-partition sync between mesh peers; **server-filtered subsets** for devices synced through the authority. "The biggest gap against Zero, Electric and PowerSync" |
| 2 | every commit upserts every author's cursor (`storage/src/state-store.ts`) | persist only changed cursors; toward the authority the cursor is "checkpoint `n` + what's above it" |
| 3 | digests rescan all state (`engine/src/digest.ts:58-66`); the current digest is forgeable with Wagner's k-sum attack | **LtHash**, updated in the write's own transaction |
| 4 | the authority writes one transaction at a time, twice per write (`storage/src/sql.ts:27-48`) | serialize per partition; group commit; skip the replay when no reads were captured |
| 5 | fleet fan-out over Postgres `NOTIFY` (8000-byte cap, `relay/src/postgres-fanout.ts:37-42`) | `NOTIFY` as a wake-up only; read by partition offset (Electric); keyset-paged catch-up; NATS / Redis Streams for 10+ nodes |
| 6 | the join path verifies every signature in JavaScript | native signer on the server; feed chains (one signature per run); joiners install a certified snapshot |
| 7 | data sits inside the signature (`wire/src/envelope.ts`) | **commitments** `H(changes)`, `H(input)`; bodies travel alongside; the input body goes only toward the authority |
| 8 | one signed checkpoint per partition per tick (100k partitions at 5 s = 20k signatures/s) | sign one root per tick over a Merkle tree of all partitions (Certificate Transparency) |
| 9 | the replay has no version handling | a procedure version in the core |
| 10 | smaller items | IVM past ~10k rows per table; kernel fixes; partitions as shard keys; OpenTelemetry metrics |

### The simple path (EC §30.4)

Most teams' clients talk only to their own server. On that profile, basis, lease, custody and
sealing never appear in the API; the cursor is the checkpoint offset; the authority's own events are
verified once per checkpoint; peer-to-peer transports are absent. "The mesh is opt-in, and turning it
on adds its concepts, not a different API."

---

## 10. Auth: Better Auth and grants

**Status: [engine-complete]** (EC §7.2-7.5), except typed claims (§6 above).

### The problem

A cookie proves who you are to one server. A phone receiving your write over Bluetooth has no
server to ask. It needs something it can verify alone.

### How others do it

| Engine | Credential | Who verifies | Better Auth | Device keys | Citation |
|---|---|---|---|---|---|
| Zero | an opaque token, forwarded to your `/mutate` and `/query` | your API server | legacy ztunes example: Better Auth `jwt()` + JWKS verify | none | zero.md §3, `fetch.ts:165-167`, ztunes `push.ts:56-61` |
| InstantDB | an opaque refresh token, verified once per socket; no expiry | the server; a revoked token stays valid for the socket's life (inferred) | none in-tree (**UNVERIFIED** / n/a) | none | instantdb.md §3, `session:154-196` |
| Triplit | a JWT; roles matched from claims; a static key, no JWKS fetch | the server, at socket open; on refresh the connection keeps the **old** token's claims | none (**UNVERIFIED** for Better Auth's JWT plugin) | none | triplit.md §3, `token.ts:49-127`, `hono.ts:387-420` |
| Jazz 2 | a JWT from any issuer, or a self-signed local-first Ed25519 JWT | Core, against JWKS; an account registry maps `(issuer, subject)` to an account | `connectBetterAuth` fetches Better Auth's `/token`, then `loginOrRegisterJWT` | rows are not signed per device | jazz.md §3, `better-auth.ts:38-46`, `account_registry.rs:15-21` |
| Jazz Classic | an account **is** a keypair; the server authenticates nothing | every reader checks signatures | **custodial escrow**: the account secret is sent in `x-jazz-auth`, encrypted with the Better Auth secret, and the plaintext secret is returned to the client | one key per account, shared by devices | jazz.md, `server.ts:131-149, 257-278` |

Jazz Classic is the counter-example: "whoever holds `BETTER_AUTH_SECRET` and the DB can recover every
user's signing and sealing keys" (jazz.md §3).

### How syncmesh does it [engine-complete]

**Better Auth stays the identity provider and never touches the data plane** (the Jazz 2 way,
EC §7.2). It answers "who is this human". The **issuer** answers "what may this device do in this
partition", by signing a grant.

**Keys** are made once, on the server:

```ts
// scripts/keys.ts — run once; private halves go to your secret manager (EC §7.2)
import { createIdentity, randomBytes } from "@syncmesh/wire";
const issuer    = createIdentity(randomBytes(32)).unwrap();   // signs grants
const authority = createIdentity(randomBytes(32)).unwrap();   // signs checkpoints and verdicts
console.log({ ISSUER_PEER: issuer.peerId, AUTHORITY_PEER: authority.peerId });
```

Devices hold only the public halves. The issues demo on `main` derives both keys from fixed seeds
inside the client bundle (`apps/issues/src/app/identity.ts:43,53`), so every install can rebuild the
private keys. Acceptable for a demo; **must never ship**.

**The grant exchange** is a procedure (`createGrantExchange({ memberships, validFor })`, shown in
§6; EC §7.2 lists what it checks and the Better Auth calls that were wrong in an earlier draft). The client's `betterAuth(...)` session provider calls it on session start and before
expiry with `{ device, nonce, sig }`; the server refuses a key that didn't sign its nonce. Membership
changes are **pushed** as grant frames; `client.$grants.refresh()` is the explicit pull. "A cookie
opens the HTTP door and nothing else. Peers only ever verify grants" (EC §7.2).

**Grant rules** (EC §7.3): verify before holding, relays included; keyed `(device, partition)`;
newest root grant wins and a delegate grant never supersedes a root grant; a re-issue comes with a
`_revocations` row; future-dated grants are parked; validity is judged at the event's basis, not
the receiver's clock. On the wire `issuedAt` is epoch seconds and `validFor` is seconds (18 → 8
bytes per grant); in memory they are `Temporal.Instant` and `Temporal.Duration`.

**Delegation** (EC §7.4). A child grant is valid only if all hold:

- (a) same `partition` as the parent;
- (b) `role` is in `mayIssue.roles` and no senior to the parent's role;
- (c) `claims` are a subset of the parent's;
- (d) expires no later than the parent;
- (e) carries no `mayIssue` of its own;
- (f) `account` is the parent's, or is backed by a `_links` row signed by that account's key.

Revoking a grant that carries `mayIssue` voids every grant whose chain contains it.

**Links** (EC §7.5). Every medium runs a signed X25519 handshake that signs the transcript over both
ephemeral keys (SIGMA), then intersects partitions by comparing salted hashes
`H(partition ‖ linkNonce)`, then exchanges grants **only for the intersection**. Sending grants first
would leak memberships.

### Why it's different

Everyone else verifies a token at a server. syncmesh turns a session into a signed, per-partition
certificate that any peer can verify with one public key and no network. That is what lets a phone
judge another phone's write on a Bluetooth link.

### Limits

- Issuer and authority key rotation isn't designed; only sealed content keys rotate today
  (EC §28 #9).
- Revocation reaches peers with the next checkpoint and is bounded by `lease` (EC §13.6).

---

## 11. Glossary

| Term | Meaning |
|---|---|
| **authority** | the one server whose public key is `trust.authority`. It judges every write and signs checkpoints (EC §9.8) |
| **issuer** | the key that signs root grants (often the same server) (EC §3) |
| **partition** | the unit of custody, held whole by a device: a workspace, a ward. Row identity is `(partition, table, key)` (EC §6) |
| **grant** | an issuer-signed certificate: this device may act as this role in this partition, until `issuedAt + validFor` (EC §7.3) |
| **claim** | a small, typed, signed fact about the person, carried in the grant (§6, agreed) |
| **relation / edge** | a link between an object and a subject: a column, a membership row, or a `_relations` share (§7, agreed) |
| **basis checkpoint** | the newest checkpoint an author held when writing. Grants, revocation, policy and relations are judged at it (EC §13.6) |
| **lease** | how long after its basis an event may still be accepted, in authority-up time (EC §13.6) |
| **base layer** | a device's state as of the last checkpoint, certified by its digest. Everything not yet judged sits above it (EC §13.2) |
| **verdict** | the authority's outcome for a write: `accepted`, `corrected` (its effects win), or `refused` (EC §9.5) |
| **advice vs final** | a peer's check is advice; only a covering checkpoint makes an outcome final (EC §2 #11) |
| **stable column** | a column no branch of the `update` rule can change; the only kind `old.…` may read (EC §8.3) |
| **contract** | a `procedure()` prefix: route, input, output, errors (EC §9.8) |
| **terminal** | `.client`, `.server` or `.handler`: says where code runs (EC §9.2) |
| **proof** | a Merkle inclusion or absence proof against a signed checkpoint root, carried by the writer (§8, agreed) |
| **`unknown`** | the advice a peer gives when it lacks the facts or the budget to decide; the authority decides (§7, §8, agreed) |

---

## 12. Decisions log

| Decided | Rejected | Why |
|---|---|---|
| scope comes from the input (the `<kind>Id` field) | a `scope: { kind, id }` object | the input already carries it (EC §9.5; D4 in EC §31 is still open on making it explicit) |
| `only` / `except` on `update`, with derived stable columns | `immutable: [...]` | one place says which columns can change; a second list could disagree (§4) |
| one `procedure()` chain with `.client` / `.server` / `.handler` | three server seats (`judge`, `watchdogs`, `hooks`) and a `handlers` map | a developer couldn't see what runs where (§3) |
| the prefix is the contract | a separate `@syncmesh/contract` package, `implement()`, `.serverOnly()` | `main`'s `procedure()` (3ccde96) already makes the prefix pure data (§3) |
| role-keyed objects | arrays of rules in `permissions` | readability (§5) |
| role-keyed objects | named grant objects | repetition (§5) |
| role-keyed as **shorthand inside** a full rule language | role-keyed alone | lost expressiveness: "member but not admin", "a condition for every role" (§5) |
| claims declared on the partition with a Standard Schema | untyped `claims: JsonObject` | issuer and peers must validate the same shape (§6) |
| relationships asked from the object (Zanzibar), with edges where they already live | flatten relationships into claims; no graph walks | claims go stale and don't scale; a duplicate tuple store drifts (§7) |
| facts proven by the writer | facts replicated to every reader | a phone can't hold a million-member list (§8) |
| `permissions` as the table option | `allow` | the block holds refusals (`deny("…")`) too (§5) |
| columns and claims as typed values: `old.creatorId.equals(account)`, `claims.department.equals(old.department)` | `old.eq("creatorId", account)`, `claim("department").eq("department")` | column names as strings read as nonsense and weren't typed (§5, §6) |
| the authority's own events skip `permissions` | an `authority()` builder and a reserved `authority` key | rules exist to limit clients; `.server` code is the app's own (§5) |
| `relations` (`one` / `many`, Drizzle-shaped) plus a separate `access` block | `column("projectId", "project")`, `rows(t, { object, subject })`; Drizzle's own `defineRelations` | Drizzle column objects are typed; `defineRelations` bundles the query builder and types the whole schema (§7) |

**Still open.** See EC §28 ("Still open (honest list)") and EC §31 ("Open decisions", D1–D5). They
are not restated here, because none of them is decided.

---

## 13. Things this file states that are not from the dossiers

For honesty, the claims below come from general knowledge or the design discussion, not from a
dossier or `engine-complete.md`:

- Postgres RLS `USING` / `WITH CHECK` and SQL `GRANT UPDATE (cols)` semantics, and "one database,
  one serial order" (§4). Jazz 2's mapping onto those clauses is from jazz.md.
- The Zanzibar model: tuples, usersets, rewrite rules, Check / Expand / ListObjects, zookies, the
  "new enemy" problem, Leopard (§7). OpenFGA and SpiceDB appear only in the auth review's summary
  table, not in a dossier.
- WhatsApp's 1,024-member groups and Sender Keys; Telegram's 200,000-member supergroups and
  unlimited channels (§8).
- UCAN, macaroons and biscuit (§8), mentioned only as analogies.
- "Hundreds of signatures per second with the native signer" for reader grant issuance (§8): an
  estimate from discussion, not measured.
- Firestore's rule language, evaluation order and default deny: the dossier marks all of them
  **UNVERIFIED** because the server is closed (§5).
