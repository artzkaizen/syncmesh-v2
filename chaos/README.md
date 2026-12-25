# @syncmesh/chaos

A mesh of devices under deliberate fault, and a replay log of what happened to every event.

```sh
bun run --cwd chaos run -- --seed 3 --devices 6 --ticks 25
```

Exits non-zero when a device is missing a write, when the durability invariant fails, when two
devices' digests disagree, or when a blob does not read back. The run is written to
`.chaos/run-<seed>[-<switch>…]/`: `ledger.jsonl` (every fact, in order) and `report.txt` (the
divergence, with each row's history, then the invariant's verdict).

## The invariant

After heal, every run checks **no acknowledged event is ever absent from a converged replica**
(`src/invariant.ts`). Acknowledged is an `authored` line — `mutate` returned ok, with the event's
id, author and sequence. Each device must hold each such event: in its log
(`engine.eventsSince` from nothing), or below a floor its own state stands in for — a
`compacted` floor or `covered` adopted state, with `engine.cursors()` past the event. A device
that recorded a typed refusal (`refused`, e.g. the relay's `retention`) is reported as refused
for the events it lacks rather than as a violation — it was told. So is a device that is _cut off_:
once the relay serves nobody it refused, no way is left from an event's author to it
(`src/reach.ts`; a refused device still hands the room what it holds, so the cut is one way). And
so is one whose missing run can reach it only as state: no device whose log still holds it has a
way to it through devices that could log it too, and nothing that serves state reaches it — a
relay serves none, so under `--retention`, whose devices forget a peer silent for 200 ms and
compact past it, a relay-only device is often that device. That one is excused only while its own
`$recovery` issue names the run's author (a `below` line, from a peer's floor the room passed on;
gaps U52): untold, it is a violation.
Everything else is a `violation` line in the ledger and the report. Per-table `engine.digest()`
must agree across every device that is neither. The cell oracle holds each device to the writes
that could reach it.

## Switches

All switches are off by default.

