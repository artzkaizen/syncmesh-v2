---
id: api-gaps
title: The API coherence plan — what the comparison found, and what to build
status: plan
touches: [schema, procedures, client, react, storage, transport, relay, engine]
---

> Written 2026-09-22, out of a Zero / Ditto / syncmesh API comparison and the questions it
> raised. Every claim below was checked against the code on `t3code/identify-devtools-stack`,
> not against the book — `research/syncmesh-book.md`'s own audit (ch. 25, dated 2026-09-08) is
> stale in both directions, and §4 records where.

## 0 · What the comparison actually found

Zero and Ditto sit either side of us, and each one's API follows from what it believes:

| | Believes | So its API is |
| --- | --- | --- |
| Zero | Postgres is the truth; the client is a cache of server-computed query results | server-defined queries + mutators, replayed twice, rolled back on ack |
| Ditto | The mesh is the truth; there is no schema and no authority | DQL strings against a document store, subscriptions as the replication knob |
| syncmesh | The local **log** is the truth; every receiver re-verifies | typed procedures over a schema; writes become events; reads never pull |

The finding that matters: **every differentiator we have against both of them is the part
not yet built.** `coverage` is the word Zero cannot have and Ditto never thought of — it is
three states with no source id. Per-row sync state is something neither offers — the SQL is
built, the read surface is not. A write record that survives `kill -9` is what Zero replaces
with rollback and Ditto has nothing for — it is Phase 1 and unfinished.

What they have that we should want is short, and none of it is architecture:

- **Runtime transport control.** Ditto's `updateTransportConfig` applies mid-sync. Ours exists
  (`transports.add/remove/force`, `client/src/transports.ts:486-510`) — gap-audit №23's
  E24/E09 contradiction is resolved in code's favour and the audit is stale.
- **Deploy-order migration.** Zero has expand/contract plus `onUpdateNeeded`. We have no
  deploy order at all — a phone six versions behind is still a valid signer. §3.2.
- **A hot/cold knob.** Zero has `preload` + `ttl`. Ours is partition detach under a storage
  budget, and the sweep has no answer for what to shed. §1.3.

## 1 · What we settled about the model (the reasoning the plan rests on)

**A partition is the unit of custody** — "which slice of the world does this device hold?".
A filtered projection of a log does not fold to identical state, so holding a subset of a
partition you claim is a NEVER (book ch. 3). Every sizing question is answered with *finer
partitions, granted precisely* — never with a query filter. That is why Ditto needs query
subscriptions and we do not: Ditto has no partitions, so the query is their only knife.

**A grant is a signed relationship tuple** — `(device, partitions, role, claims)`, issued by
`trust.issuer`, expiring, revocable. It grants: *this device may author events in these named
instances, as this role, with these vouched claims, until this instant.* Not a login
(`$auth` is that); not row-level (it names `shop:lagos-01`, never rows).

**The authority never vetoes, because a fold-time veto is divergence.** Refusing an event
other peers already folded cannot be undone across a mesh — some of those peers are offline
for weeks. So authority gets three seats and no veto:

| Seat | When | Mechanism |
| --- | --- | --- |
| Gate | before an event exists | `.authority()` — nothing was written, so nothing is rolled back |
| Fold checks | as everyone folds | ladder `grant → device → revocation → grace → partition → schema → policy` (`engine/src/validate.ts:94`) — not a veto, because every peer computes the same verdict |
| Correct | after the fold | a new signed write carrying `reason`; wins by lww, original intent stays in history |

A **deterministic** refusal every peer makes identically is fine. A **judgment** refusal only
one node could make (it needs private data or a global view) applied after others folded is
the impossible one. Hence: *if the server must be able to say no, that operation is an
`.authority()` procedure.* Anything else gets a gate beforehand or a correction afterwards.

**A refusal at the fold is a failure state, not a feature.** It means the world changed
between write and fold — expiry, revocation, a policy change — and it fails badly: the
quarantining peer's cursor never rises past the parked event (`transport/src/holdback.ts`),
so the author's write reads `local` forever and is never told why (D26 watch-out). §3.4.

**`sealed` is end-to-end encrypted content.** A per-partition content key rides in the grant;
every carrier holds ciphertext. Buys operator-proof custody; costs *all* server-side
judgment for that scope — no Postgres fold, no watchdogs, **no corrections**. `.authority()`
calls still work, sealed to the service. Enforced at `client/src/handles.ts:69`.

**ABAC is the `allow` AST; ReBAC is grant issuance.** The AST is a full attribute evaluator
over exactly four inputs — event, grant, prior row, policy — which is why environment
attributes (time, IP) are excluded: a rule must evaluate identically on a phone Tuesday and
the server Thursday. "Only during shift hours" is grant expiry. Relationships are rows, and
whoever holds issuance rights flattens them into grants — the graph walk happens once, at
issuance, never at check time. Per-thing sharing: the thing becomes its own partition.

## 2 · Build these — decided, evidence in hand

### 2.1 Flat partitions: a kind is a value, not a position in a tree

**Why.** One kind's facts are spread across three top-level blocks today — it nests in
`partitions:`, its ladder is in `roles:`, its sealing is in `sealed: [...]` — and the place
named after it is `{}`. `apps/issues/src/schema.ts:82-98` is the proof.

**What nesting was for, and what it does.** D07-A decided *"a top-level kind gets its own
store per instance, a nested kind lives in its parent's"* — storage co-location, with D07's
own watch-out naming the axis: *partition (what the event belongs to) vs storage scope (which
file it lives in)*. **It was never implemented.** `storeName` builds the filename straight
from `kind:id` with no parent lookup (`storage/src/open-stores.ts`), so every kind
gets its own store, nested or not. `parentOf` drifted to exactly one consumer — `rolesFor`.
So `within:` today means "inherit the parent's role ladder" and nothing else, which no
decision ever asked for.

**Decision: kinds are flat.** The schema describes the data model; it must not describe file
layout. Role sharing is a value reference, which is what the tree was faking.

```ts
const workspace = partition("workspace", { roles: ladder("owner", "admin", "member", "guest") });
const embargo   = partition("embargo",   { sealed: true, roles: workspace.roles });
const billing   = partition("billing",   { roles: flat("auditor", "billing") });

syncSchema({
  tables: {
    issues:     drizzleTable(issues,     { partition: workspace, allow: ({ role }) => … }),
    disclosure: drizzleTable(disclosure, { partition: embargo,   allow: ({ owner }) => … }),
    rates:      drizzleTable(rates,      { partition: global }),   // reserved kinds ship as values
  },
});
```

```ts
interface Partition<N extends string = string, R extends string = never> {
  readonly name: N;
  readonly sealed: boolean;
  readonly roles: RoleSet<R>;        // ladder(...) | flat(...) — never a bare array
}
```

**Deletes:** `PartitionTree`, `Kinds<P>` with `Level2/3/4` and its **four-level depth cap**,
`Roles<P>`, `RoleNames<R>`, `parentOf`, `flatten`, `within`, `Manifest.partitions`,
`Manifest.roles`, `Manifest.sealed`, `sealedIn`, and both "unknown partition kind" panics.

**Keeps, derived, so downstream is untouched:** `Schema.kinds`, `.sealedKinds`, `.rolesFor` —
read by `engine/can.ts:49`, `engine/validate.ts:278`, `storage/rls.ts:236`,
`drizzle/read.ts:49`, `client/handles.ts:69`.

