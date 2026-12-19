---
rfc: 0025
title: Contested keys — admission that does not depend on arrival order
package: "(design) engine (ruling, admit, quarantine) · client (key minting) · storage (event store)"
layer: 2
status: accepted (B first, 2026-10-01)
standalone: false
deps: ["0014", "0017", "0024"]
---

# RFC-0025 — Contested keys: admission that does not depend on arrival order

## Purpose

Two members of a room each insert the same key while apart. The table's rules say a member may
insert a row whose `sender` is their own account and only a moderator may update. Both inserts
pass at their author's door. A receiver that sees Alice's insert first keeps it and parks
Mallory's as an unauthorised update; a receiver that sees Mallory's first keeps Mallory's and
admits Alice's older insert as a no-op, because her cells lose the merge. The two receivers hold
different rows and different accepted histories, and `retryQuarantined` does not bring them
together: the verdict on Mallory's insert was right where it was reached and stays right there.

Reproduced 2026-09-30 in `research/instantdb-review-2026-09-30/reproduce-collision.ts`, and
pinned as a todo test in `packages/engine/src/__tests__/overwrite.test.ts`.

## Why it happens

The fold is a max-based join (RFC-0014 §1): any order of the same admitted events converges.
Admission is not. `refusedOperation` in `packages/engine/src/ruling.ts` judges an insert that
lands on a held row as the update it would be, against the row the device holds *at arrival*.
What a device holds at arrival is a function of what arrived before, so the verdict is too.

Two facts make the cheap fixes not fixes:

1. **A refusal after a fold cannot be undone from state.** A record holds, per column, only the
   cell that won. Once Mallory's insert has folded over nothing, Alice's cells are not in the
   record to fall back to, and a later update that lost to Mallory's cell is gone entirely. Any
   correction must refold the key from history.
2. **Same-account collisions are order-dependent too.** Two of Alice's own devices inserting the
   same key with different bodies are judged the same way: the second to arrive is an update,
   and under an append-only `update` rule it is refused. Only identical content is order-free
   (`is only an insert when it says what the row already says`).

The overlay fix of 2026-09-30 (`packages/engine/src/overlay.ts`: a delete is a tombstone, not an
untouched key) closes an inconsistency inside one batch. It does not touch this: a delete and an
update to the same row arriving in different batches in different orders are the same class of
divergence.

## Options

### A · Stamp-ordered adjudication with per-key refold

The canonical verdict for a key is what you get by judging every event that touches it in stamp
order, each against the fold of the admitted events before it. Arrival order only ever adds a
*late* event — one whose stamp is older than something already admitted for that key. On a late
arrival the engine re-judges the key: collects every stored and parked event touching it, sorts by
stamp, refolds the row from empty, and moves events between the log and the quarantine as their
verdicts flip. Everything downstream already has the shape for this: a parked event holds the
author's cursor below it (D13), `ahead` says the device still has it, and the holdback walks the
run with both.

What it needs that does not exist:

- `EventStore.remove(id)` on every store, and an index of events by `(table, key)` — the SQL
  stores have `syncmesh_changes`; the memory store has nothing.
- A refold that stops at a snapshot: a row installed from a vouched snapshot has no history
  below its coverage, and the voucher's verdicts stand.
- Fold notifications for a key whose record shrank, and the state store writing a record that is
  not a join of the previous one.

Converges for every table and every rule. Cost is a subsystem, and a snapshot-installed row can
still disagree with a peer that held the history.

### B · Creator-namespaced keys

A contest needs two authors choosing one key. Keys today are `crypto.randomUUID()` in the app
(`apps/issues/src/procedures/*.ts`), so an honest collision is a probability of zero and a
dishonest one is a member choosing a key they saw. Give the key an owner: the client mints
`<account>.<uuid>` (`mesh.newKey()`), and the validator refuses an insert on a table with an
ownership rule whose key does not sit under the author's own account. Mallory cannot name
Alice's key; Alice's two devices share a namespace and are the same-account case above, which
stays as it is. Nothing to refold, nothing new in the store, and the Rust client gets one more
string check. Cost: the key format becomes a rule, and a schema that already uses natural keys
(`profile.id = account`, a slug) has to opt out and accept option A's exposure for that table.

### C · The authority decides

The authority (`isAuthority` on the validator) already judges every event; make its verdict the
one that counts. A peer that admitted what the authority refused must drop it, which is option
A's refold triggered by a signed refusal instead of a late stamp — snapshot install cannot do it,
since `mergeRecord` is a join and cannot take Mallory's cells out. This is A with a different
trigger and a server in the loop, and does nothing for two peers with no authority (RFC-0024's
offline case).

## Decision (2026-10-01, owner)

Option B is built first. A is designed as RFC text once B's limits are met in practice.

**What landed (2026-10-01).** The key is `<account>.<uuid>`: the account as the author's grant
carries it, a dot — a character a 64-hex account id cannot contain and not the `:` a partition
key splits on — and a canonical UUID, so the last dot is the separator and an account holding
dots still parses. The format lives once, in `@syncmesh/schema` (`parseOwnedKey`,
`mintOwnedKey`); `mesh.newKey()` mints under the account the mesh writes as. A table enforces it
when its own `insert` rule (or the `write` rule standing in for it) names `owner()` anywhere —
not `$default`, which the existing private-rows fixtures use with natural keys — and the manifest
records the answer as `entry.keys: "owned" | "natural"`, so the validator reads a fact. The
ladder gains a rung between schema and policy: an insert on an owned-keys table whose key is not
under the author's account is `KeyNotOwned`, judged from the key and the grant alone and so the
same on every peer in every order; `can()` asks the same question of the inserted row's primary
key. A table opts out with `keys: "natural"` on its entry and accepts this RFC's exposure (the
sample app's `reaction`, whose key is `(actor, subject, emoji)` for idempotence). A device with
no account yet mints under its own device id: no rule holds a key to anybody until there is an
account, and once there is one an owned-keys table refuses the device-named key rather than
treat a device as a person (D21). The same-account two-device collision stays open for option
A; the Rust client has no validator to carry the check, and the TypeScript rung is where it
would be ported.

## Recommendation

**B now, A when a table needs it.** B removes the adversarial collision from every table that
mints its own keys, which is every table in the sample app, at the cost of a key format that the
client already owns. A is the honest answer for natural keys and for the delete/update class, and
it is a subsystem: it should be built once, with `EventStore.remove`, the row index and the
snapshot boundary decided together, and not as a patch on `admit`.

Until either lands, the exposure is: a member who knows a key can make a device that has not yet
seen the real insert hold their row instead, and the two devices will not agree. A device that
joins through an authority snapshot (RFC-0019) sees the authority's verdict and is not exposed.

## Regression specification

For both orders, and for both arriving in one batch, and for a restart between them, and for a
snapshot of one side installed before the other's history:

- both receivers hold the same row;
- both receivers' accepted history is the same set of event ids;
- both receivers' quarantines hold the same set of event ids.

`overwrite.test.ts` carries the two-order case as `test.todo` until one of the options is built.
