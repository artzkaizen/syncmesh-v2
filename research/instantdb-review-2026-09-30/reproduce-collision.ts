import type { PeerId } from "/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce/packages/kernel/src/index.ts";

import { parsePartitionKey, readRow } from "/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce/packages/kernel/src/index.ts";
import { ladder, partition, syncSchema, t } from "/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce/packages/schema/src/index.ts";
import { Temporal } from "/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce/packages/temporal/src/index.ts";
import { createIdentity, issueGrant, verifyGrant, type Grant } from "/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce/packages/wire/src/index.ts";


import { can } from "/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce/packages/engine/src/can.ts";
import { createEngine } from "/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce/packages/engine/src/engine.ts";
import { overwrittenCells } from "/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce/packages/engine/src/ruling.ts";
import { createMemoryEventStore } from "/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce/packages/engine/src/store.ts";
import { createValidator } from "/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce/packages/engine/src/validate.ts";
import {
  PEER_A,
  PEER_B,
  column,
  fakeClock,
  hlcAt,
  key,
  procedure,
  row,
  table,
} from "/Users/jeffersonchukwuka/.t3/worktrees/syncmesh-v2/t3code-8d5681ce/packages/engine/src/__tests__/fixtures.ts";

/**
 * A write that lands on a row somebody else made.
 *
 * The fold merges an insert into whatever is at its key, and a patch can carry any column it
 * likes. Both are fine as merges and neither may be a permission: an insert is not an update for
 * whoever knows a key, and a patch naming its author as the owner does not make them one.
 */

const ROOM = parsePartitionKey("room:lobby").unwrap();
const NOW = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const WRITE = procedure("message.write");
const MESSAGE = table("message");
const PROFILE = table("profile");
const M1 = key("m1");

const room = partition("room", { roles: ladder("moderator", "member") });
const schema = syncSchema({
  tables: {
    // append-only to its author, and a moderator may hide what somebody said
    message: {
      columns: {
        id: t.text().primaryKey(),
        sender: t.text(),
        body: t.text(),
        hidden: t.boolean(),
      },
      partition: room,
      allow: ({ deny, owner, role }) => ({
        $default: deny,
        read: role("member"),
        insert: owner("sender"),
        update: role("moderator"),
      }),
    },
    profile: {
      columns: { id: t.text().primaryKey(), account: t.text(), name: t.text() },
      partition: room,
      allow: ({ owner, role }) => ({ $default: role("member"), update: owner("account") }),
    },
  },
});

const issuer = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 50 + i)).unwrap();
const identity = (seed: number) =>
  createIdentity(Uint8Array.from({ length: 32 }, (_, i) => seed + i)).unwrap();
const ALICE = identity(10);
const ALICE_PHONE = identity(30);
const MALLORY = identity(90);
const MODERATOR = identity(130);
const RECEIVER = identity(170);

const grant = (device: PeerId, account: string, role: string): Grant =>
  verifyGrant(
    issueGrant(issuer, {
      account,
      device,
      role,
      partitions: [ROOM],
      validFor: Temporal.Duration.from({ hours: 1 }),
      now: NOW,
    }),
    issuer.peerId,
    NOW,
  ).unwrap();

const grants = new Map<PeerId, Grant>([
  [ALICE.peerId, grant(ALICE.peerId, "acct_alice", "member")],
  [ALICE_PHONE.peerId, grant(ALICE_PHONE.peerId, "acct_alice", "member")],
  [MALLORY.peerId, grant(MALLORY.peerId, "acct_mallory", "member")],
  [MODERATOR.peerId, grant(MODERATOR.peerId, "acct_mod", "moderator")],
  [RECEIVER.peerId, grant(RECEIVER.peerId, "acct_receiver", "member")],
]);

/** One device. `validated: false` is a device that skips its own ladder — what an attacker runs. */
const peer = (peerId: PeerId, startMs: number, validated = true) => {
  const options = {
    peerId,
    clock: fakeClock(startMs),
    store: createMemoryEventStore(),
    merge: schema.merge,
  };
  if (validated)
    Object.assign(options, {
      validate: createValidator({ schema, grantFor: (device) => grants.get(device) }),
    });
  return createEngine(options);
};

const at = NOW.epochMilliseconds;
const said = (sender: string, body: string) => row({ id: "m1", sender, body, hidden: false });
const everything = async (engine: ReturnType<typeof peer>) =>
  (await engine.eventsSince(new Map())).unwrap();
const held = (engine: ReturnType<typeof peer>, name: string) =>
  readRow(engine.state(), MESSAGE, M1)?.get(column(name));


const alice = peer(ALICE.peerId,at); const mallory=peer(MALLORY.peerId,at+1000);
(await alice.mutate(WRITE,tx=>tx.insert(MESSAGE,M1,said('acct_alice','hello')),{partition:ROOM})).unwrap();
(await mallory.mutate(WRITE,tx=>tx.insert(MESSAGE,M1,said('acct_mallory','other')),{partition:ROOM})).unwrap();
const a=await everything(alice);const m=await everything(mallory);
for(const [order,batches] of [['Alice then Mallory',[a,m]],['Mallory then Alice',[m,a]]] as const){
 const r=peer(RECEIVER.peerId,at);
 for(const batch of batches) (await r.receiveBatch(batch)).unwrap();
 (await r.retryQuarantined()).unwrap();
 console.log(JSON.stringify({order,sender:held(r,'sender'),body:held(r,'body'),quarantine:r.quarantine().map(x=>x.verdict._tag)}));
}