**Correctness win.** `allow` is typed `AllowFn<C, RoleNames<R>>` today, and `RoleNames` is the
union of *every role named anywhere in the manifest* (`schema/src/manifest.ts:41`) — so an
`embargo` table can write `role("guest")`, a workspace role, and it compiles, then silently
denies at runtime. With the partition as a value, `role()` types against that kind's own set.

**Add `flat()`.** The book requires two shapes — `ladder(...)` ordered, `flat(...)` unordered
— and *"the bare-array form does not exist: position must never be secret semantics."* Today
only `ladder` exists and it returns a bare `readonly string[]`, so nothing stops a raw array
whose order silently means seniority.

**New failure mode to guard.** Object keys made duplicate kind names impossible
(`manifest.ts:301`). Values do not: two modules can each declare `partition("ward")`.
`syncSchema` must panic on a duplicate name, and on two distinct values sharing one name.

**Call sites to migrate:** `apps/issues/src/schema.ts`, `apps/rounds-web`, `packages/cdc/src/__tests__/fixtures.ts`,
`packages/transport/src/transport-tests/peers.ts`, book ch. 6.

### 2.2 `ladder`'s doc comment is inverted, and it is security-relevant

`schema/src/manifest.ts:333-340` says **"weakest first"**. The implementation is the opposite:
`roleAtLeast` does `mine <= needed` against a ladder documented *"senior first"* in
`policy/src/evaluate.ts:14`, and `apps/issues` writes `ladder("owner", "admin", "member", "guest")`.
A developer trusting that comment inverts their ladder and hands `guest` everything.
One-line fix, no dependencies, do it first.

### 2.3 The store sweep is grant-driven — nesting's real job, done properly

**The live bug.** `detachScope` takes one scope, checks one ledger, forgets one file
(`storage/src/detach.ts:27-51`). Detach `org:acme` and every related scope survives as an
independent file with **nothing anywhere recording it belonged to that org** — not the key,
not the grant, not storage. Unreachable and unsweepable.

**The fix needs no tree.** The grant already lists exactly the partitions a device is entitled
to hold, is signed, replicated, and revocable. So:

```
candidates = open stores
           − reserved kinds (user, local — never granted, never swept)
           − scopes covered by a live grant
           − scopes with a grant request in flight
then per candidate: detachScope() already refuses while it holds unsent intent
```

Revocation propagates as data, so this works offline and needs no protocol change, no
`scopeOf` change, and no decision about whether a parent grant implies a child's.

**Gate it on §2.5.** The refusal must read *held* (signed receipt), not *delivered* (cursor
claim) — D28's whole point is that a false claim licenses deleting the only copy.

**The cost, accepted.** A device granted 500 scopes holds 500 files where nesting would have
merged them. That belongs to storage, not to the app's schema: `scopedStores` already opens
lazily and caches by scope (`open-stores.ts:290-297`), so capping open handles with an LRU is
one module's business and no app sees it.

### 2.4 A `query` handler must not be able to write

`context()` hands **the same `db`** to query and mutation handlers alike
(`orpc/src/api.ts:235`): `db: writing?.db ?? open.db`. So a `.query` handler has
`insert`/`update`/`delete` on it right now. D26's own watch-out called it and nothing was
done: *"a lazy descriptor that a hook may run, re-run, or never run is the worst possible
place for a side effect."*

The consequence is worse than a stray write: a query descriptor is re-run on every
invalidation, so a write inside one mints a **new event per re-run**.

**Both fences, because either alone is escapable.**

- **Type:** a query context's `db` is the read-only subset — `select`, `with`, joins — with the
  write verbs absent, so `db.insert` does not compile.
- **Runtime:** the object handed to a query handler has no write verbs; reaching one panics as
  a definition-time defect (D02), not a runtime error on a user's device.

`read` stays as it is — already the caller-scoped read surface.

### 2.5 Signed custody into the ledger (D28's client half)

D28 decided two tiers: a cursor ack makes a write **delivered**, a signed receipt with a live
incarnation makes it **held**, and only *held* licenses anything destructive. The signed path
is built and inert: `custody.vouch()` signs, `verifyReceipt` checks, `onReceipt` is plumbed
through `transport/src/transport.ts:414` — and **the client passes it nowhere**. The ledger is
fed from `engine.acks()`, i.e. cursor frames, i.e. claims (`client/src/operations.ts:161`).