| flag             | what it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--grants fault` | Device `a` holds the issuer key. Some other devices start with no grant anywhere and are granted mid-run (by half-time, under fault) through `mesh.grants.issue` on `a`; the device is handed its wire directly, every other peer learns it through sync — `a`'s links send it on registration, the relay's grant cache forwards it, each receiver's links pass it on. A device writing before its own grant is refused locally (`rejected`); one writing before its peers hold it is quarantined there and must be re-offered — though grants travel ahead of events on every path (a session opens with grants, the relay hands its grant cache over first), and no run has reached that quarantine yet. The oracle still demands convergence. |
| `--blobs`        | A write sometimes `mesh.blobs.put`s seeded bytes first and references the hash in its title. After heal every device `fetch`es every referenced blob; the bytes must be identical and hash (sha-256, computed here) to the reference. A device with no blob-carrying medium — Bluetooth carries none — answers `NoSuchCapability`, which is recorded, not counted.                                                                                                                                                                                                                                                                                                                                                                               |
| `--retention`    | The relay keeps events for 400 ms (`retention.keepEventsFor`), awake devices `engine.compact` at random mid-run with `forgetPeersAfter` 200 ms and once more before heal, and one device (the _sleeper_) is dark from tick 0 until heal. The relay's `retention` refusal is read off the device's own `$recovery` issue (`mesh.recovery.belowFloor()`, gaps U30) into a `refused` line.                                                                                                                                                                                                                                                                                                                                                          |

During healing every radio advertises again every 250 ms for three seconds. The simulator
uses a 400 ms Bluetooth keepalive so it can detect a lost connection and redial within that
window. The production interval remains five seconds.

Whenever the schedule gives a device its relay back — a flip, coming back from dark, the heal —
the device's mesh is knocked, as a phone's reachability callback knocks it
(`reachability()` in `@syncmesh/react-native`). Without it a device whose network came back waited
out the relay's redial backoff, up to 30 s, and the heal ended first.

## Many runs

```sh
bun run --cwd chaos soak -- --seeds 1..20 --switches none,grants,blobs,retention --devices 6 --ticks 25
```

One process per run (`src/soak.ts`), so a hang is one red row (`--timeout` seconds, default
300). `--jobs N` runs N at once; timing-sensitive faults shift under load, so a failure found in
parallel is replayed alone. Prints a table, writes it to `.chaos/soak.txt`, and exits non-zero if
any run did. Switch sets: `none`, `grants`, `blobs`, `retention`, `all`.

## Against a server that keeps one copy

`CHAOS_ONE_COPY=sqlite` or `CHAOS_ONE_COPY=postgres` in the environment replaces the relay with a
server whose engine judges every event and whose database is the only copy
(plan/api-redesign.md 15.1, trial T1; `src/server.ts`). The room keeps its sockets and its
fan-out, its six store calls are answered from that database, and nothing is written under
`relay/`: the run fails if anything is. On SQLite the database is `server.db` in the run's
directory; on Postgres it is a database made for the run on the server at `SYNCMESH_PG_URL` and
dropped after it. The schedule, the faults and the oracle are the same, and a soak inherits the
variable. A run's directory is named for it (`run-13-one-copy-sqlite`).

### Recovering documents after retention

Build the workspace first with `vp run -r build`. The simulator starts a fresh Bun process for
each seed. For example, from the repository root run

```sh
CHAOS_ONE_COPY=sqlite vp exec bun run --cwd chaos soak --seeds 1..20 --switches recovery,recovery-docs,docs-accepted --jobs 3
```

For PostgreSQL set `SYNCMESH_PG_URL` to a test server where the account can create databases
and replace `sqlite` with `postgres`. Run the following scenarios separately to observe the
effect of operator approval.

| Without approval | Approve the floor | Approve the offer | Conditions during the run                       |
| ---------------- | ----------------- | ----------------- | ----------------------------------------------- |
| `standing`       | `recovery`        | `offer`           | Retention and access checks at the room         |
| `standing-docs`  | `recovery-docs`   | `offer-docs`      | Same, with concurrent document edits            |
| `docs`           | `docs-accepted`   | `docs-offered`    | Retention and document edits in an ungated room |

For a single run, `--gated` lets the one-copy room check access and offer current rows.
`--docs` adds three shared pages. Both approval modes simulate an operator during healing.
The operator considers only unvouched or incomplete snapshots from a known simulated
radio. The ledger records each request with the positions approved.

- `--accept-state` approves only the missing authors up to the peer's trim floor.
- `--accept-offer` approves the missing positions the snapshot explicitly offered, falling
  back to the floor when the peer has made no complete offer. This can include authors whose history
  the sender still holds. It skips replay through those positions and requires trusting
  that peer. The receiving device's own run is excluded.
- Without either switch the simulator makes no decision for the device. It can remain
  below an unsigned floor and fail the run.

Approving a snapshot leaves its rows provisional. The receiving device still checks
document completeness. When an explicitly approved offer changes in transit, the device
keeps the issue open and requires fresh consent for the new positions.
An owner check on a replayed delete can fail after a provisional snapshot has removed the
owner field. The durability check catches this gap even when every row digest agrees.

The document check compares every device's position with the words it can read. A covered
word can count as pending only when the adapter actually holds the operation in its waiting
list and the durability check independently reports a missing prerequisite for that device.
The report counts these separately. A lost word or a word nobody wrote fails the run.

## What is real and what is faked

Real: the relay, over a real socket. The relay transport, with its own reconnect. The BLE
transport — dial rule, fragmenting, session handshake — over the same virtual air the
`@syncmesh/ble` unit tests run against. The engine, the policies, the grants.

Faked: the radio hardware, and the network's willingness to carry a packet. Those are the two
things a test has to be able to take away.

Range applies in both directions, including to established connections and packets waiting
for delivery. Packet loss draws from its own stream seeded with `seed ^ 0x52414449`. Older
runs shared that stream with the workload, so the same seed can now produce different writes.
Wall-clock timing still affects delivery, trimming and reconnection.

## What it does to them

Per tick, at random and while writes are in flight: a device's relay link flips; a device's radio
range changes to hear some subset of its neighbours; a device goes dark on every link at once and
keeps writing; packets vanish in the air. Then everything is healed and given time to settle.
What is missing after that is missing.

Device `a` is relay-only, `b` is on both, `c` is Bluetooth-only, and the rest are drawn from the
seed — `connected()` refuses a wiring with no path between every device, because an oracle asking
for convergence across a partitioned mesh reports losses that were never possible.

## Reading a failure

The oracle is derived from the authored writes, never declared: per cell the highest stamp wins,
and a row deleted after its last write is gone. A divergence prints with that row's history, so
the question "why is `a` missing `n8`" is answered by the lines under it rather than by guessing.

Without `--grants fault`, grants are handed out at boot rather than propagated. Grant distribution
is its own failure, and a run that loses one loses everything after it — so it is its own switch,
not a confound in this one.