> **Update 2026-11-09 (U17, U38, #44):** no longer inert. The client passes `onReceipt`,
> `onRefusal` and `onLineage` to every transport (`client/src/operations.ts`, `wireOperations`),
> the ledger keeps vouches per holder and incarnation, a relay room given `custody` signs its own
> receipts, and `detachScope` / the sweep gate on `soleCustody()`, the held tier. The text below is
> as it stood.

Work: pass `onReceipt` from the client's transport context into `operationStore`, write the
held tier, and make `unsettled()`'s copy say the weaker true thing — *"nobody has told me they
have this"* — until a quarantine report exists on the wire. `incarnation` is already a
`ReceiptRow` column (`storage/src/operation-store.ts:53`), so that half is done.

### 2.6 Coverage on reads

The book's read answer carries `local-only | partial | caught-up` with a **source** and a
**checkpoint**. The code has `Answered = "none" | "local" | "settled"`
(`react/src/answered.ts`) — no source, no checkpoint, and no `partial` at all.

The machinery exists: `transports.settled()` already awaits each source's `caughtUp()`
sequentially, nearest-first (`client/src/transports.ts:462-470`), and throws the per-source
result away into one `void` promise.

Work: record each source's completion and the engine's cursors at that moment; surface
`coverage()` + `onCoverage()` on the mesh and on `QueryCall`; add `coverage` to the hook's
result. **Additive** — `answered` stays exactly as D26 §6 specified, and `coverage` is the
richer fact beside it.

One deliberate behaviour change to note: with **no transports at all**, `caught-up` cannot
name a source, so coverage stays `local-only` forever. That is honest — nothing can ever fill
that query — and it is why `answered` must not be deleted: an offline-only app draws empty
states from `answered`, not from coverage.

### 2.7 Tagged errors at the wire boundary

`CallError = Error` (`orpc/src/api.ts:51`) flattens every tagged error at the one boundary
that matters, and the book names the disease by its owner: *"a stringly code map is Ditto's
design"*. Tags serialize as `{ _tag, ...fields }` and revive at the boundary, which deletes
`taggedCause()` and the `"PolicyDenied"` string match.

### 2.8 One noun: `db` is the caller's view, and `read` is deleted

`read(table)` is not a second database — it is a table source carrying a `WHERE`: the actor's
compiled `allow.read` rule plus the `_partition` pin (`drizzle/src/read.ts:43-59`). The
handler context offers both (`orpc/src/index.ts:62`, `api.ts:235`), and which one is safe
depends on the dialect:

| Where | `db.select().from(products)` returns |
| --- | --- |
| Server, Postgres, `rls: true` | the caller's view — the **database** enforces it, so `read()` is redundant |
| **Every device** (SQLite, no RLS) | **everything in the replica, unfiltered** |

`rls: true` is Postgres-only and opt-in (`client/src/boot.ts:126`,
`apps/issues/src/server/authority.ts:89`). So on a phone the read rules apply **only if the
developer remembers to call `read()`** — and the identical handler is safe on the server, so
no server-side test will ever catch the omission. Two nouns where one is silently unsafe is
not a surface, it is a footgun with a spare.

**Decision: `db` applies the caller's read scope on both dialects; `read` is deleted.** The
predicate already exists and is already compiled — `readPredicate` moves from something the
developer wraps a table in to something the handler's `db` does for them, which is what
Postgres already does via RLS. One noun, one meaning, same on every tier.

Three things that make this work rather than a deletion:

- **Every table reference, not just the first.** `read()` composes because each mention is
  wrapped by hand. Automatic substitution must cover `.from`, every join, subqueries and CTEs
  — this is where correctness slips, and it wants a test per shape.
- **`live()` reads the query's SQL text** to learn which tables invalidate it and whether a
  `syncOf` column was selected (`drizzle/src/live.ts:103,226`). Substitution rewrites that
  text; both detections must survive it.
- **The escape must be named.** A watchdog or a `systemProcedure` legitimately reads
  unfiltered. Today unfiltered is what you get by *forgetting*; after this it is something you
  have to write down — the correct direction, and the only one that survives review.

Composes with §2.4 rather than replacing it: §2.4 subtracts the **write** verbs from a query
handler's `db`, §2.8 makes the **read** side honest on every dialect. After both, a query
handler holds exactly one object that can only read, and only what the caller may read.

## 3 · Decide before building

### 3.1 One constructor
`createMesh` (`client/src/index.ts:38`) and `createClient` (`orpc/src/client.ts`) both exist and
both have callers. `createMesh`'s non-test callers are `orpc/src/client.ts`, `chaos`, `bench`,
`tooling/verify-node-consumer` and the embedded example; no app calls it
(`apps/issues/src/app/devtools.tsx` and `packages/devtools` use `createMeshSource` /
`createMeshControls`, not `createMesh`). The book's cut list says one. Mechanical but wide; needs a sequencing call.

**Decided as D47 B (2026-11-08):** `createClient` is the one public constructor; `createMesh`
moves to `@syncmesh/client/internal`. Built in #28 (see D47's Built note).

### 3.2 Schema evolution across a mixed-version fleet
Zero's answer is deploy order; ours cannot be, because there is no order — a phone six versions
behind is a valid signer. D13's additive rule and the `unknown-table` park are the floor we
already have (`engine/src/quarantine.ts`); gap-audit №20 says correction mismatch across
versions has no mitigation. This is the axis where we are behind the weaker system.

**Drafted as `plan/decisions/D31.md` (2026-09-22); decided C on 2026-11-08; built in #29**
(its "Built" section names where it departs; G18 digests and the policy-interpreter fallback stay
open).
Recommends C: expand/contract as an operator rule with three pieces of tooling (the additive
lint D13 asked for and nobody built; a monotone `schemaVersion` in the manifest stamped on
events under a new core key and at index 5 of the cursors frame (after D46's floor at 4), additive like `ahead`; a fleet
reading "oldest schema still writing" off `engine.acksAt` via `$inspect`), plus a `retired`
table/column state — declared, write-refused locally, still folded — so contraction never sends
old writers' events into quarantine. Rejects an admission floor (B) as a refusal of legitimate
offline work and per-partition epochs (D) because the build, not the partition, is what varies.
Two "now" fixes fall out: split `unknown-table` from the retired-table case that today shares its
128-slot bucket, and pin D15's compaction floor for every peer.

**A doc-rot finding on the way (other agent's file, not touched):** `engine/src/authority.ts:96-98`
says an older build's schema check *refuses* a row carrying an undeclared column;
`engine/src/columns.ts:28-35` implements D13's additive rule as *dropping* the cell from the
check. `columns.ts` is the implementation, so the `authority.ts` comment is the stale one.

### 3.3 Sealing has no interaction with anything, now that kinds are flat — **resolved**
Sealing is per kind, full stop: `partition(name, { sealed: true })`, read as `Schema.sealedKinds`
and enforced at `client/handles.ts:69`. There is no parent for it to inherit from or leak into,
so the question §2.1 raised no longer has an object.

### 3.4 A quarantine report on the wire — **built (2026-11-07); through a relay too (2026-11-08)**
The hole behind §1's "failure state": a refused write is indistinguishable from an unsynced one,
forever, to its author. Closing it is protocol work and wants its own decision. Until then every
surface that reports custody must say the weaker true thing (§2.5).

**Drafted as `plan/decisions/D32.md` (2026-09-22, `status: draft`) — awaiting a decision.**
Recommends C: a signed `RefusalReceipt { v, refuser, author, seq, reason, verdict, issuedAt }`
mirroring `CustodyReceipt` — `[core, sig]`, verified against the named refuser, kept only for the
author's own writes — on additive frame kind 9, sent where `custody.vouch` runs and re-sent on
each cursor exchange while parked, landing in a fourth ledger table `refusals`, superseded by a
later `CustodyReceipt` from the same holder covering the seq (no retraction frame). Surfaces as a
`refusals?` field beside `correction?` — a separate axis, no fourth `SyncState` — under
`$operations`. Information only: it cannot un-fold anything and nothing may gate on it; tag only,
no free text; weighted by refuser identity, never by count. Rejects an unsigned frame (B) because
relays forward unread bytes, and authority-only correction (D) as the whole answer because a
refused event never folded on the refuser and sealed partitions have no corrections.

**Built 2026-11-07, as decided (D32-C).** `RefusalReceipt` and `issueRefusal`/`verifyRefusal`
beside the custody receipt in `wire/src/receipt.ts` (core keys `0 v · 1 refuser · 2 author · 3 seq
· 4 reason · 5 verdict · 6 issuedAt`; a verdict must be a tag, `^[A-Z][A-Za-z0-9]{0,63}$`, so a
sentence is a panic to issue and malformed to receive), frozen in `conformance/refusal-vectors.json`
and as the tag-9 case of `frame-vectors.json`, mirrored in `crates/syncmesh-core/src/refusal.rs`.
`QuarantineReason` now lives in `@syncmesh/wire` and the engine re-exports it. The bridge signs
one per event a batch parked, and repeats the author's still-parked ones on every cursor exchange
with that author (`transport/src/custody.ts` `refuse`/`repeat`); arrivals about anyone else's
write are dropped. The ledger's fourth table `refusals (peer, seq, refuser, reason, verdict,
at_ms)` is replaced per refuser, skipped once that refuser has signed custody, and deleted by a
later vouch from the same holder covering the seq. Read as `OperationsView.refusals(peer, seq)`
(not `refusalsOf` — the naming skill) and as `OperationRow.refusals?: { by, reason, verdict }[]`,
mirrored across the browser port. `unknown-table`/`unknown-kind` are kept as the reason, and the
`unsettled()` copy says *on an older build*, never *refused*, for them. Nothing gates on it.
**Built 2026-11-08 (U17):** a relay room carries both — a receipt as the session frame it is, a
refusal under the relay's own control tag 22 (session tag 9 is the relay's `hello`) — from the
device that signed it to the author it names and nobody else, with no version bump (additive, D14).
React renders `refused-by` (`refusedBy`, `useRefusedBy`; `plan/react-api.md` G12). See D32's
"Built: the relay half".

### 3.5 Delete-resurrection — **proven for every peer past the floor; two findings**
`transport/src/__tests__/resurrection.test.ts`: three peers over real bridged links, x folds a row
and goes dark, b deletes it, b and c compact past the delete so it is in no log, x comes back.
Every peer past the floor never shows the row again — through the rejoin session, a forced re-fold
of x's whole log, and a forced row repair, with the digest byte-identical — and x rejoins from
state *on request* (`requestSnapshot()`: row hidden, cursor past the compacted run, delta-sync
resumes). Lives in transport rather than chaos because chaos stamps acks with the wall clock and
keeps a relay log that would hand x the delete anyway. Two things it found are items now:

### 3.6 A returning device does not rejoin from state on its own
The `test.todo` in that file: with no manual step, x keeps the row, its cursor for b stays 0,
and nothing device-to-device asks for a snapshot. The cursors frame carries no floor
(`transport/src/outbound.ts` `cursorsAfter`), `divergenceAgainst` declines because x's coverage
is below the floor, the holdback buffers b's tail forever, `join.ts`'s `joinIfEmpty` fires only
on empty coverage, and `$recovery.rebuild` is manual and refuses by default while the device has
pending writes — which a device that wrote while dark will have. Only the relay knows floors
(`relay/src/retention.ts`). RFC-0015 §3 and D15 say the peer "rejoins from state"; nothing
peer-to-peer does it. This is D31's "pin D15's compaction floor for every peer", now with a
red test naming the exact observed state. Needs a floor on the wire — a decision.

**Decided as D46 A (2026-11-08):** the floor goes at index 4 of the cursors frame and the device below it
asks for state, adopting unvouched coverage only up to the claimed floor and only with no `trust`. A snapshot
manifest nobody asked for installs nothing; today one does, which is gaps U20. Not built yet.

**Built in #26 (2026-11-08).** With `trust` set the device asks on its own and adopts what the
issuer vouched for; with no `trust` it raises a `$recovery` issue and asks only once the app
accepts it (`$recovery.acceptState`), the default decided 2026-11-08. The `test.todo` is a passing
test; U20 is closed. A device that joined from state sends the coverage it holds no log for as
its floor too, so a peer behind it is told to ask rather than stalling one hop on.

### 3.7 Dedup below the compaction floor
`receiveBatch` of x's old insert on b reports `folded: 1, skipped: 0` and b's log regains the
event *below its floor*: `admit.ts` dedups by `store.has(event.id)`, which a compacted store
cannot answer. State stays correct only because `mergeRecord` is a max-join. Unreachable on the
wire today (`eventsSince` sends only above the receiver's cursor), reachable through a relay hop
or a peer with regressed cursors. The resurrection tests assert the observable guarantee, so a
dedup fix will not break them.

**Built (gaps U1, 2026-11-08; decided 2026-11-08, Jace delegated the call).** `admit` asks
`EventStore.compacted(event)` for an event at or below its author's compaction floor that the log
does not hold, and skips one compaction took. "Took" is exact, not the floor alone: a run below the
floor the log never held (withheld, scoped out, or evicted by a purge) is still taken when it
arrives. The SQL log reads that off its gap table, which compaction no longer prunes below the
floor; the memory and `localStorage` stores keep the same runs (`createFloorHoles`).

Where it departs: compaction no longer bounds the gap state. A run below the floor the log never
held is kept until an event in it arrives, and adjacent runs merge, but nothing else removes one.
On a device that is sent only some partitions (D23, D40), every run of an author's events in
partitions it is never sent becomes a permanent gap row (SQL) or hole (memory, `localStorage`'s
`<name>.below`, which is rewritten whole on every write that moves it), so this state grows with
the number of such runs in the history, even though compaction removes the events. Kept on purpose
(decided 2026-11-08, Jace delegated the call): the runs are what tells "withheld" from "compacted"
when a widened grant re-pages that history, and pruning them reintroduces the re-admit U1 closes.
Bounding it needs a rule for which partitions a device can never be granted, which no layer here
knows. A log compacted by a build from before this change has already pruned those rows, so an
event withheld or evicted below that older floor reads as compacted (pre-release logs only).

## 4 · Verified *not* gaps — do not re-do these

The book's ch. 25 audit is two weeks stale in this direction:

| Claimed missing | Actually |
| --- | --- |
| `syncOf` / `operationOf` | **Built** — `storage/src/{syncOfSql,operationOfSql}`, row-sync table kept in step by the projection, exported from `drizzle/src/sync-of.ts:26` |
| `Write.waitFor` / milestones | **Deliberately deleted** by D27; `write.test.ts:123` pins `"waitFor" in write === false`. Not a gap — a decision |
| `incarnation` on receipts | **Built** — `storage/src/operation-store.ts:53` |
| `.authority()` terminal | **Built** — `orpc/src/procedures.ts:112-120`, with a real body in `apps/issues/src/authority.ts` |
| `transports.add/remove` | **Built**, plus `force`/`release` for diagnostics — resolves gap-audit №23 |

## 5 · Order

1. **§2.2** — the inverted `ladder` comment. One line, security-relevant, no dependencies.
2. **§2.4** — read-only `db` in query handlers. Small, closes a documented hole, no protocol.
2b. **§2.8** — `db` becomes the caller's view, `read` deleted. Same seam as §2.4, and it closes
   a silent read leak on every device; do the two together so the context changes once.
3. **§2.1** — flat partitions + all call sites. The big coherent one; everything else is easier after.
4. **§2.6** — coverage on reads. The differentiator, and the machinery is already there.
5. **§2.5** — signed custody, then **§2.3** the grant-driven sweep, which depends on it.
6. **§2.7** — tagged wire errors.
7. **§3** decisions, then §3.5's chaos scenario.

## 6 · Status — 2026-09-22

Another agent is working the same tree (D28 signed custody: `client/operations.ts`,
`storage/operation-store.ts`, `adapters/browser/ledger.ts`, plus the `lan()` adapter). Items
below are marked against that.

| Item | State |
| --- | --- |
| §2.2 `ladder` direction | **done** — comment corrected to *senior first*, and `roleAtLeast`'s direction pinned by three tests in `policy/src/__tests__/evaluate.test.ts` so it cannot rot again |
| §2.4 read-only query `db` | **done** — `QueryContext` / `MutationContext` split in `orpc/src/procedures.ts`; `reading()` in `api.ts` hands a query body a `db` with no write verbs, in the type *and* on the object |
| §2.8 one noun | **done** — `scopeReads` (`drizzle/src/scoped.ts`) substitutes every table in `from`/joins with the caller's scoped source; `read` is gone from the handler context and all `apps/issues` handlers |
| §2.1 flat partitions | **done** — value form, `flat()`, per-kind `role()` narrowing on `drizzleTable`, and the tree form deleted (`syncSchema<C, PC>`, `MeshSchema.kinds`, zero occurrences of the old symbols) |
| §2.5 signed custody | **owned by the other agent** (D28); not touched |
| §2.3 grant-driven sweep | **done** — `createSweep` on `mesh.recovery.stores`; refusals reported, never bypassed; `detachScope` stayed on the cursor tier until the relay frame (D28); since #44 (U38) it gates on `soleCustody()` |
| §2.6 coverage on reads | **done** — `local-only \| partial \| caught-up` with source + checkpoint, mesh → `QueryCall` → `useLiveQuery` |
| §2.7 tagged wire errors | **done** — smaller than written: the wire half already existed |

**§2.1, precisely.** `partition()`, `isPartition`, `RolesOf` and the `global`/`user`/`local`
values live in the new `schema/src/partition.ts`; `syncSchema` derives kinds, `sealedKinds` and
`rolesFor` from what the tables and presence topics reference, panics on a duplicate kind name
(the failure object keys made impossible), and holds the two `allow` guards — a declared kind
needs a rule, a reserved kind refuses one. `presence.ts` came out of `manifest.ts` in the same
pass to stay under the line cap.

Migrated to the value form: `apps/issues/src/schema.ts` (including the sealed `embargo`, which
now states the ladder it used to inherit invisibly), `examples/src/notes.ts`,
`examples/src/rounds/schema.ts`, `chaos/src/schema.ts`.

**Second pass, 2026-09-22 (four parallel sub-agents, each verified by me afterwards).**
Fixtures migrated to the value form in `engine`, `drizzle`, `storage`, `orpc`, `react`, `relay`,
`transport`, `cdc`, `devtools`, `adapters/cloudflare-do` — 27 files, no assertion on a tree
shape existed anywhere, so none needed rewriting. **`flat()` shipped**: `RoleSet =
{ names, ordered }` lives in `@syncmesh/policy` (the lowest package that needs it — `roleAtLeast`
and `PolicyContext` branch on `ordered`; a flat set passes only on exact match), `ladder()` and
`flat()` are the two builders in `schema/src/partition.ts` and panic on a duplicate name,
`Schema.rolesFor` returns the set with its ordering, and every consumer follows —
`engine/validate.ts` (`policyContext`), `storage/rls.ts` (flat compiles to `COALESCE(role =
'name', FALSE)`, a ladder to the existing `array_position`), `storage/read-filter.ts`
(`compileRead`), `drizzle/read.ts`; a bare array under the tree form reads as an ordered ladder.
New `storage/src/__tests__/rls.test.ts` pins the three DDL shapes. Docs: book ch. 6 and 23
examples, the ch. 15 role-set example, a dated re-audit in ch. 25, the cut-list note in ch. 26,
`plan/use-cases.md`, `api-friction.md` №6 closed.

**Deliberately staged, not forgotten:**

- The tree form still works, and after the third pass nothing we own uses it: 20 more fixtures
  (`client/__tests__` ×18, `schema/__tests__/{bind,from-drizzle}`) migrated, verified against the
  client suite's failure set rather than its counts — the suite flaps run to run (149–158 pass)
  because the same `stateOf` tests flip between a counted failure and "unhandled error between
  tests"; what is stable is that **every** error message is `stateOf is not a function` and the
  failing names stay inside one 13-name set, before and after. Still on the tree form:
  `schema/__tests__/manifest.test.ts` (deliberate — it pins the tree behaviour until the deletion
  pass), `devtools/__tests__/readable-mesh.ts` (a stub typed against `MeshSchema.partitions:
  PartitionTree` in `client/surface.ts`, which the other agent holds and which is now always `{}`
  under the value form — `kinds` is the natural replacement, for the deletion pass), and five
  files the other agent holds (`bench/browser-mesh.ts`, `adapters/browser/__tests__/origin-mesh.ts`,
  `orpc/__tests__/write.test.ts`, `client/__tests__/operations.test.ts`,
  `react/__tests__/api-live.test.ts`). Originally ~60 test fixtures used it.
- Two assertion rewrites worth knowing: `client/__tests__/surface.test.ts` gained a `memos` table
  on the sealed `team` kind, because under the value form a kind exists only by reference, and its
  `Object.keys(mesh.schema.partitions)` check now derives kinds from `entries`;
  `schema/__tests__/bind.test.ts` lost its `@ts-expect-error role("nope")` check because the
  raw-object form widened `role()` to `string` — the guarantee is being re-homed on `drizzleTable`,
  where a function can infer the referenced kind's ladder (in flight). That is a deviation from the
  "all call sites, one spelling" call — taken because five of the files the removal touches are
  in the other agent's working set right now, and a 70-file generic-signature change racing
  another agent produces a tree neither of us can untangle. The removal is one mechanical pass
  once `client/*` is quiet.
- **Per-kind role narrowing — done, on `drizzleTable`.** A mapped type cannot see one entry's
  partition (a second `TableEntry` arm was tried and withdrawn: every `allow: ({ role }) => …`
  went `any`), but a function can infer. `drizzleTable` is now three overloads
  (`schema/src/from-drizzle.ts`, types in `drizzle-options.ts`): a reserved kind takes no
  `allow`; `partition: Partition<N, R>` types `allow` as `AllowFn<C, R>`, so `role()` accepts
  exactly that kind's names and a kind with no roles has no `role()` to call; the plain form is
  unchanged. `R` is inferred from `roles: RoleSet<R>` in the context-insensitive pass, before the
  arrow is typed — and **overload order is load-bearing**: the all-optional plain form must come
  after the kind form or TS fixes `({ role })` to `any` before rejecting the literal (recorded in
  the source). Six `@ts-expect-error` directives in `from-drizzle.test.ts` pin the negatives,
  including the `role("nope")` check the raw-object form lost. The tree-form string does not get
  an overload: inside `drizzleTable` the manifest's `roles` block is invisible, so the spread form
  is the only sound spelling there, and it still compiles.

**§2.7, precisely.** Two of the three things the book's cut list asks for were already true:
`taggedCause()` no longer exists anywhere, and the wire already carries `{ _tag, message,
...fields }` and revives declared classes with `ForeignTagged` for a tag outside the catalog
(`wireError` / `createTaggedCatalog` in `http.ts`). What was still flattened was *nearer than the
wire* — five places minting a bare `new Error(message)`. Those are now tagged, in the new
`orpc/src/errors.ts`: `InputInvalid`, `SchemaNotSynchronous`, `NothingWritten`,
`AuthorityUnreachable`, `NoBodyBound`. `validate` moved to its own module in the same pass (line
cap).

`NothingWritten` is `research/api-friction.md`'s **sixth finding**, closed: an idempotent
mutation's second tap used to return `Err("mutation wrote nothing: no event to report")`, so a
caller could not tell *already done* from *failed*. It is now a tag carrying the procedure's
path, pinned by a test that taps an `onConflictDoNothing` mutation twice.

`CallError` stays `Error` at the top, deliberately — a handler may throw a class this package has
never heard of, and narrowing the channel would be a lie about what can arrive.

**§2.6, precisely.** `createReadCoverage` (`client/src/read-coverage.ts`) arms every medium
once — `whenReady().then(caughtUp)` — and keeps the moment and this device's cursors under its
name when it completes. The reading is derived, never stored: `local-only` while nothing has
answered, `caught-up` once every medium in the *current* set has, `partial` between, naming the
**furthest** completed source because its checkpoint is the one the rows are good to. A medium
added mid-life drops the reading to `partial` until it speaks; one that never comes up is one
that has not answered, not a crash. With no transports it is `local-only` forever — `caught-up`
cannot name a source that does not exist — which is why `answered` stays beside it for the
offline-only empty state. Plumbed as `Mesh.coverage`, `ApiMesh.coverage`,
`QueryCall.coverage()`/`onCoverage()` (deferred until the mesh opens, like `settled`), and
`coverage` on both hooks — `useLiveQuery` through a second `useSyncExternalStore`, `useQuery`
forwarding it beside `answered`. `useQuery`'s own doc had rejected a coverage union *as a fourth
readiness state*; that argument stands and `answered` remains the only progression a screen
walks. This is the other fact beside it, with a source's name on it. Pinned at the hook boundary:
a fake call walks `local-only → partial@nearby → caught-up@internet`, an unchanged reading is not
a render, and a call carrying no coverage reads `local-only`.

Two lessons from landing it. The first cut returned a fresh object from `get()` on every call
and React looped with *Maximum update depth exceeded* — `useSyncExternalStore` compares
snapshots by reference; the reading now keeps its identity until the fact moves. And making
`coverage` a **required** member of `ApiMesh` broke `adapters/browser/src/client.ts:299`, the
port-backed mesh that satisfies `ApiMesh` structurally and had nothing to forward yet — a
regression of mine in a file the other agent holds, caught by a sub-agent's typecheck. It is
optional now: a surface that cannot say reads `local-only`, and the adapter compiles. And the
same identity bug bit a second time, in the one place tests could not reach: that port-backed
mesh has no `coverage`, so `QueryCall.coverage()` fell into `?? { kind: "local-only" }` — a
fresh object per `getSnapshot` — and the browser app looped ("Maximum update depth exceeded")
while every test mesh, which *has* coverage, stayed green. `LOCAL_ONLY` is now declared once in
`@syncmesh/client` and used by the tracker, orpc's fallback and the react hook; an orpc test pins
`call.coverage()` to the same reference on a mesh without coverage; `adapters/browser` 43/43;
`apps/issues` verified rendering in the browser (`document.readyState` complete, no error
overlay, 120 seeded issues on screen).

**Third pass, 2026-09-22 (three parallel sub-agents, disjoint files, each verified by me).**
The tree form is deleted (`efc263d`): `syncSchema<C, PC>`, no `PartitionTree`/`Kinds`/`Roles`/
`parentOf`, `MeshSchema.kinds`, the last six fixtures migrated, zero occurrences of the old
symbols, 0 type errors tree-wide. The grant-driven sweep is built and wired (`0c0d45c`): nine
tests on a real mesh over a set of files. The resurrection proof is in (`7751464`): two passing,
one honest `test.todo` — §3.5–3.7 above.

**Verified after the second pass:** 688 green across `policy` 16, `schema` 55, `storage` 72,
`drizzle` 48, `orpc` 36, `react` 25, `relay` 133, `devtools` 159, `adapters/cloudflare-do` 29,
`adapters/postgres` 36, `apps/issues` 75, `examples` 4. `engine` 60 / `transport` 42 / `cdc` 1
red — all of them `stateOf is not a function` (60/60, 42/42, 1/1), the other agent's
`engine.ts:298` passing `{ getState, mergeInto, persist, notify }` where `digest.ts:141`,
`writes.ts:102` and `snapshot.ts:135` still destructure `stateOf`. Boundary check: every file
modified outside the sub-agents' allowed sets is on the other agent's known list.

**Verified, first pass:** 496 tests green across `schema` (53), `policy` (14), `drizzle` (48), `engine`
(240), `orpc` (36), `react` (25), `apps/issues` (75) and the coverage unit (5); `vp lint` clean
on every file touched. `packages/client`'s full suite currently shows 11 failures, every one
`TypeError: stateOf is not a function` inside `engine/dist` `digest` — the other agent's engine
refactor (`InstallDeps.stateOf`, `engine.ts:296-313` does not typecheck at the moment), reached
through a stale dist; none touch coverage.
The only type errors in the tree are in `adapters/lan-node/src/index.ts` and
`packages/relay/src/blob-cap.ts` — both the other agent's, both pre-existing to this work.

**The `chaos` smoke — fixed, and the earlier attribution was wrong.** It spawns
`run.ts --devices 4 --ticks 8` and timed out; I had named `relay/src/blob-cap.ts` as the prime
suspect. The other agent's stalled engine refactor was real but unrelated — it was finished here
(`stateOf` → `getState` in `digest.ts`, `snapshot.ts`, `writes.ts`, matching what `engine.ts`
already passed; engine 240/240, client 170/0, transport 146/0, cdc 17/0), `blob-cap.ts` now
forwards the `origin`/`irreplaceable` members its `BlobStore` grew, and the stale
`authority.ts:96-98` comment now says what `columns.ts` does — and the smoke *still* hung.

The real cause, bisected with throwaway probes (each instrumented file restored byte-for-byte
from `HEAD`): `createWorld` returns in 0.1 s; the hang begins the instant a **third BLE radio**
is on the air, relay or not; it is **microtask starvation**, not a spin — promise continuations
run, no timer ever fires; `air.setLoss(1)` ends it in half a second, so it is a frame ping-pong
over the air; the air tally showed ~600 identical 137-byte packets a second, all from the one
device linked to both others; the bridge's outbound `deliver` was never reached; and a stack at
the 500th send read `link.send ← supersede ← accept`. `transport/src/session.ts`'s `supersede`
answered a proven peer's fresh hello by minting a fresh secret and **sending a fresh hello back**
— right when the far side has restarted and its new session takes ours as the opening hello,
but when the far side is *also* established the answer is indistinguishable from a new offer,
and it answers that too, forever, with no timer in the path. Two radios never reach it (only a
central dials); with three, two devices dial each other and the BLE transport folds both
connections into one link by hint, so the second connection's hello lands on a proven session.

The fix is one discriminator the session lacked — *has the peer ever used the hello I currently
offer?* A frame unsealed under the current keys sets `confirmed`; minting clears it. `confirmed`
→ a fresh hello is a restart: mint and send, as before. Not confirmed → our hello is still in
flight and theirs is the **answer** to it: agree under what we already offered and send nothing,
so the exchange ends. Two tests on the stub harness pin both branches (`session.test.ts`, "two
live sessions that re-key each other converge"); the smoke passes; this bug predates today — the
4-device smoke was simply the first thing to put three radios on one air.

Still red anywhere: nothing. The 11 type errors `apps/issues`'s tsconfig reported in
`adapters/lan-node/src/index.ts` were `node:net` **unresolved** from that program — `@types/node`
is not hoisted at the root and the app did not declare it, so `net.createServer()` fell back to
bun-types' ambient `Server`, which has no `.on`. Under the `@syncmesh/source` condition an app
compiles lan-node's *source*, so it needs lan-node's type dependency exactly as lan-node declares
it: `@types/node` (catalog) added to `apps/issues` devDependencies. Present since the session's
first typecheck; fixed 2026-09-22.

The last 55 type errors in the tree (`adapters/cloudflare-do` 7, `apps/rounds-web` 19,
`examples` 29) were one cause: `drizzle-orm` was not in the catalog. Eleven packages pinned
`"latest"`, `packages/schema` pinned `0.45.2` exactly, `rounds-web` `^0.45.2`, so 0.45.2 and
0.45.3 coexisted in the store and a table typed by one copy was not assignable to the other's
`SQLiteTable` — the private `shouldInlineParams` declared twice — with every "property does not
exist on `{ [x: string]: never } | …`" error downstream of the same mismatch. Fixed the way the
repo already handles shared pins: `"drizzle-orm": "^0.45.3"` in the root catalog, every
dependency and devDependency at `"catalog:"`, peer ranges untouched. One resolved version, **0
type errors across all 33 projects**, and the suites most exposed to the bump green: `schema`
59, `drizzle` 48, `orpc` 36, `issues` 75, `examples` 4, `cloudflare-do` 29.

The last red suite, `adapters/sqlite-expo` (10 pass / 26 fail), was its **test fake**, not the
adapter. Since `6719eaf` a store opens only over a connection with the log attached as
`syncmesh` (or a driver declaring `log: "inline"`, `5f793c4`); the adapter does
`attachLog(driver, logPath)` at `index.ts:75`, but the test's `openDriver` handed the shared
contract a bare `expoSqliteDriverOver(fakeExpo(":memory:"))` — hence 5× "the log is not attached
as `syncmesh`" and 19× "open failed" from migrations against a namespace that resolved to nothing.
`attachLog(driver, ":memory:")` once per fake database (`attachLog`'s own doc names `:memory:`
as what a test wants; the fake connection outlives every `close`): 36/36.

## 7 · The host review, 2026-12-19: what a real server hits

> Reviewed on `t3/syncmesh-access-and-live-queries` against the trial of the Nine Yards server
> (`~/Developer/outputs/nine-yards-host-trial`: one Elysia app, one port, the only server). Each
> row was reproduced in this checkout before it was changed. Decisions: **D50** (procedures
> without oRPC, served by the host) and **D51** (one log seam, names only when asked, a trace by
> the event's id). `@syncmesh/orpc` is now `@syncmesh/procedures`; earlier sections of this file
> keep the name they were written under.

| # | Found | Decided and built | Proof |
| --- | --- | --- | --- |
| 1 | `@orpc/client`, `@orpc/contract` and `@orpc/server` carried a JSON envelope, an error class and a contract nobody consumed | D50. No `@orpc/*` in any manifest or the lockfile. The wire is `wire.ts` (`httpAnswer`, `failureBody`, `parseAnswer`); `toContract`, `routeMeta`, `kindMeta` and `withMesh` are deleted | `procedures/__tests__/http.test.ts`, `contract.test.ts` |
| 2 | `server.fetch` was a second API; a `.route()` path was described and not served; `call` was not on `Server` | `server.routes` lists every procedure (name, kind, method, path, params, tags, the schemas, declared errors) and `server.call(name, input, { caller })` answers `answered`, `refused`, `failed` or `unknown`. `server.fetch` and `httpLink` are built on the two, so they speak the same routes. A procedure with no `.route()` is served at `POST /<group>/<leaf>`; a `GET` carries its input in the query string; `{name}` in a path is a field of the input, and the path wins over the body | `server.test.ts` "a host with its own router", `http.test.ts` "the routes" |
| 3 | A call ran as the server's own node: whoever reached a route read and wrote under the server's grant | `Caller` (`account`, `role`, `claims`, `partitions`) per call. A `query` and a `mutation` run as the caller: `mesh.on(scope, { as })`, the role holding only inside the caller's partitions. No caller is nobody. An `.authority()` body keeps the server's `db`, is handed `caller`, and `read(table)` is the caller's view. `server.fetch` learns the caller from `authenticate(request)` | `caller.test.ts`: a caller without a grant reads no rows and is refused the write with 403 |
| 4 | Rooms on a framework socket | `server.custody` is the room host: `gate(request, room)` before the upgrade, `accept(bunRelaySocket(raw), room)` after it. `bunRelaySocket` is exported so a host does not write Bun's send codes by hand. Elysia 2 runs a route's hooks again for every WebSocket message, so the sync route is registered before the app's hooks and its entry check is a route-local `derive` (`packages/procedures/README.md`) | the trial's drill: refused before a socket opens, frames write no request log |
| 5 | 27 `console.warn` calls in library code; telemetry had sizes and durations only; no trace | D51. `log` at construction on `createClient`, `createServer`, `createRelayHost` and the hosted presets. The only `console` call left is `consoleLog`, the default. New entries: a socket accepted, refused (reason), hung up on (reason), closed (code, how long); a room opened, evicted, failed to open; `procedure.call` (name, outcome, duration); grants issued and withdrawn; each event written and folded. `identify: true` on a relay host names the room, the peer and the event in its log; telemetry stays anonymous (D48). `eventTrace(id)` gives every node the same trace for one event. `@syncmesh/otel` is the bridge | `relay/__tests__/log.test.ts`, `procedures/__tests__/caller.test.ts`, `adapters/otel`, the drill's "a device's note is followed" |
| 6 | With custody on its own port the server's node held nothing its rooms held unless it dialled itself over a real socket | `custody.join` names the rooms the server's own node joins through `hostDial`, a link that never leaves the process. It joins as any device does; its own grant is still one `grants.issue` | `server.test.ts` "with no socket to itself" |
| 7 | A node restarted over an empty store under a key its room knows. **Not reproduced as "holds nothing"**: RFC 0024 G7 already takes the node's own writes back and numbers above them. It said nothing | The engine warns `mesh.store.empty` with how many writes the room held | `server.test.ts` "a node that comes back with an empty store" |
| 8 | `postgresDriver` is structural, but Bun's client differs in three ways: `begin` answers its own wrapper type, an `int8` is a `bigint`, `bytea` is a `Buffer` | `bunSqlDriver(sql)` in `@syncmesh/postgres` | the store contract, 78 cases, on Postgres 17 (`store-suite.test.ts`, needs `SYNCMESH_PG_URL`) |
| 9a | `server.openapi()` passed no converter, so every schema read `true` | The schemas' own Standard JSON Schema (`~standard.jsonSchema`, zod 4) is read by default; `jsonSchema` overrides. A `GET`'s fields are query parameters, a `{name}` a path parameter | `contract.test.ts`, the drill's "OpenAPI describes the syncmesh route with its real input" |
| 9b | A room whose log failed to open while a socket was being accepted rejected a promise nobody held, and the table kept the rejection: the room never opened again in that process | The socket is hung up on with `room-unavailable`, `relay.room.failed` is logged, and the failed entry is dropped so the next dial opens the room | `relay/__tests__/host.test.ts` |

Found by the review, beyond the list:

| Found | Decided and built |
| --- | --- |
| A failure nobody declared crossed HTTP with its message (a driver's text, a connection string) | It crosses as `{ code: "UnhandledException", message: "the call failed" }`; the error itself goes to the log |
| A request that never arrived was an untagged `Error`, and a 401 from the host was indistinguishable from it | `httpLink` answers `AuthorityUnreachable` and `NeedsAuth`; `queuedLink` keeps both for the next drain |
| The request-id answer store was memory only: a restart between a call and its retry ran the call twice | `sqlIdempotency(driver)` keeps answers in the node's own database; `call` takes the `requestId`, so a host with a router gets the same replay |
| `queuedLink` kept a path and an input, not where the procedure is served | The route is kept in the row |
| With `verifyJoin` (a cookie) and no `allowedOrigins`, any site's page could open the socket as the signed-in person | Beside `verifyJoin`, a stated `Origin` must be the request's own host unless `allowedOrigins` lists it |
| `apps/rounds-web` ran every browser call as the station's node with no caller named | It names one: `STATION`, the role its own grant holds |

Still open:

- **A sync link that is refused for its grant reads `connecting-failed`**, the same word as a dead
  network (`relay/src/link-report.ts`), and `MeshHealth` has no `needs-auth`
  (`client/src/status.ts` says why: nothing reported it). Procedure calls now tell the two apart;
  the sync link does not. Adding the condition touches the devtools panels and both apps.
- **The server's own grant** is still one explicit `grants.issue` after `createServer`.
- **`apps/issues`' authority** serves strangers: its gate ignores `caller`. It says so in its own
  comment (a demo binary on a laptop).
- **No span has a real root.** The event's trace has the event as its notional root (D51).

## 8 · What building a real app found, 2026-12-19

> `apps/notes`: Postgres and Drizzle with drizzle-kit migrations, better-auth organizations, one
> Elysia server, a React client over an OPFS replica. Written after Jace rejected a scripted
> walkthrough for using SQLite on the server, a static session table, an invite constant and a
> watchdog bound to one workspace. Each row below was hit while making the app real.

| Found | Built |
| --- | --- |
| No integration with the app's sign-in. Every app hand-rolled enrolment (an invite string, `member-enrol.ts` in company-os) and the mapping from a session to a caller | `@syncmesh/better-auth` (`adapters/better-auth`): `syncmeshAuth({ kind })` gives the better-auth plugin (`GET /syncmesh/config`, `POST /syncmesh/enroll`), `caller(auth, request)` for `server.call`, and `verifyJoin(auth)` for the rooms. A device is enrolled from the signed-in member's role in the organization. `@syncmesh/better-auth/client` is the device's half |
| `posture.rooms` and `custody.join` were fixed lists. A workspace made at runtime had no room the server's node was in | `server.hold(room)` joins the server's own node to a room when it comes to exist; the better-auth integration calls it per organization and keeps the node's own grant covering every organization it holds |
| On Postgres a synced table needs a `_partition` column. If the app's migrations own the table, nothing declared it; company-os wrote its own migration planner around this | `syncedColumns()` in `@syncmesh/drizzle`, spread into the `pgTable`; `drizzleTable` leaves it out of the manifest. drizzle-kit then owns the whole table |
| **An edit folded before its row's insert was written to the SQL table with a NULL key**, and stayed as a ghost row beside the real one (SQLite), or failed the fold (Postgres). Any catch-up that pages one author's edits before another author's insert hit it | The projection writes no row until the insert has arrived, then one row with the edit merged in (`storage/src/projection.ts`, `client/__tests__/edit-before-insert.test.ts`) |
| A device with no cookie jar (Bun, Node, React Native) could not send its session on the sync socket | `webSocketDial(url, { headers })` |
| better-auth needs zod 4.6. The workspace then resolved two zods, which installed two copies of drizzle-orm and made an app's own `eq` a type error against syncmesh's | The catalog pins zod to the exact version the frozen vectors were made with (4.4.3); better-auth carries its own |
| On zod 4.6 the portable manifest stated a case-insensitive regex as a plain `pattern`, and required a field that a `catch` answers for: a port would be stricter than the check. zod moved its regexes off `bag.patterns` | `schema/src/portable.ts` reads them from both places and keeps a take-anything field out of `required`; the suite passes on 4.4.3 and 4.6.7 |
| The Elysia host wrote the same glue twice (the trial and the app): a loop that turns each route into a handler, and a socket route with a hand-typed `derive` | `@syncmesh/elysia` (`adapters/elysia`): `app.use(syncmesh(server, { caller, rooms: "/sync" }))` mounts every procedure as a route run as the caller, and the rooms on one socket route whose door is judged once per socket |
| **A body the server ran for a caller was handed the server's own session as `principal`**, not the caller. A handler could not write "who did this" without taking it from the input | The body's `principal` is the caller the host named (`procedures/src/binding.ts`, `caller.test.ts`) |
| A device enrolled from a membership held a grant and no session, so `principal` was `undefined` in every body on the device. The grant carried no claims, so a rule could not compare a column to what the server says about the member | `enrolDevice` sets the device's session from the grant it registers. `syncmeshAuth({ claims })` puts the app's facts about a member in the grant and in the caller |

Still open, found by the app. A proposal that answers most of these by rethinking the whole
surface is in `plan/api-redesign.md` (2026-12-19, not agreed, not built):

- **A server on Postgres still keeps a SQLite file per room.** `custody` opens each room over its
  own log (`bunRoomStore`, one SQLite file under `dataDir`), because a room was written for a
  relay with no database. The server's node then joins that room as one more member and stores
  the same events again in `syncmesh.events`. So every event is held twice, and a Postgres
  deployment has a folder of SQLite files it must keep and back up. Jace, 2026-12-19: the server
  has Postgres and needs no SQLite. Not fixed. What is in the way:
  - a room reads its whole log when it opens and counts from it what each device is missing;
  - a room stores an incoming event itself, acks it, and only then passes it on. Its log holds
    any signed event, past a gap or refused; the node's log holds what its engine took. Borrowing
    the node's log changes what an ack promises (`mesh.synced()`, D42);
  - the node's own writes reach the room through its in-process link, and the room drops an event
    its log already holds, so on a shared log they would never be passed on;
  - retention must not trim a log the room does not own, and the room's blob store is SQLite too;
  - only `@syncmesh/better-auth` knows that a room is one organization's partition; the relay has
    no such mapping, and the Postgres schema name `syncmesh` is fixed, so a log per room in
    Postgres has nowhere to go either.

  Needs a decision record: a room on a server keeps no log and serves the node's, per partition.

- **A check's verdict depends on the zod a device bundles.** `z.email()` refuses a value on zod
  4.6 that 4.4 accepts: regenerating `conformance/policy-vectors.json` on 4.6 moved one frozen
  verdict from folded to quarantined. Two builds on two zods can disagree about one event. The
  pin holds it for this repo; an app that brings its own zod is not held by it.

- **A write the server makes for a caller is the server's event.** A rule about who the writer is
  (`owner("authorId")`, `claim("name").equals(…)`) is judged for the caller before commit, and then
  for the signer, which is the server: account `server`, no claims. So the rule refuses every write
  a route makes for a member. The app gives the server's node a role of its own above the members'
  and writes the rule as `any(role("server"), all(role("member"), owner(…)))`. The event itself
  does not say whom it was written for; a peer reads only that the server wrote it. Needs a
  decision: an event that carries the caller it was made for, or this rule shape as the answer.
- **A device has one session, and a role is per partition.** A device in two organizations with
  different roles is pre-checked with the role of the organization it enrolled for last.
- **`principal` is optional and its claims are untyped.** A body that needs a signed-in member
  parses it by hand; there is no way to declare "this procedure needs a caller with these claims".
- **The chaos smoke's seed moved with the runtime.** Seed 12 converges on Bun 1.4.0 and loses a
  late update on a Bluetooth-only device on Bun 1.4.5, with no source change: the BLE fault the
  seed 4 and seed 11 todos describe. The smoke runs seed 13; seed 12 is a todo beside them.
- **Column names.** `drizzleTable` names a column by its key, and the device's table is built from
  that, so a `pgTable` column declared `text("author_id")` under the key `authorId` does not match
  on the device. The app keeps names equal to keys.
- **Procedure bodies are typed for SQLite.** One body runs on both dialects, but it must be
  written against `sqliteReplica(schema.tables.x)`; the `pgTable` itself works at run time and is
  a type error.
- **Presence and blobs from a browser tab.** `FollowerClient` carries neither over the worker link.
- **Grant renewal and withdrawal.** A grant is renewed when the page loads; removing a member in
  better-auth does not withdraw the member's device grants.
- **A room the server's node is in is never idle**, so it is never evicted.
- **A watchdog is bound to one scope.** `watch(api.x.list({ orgId }))` watches one workspace; there
  is no watch across every workspace a server holds.
- **`requestGrant` before the link is up is dropped** without a word.
- **Elysia 2 does not type `derive` on a socket route**, the one hook that runs once per socket.
  `@syncmesh/elysia` declares it with its own types, in one place.
- **Elysia 2's socket route does not open on Bun 1.4.0** and does on 1.4.5, so the repo's Bun is
  now 1.4.5.
