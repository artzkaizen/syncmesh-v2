import type { ColumnName, PartitionKey, Procedure, RowKey, TableName } from "@syncmesh/kernel";

import { createHlc, eventId, parsePartitionKey, parseSeqNum } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { eventFrame, grantFrame } from "@syncmesh/transport";
import { createIdentity, signEvent, verifyAnswer } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import {
  ACME,
  GLOBEX,
  T0,
  createRelayGrant,
  dialTo,
  peer,
  secureProbe,
  tick,
  until,
  write,
} from "./fixtures.js";
import { HOLDER, openServer } from "./one-copy-server.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- test fixtures */
type Server = Awaited<ReturnType<typeof openServer>>;
type Room = Awaited<ReturnType<Server["room"]>>["room"];
const member = (n: number, partitions: readonly PartitionKey[]) => {
  const device = peer(n, `acct_${n}`, 100 + n * 1_000, { partitions, keyHolder: HOLDER.peerId });
  return { ...device, grant: createRelayGrant(device.identity, `acct_${n}`, { partitions }) };
};
const seated = async (room: Room, who: ReturnType<typeof member>) => {
  const probe = await secureProbe(dialTo(room).dial, who.identity);
  probe.join();
  probe.send(grantFrame(who.grant));
  await tick(30);
  return probe;
};
/** One write under a key nobody granted anything, naming whatever partition its maker likes. */
const stray = (n: number, partition: PartitionKey) => {
  const nobody = createIdentity(seed(1_000 + n)).unwrap();
  const seqNum = parseSeqNum(1).unwrap();
  return signEvent(
    {
      v: 1,
      id: eventId(nobody.peerId, seqNum),
      peerId: nobody.peerId,
      seqNum,
      hlc: createHlc(T0.epochMilliseconds + n, 0),
      procedure: "notes.create" as Procedure,
      partition,
      changes: [
        {
          kind: "insert",
          table: "notes" as TableName,
          key: `s${n}` as RowKey,
          row: new Map([
            ["id" as ColumnName, `s${n}`],
            ["body" as ColumnName, "x"],
          ]),
        },
      ],
    },
    nobody,
  ).wire;
};

describe("the waiting budget", () => {
  test("a device of globex cannot push an acme member's waiting writes out with writes under keys nobody granted", async () => {
    const server = await openServer({ events: 4, bytes: 1_000_000 });
    const acme = (await server.room(ACME)).room;
    const globex = (await server.room(GLOBEX)).room;
    const anna = member(97, [ACME]);
    const gus = member(98, [GLOBEX]);
    for (const device of [anna, gus]) server.grants.register(device.grant).unwrap();
    const annaSocket = await seated(acme, anna);
    const gusSocket = await seated(globex, gus);
    // two of Anna's writes wait (a stand-in for any write that waits: a row or an access not arrived)
    server.refusing.add(ACME);
    annaSocket.send(eventFrame(await write(anna, "a1", "one", ACME)));
    annaSocket.send(eventFrame(await write(anna, "a2", "two", ACME)));
    expect(await until(() => annaSocket.ofKind("answer").length === 2)).toBe(true);
    // Gus, who is in globex alone, sends strays that name acme
    for (let n = 0; n < 6; n += 1) gusSocket.send(eventFrame(stray(n, ACME)));
    await tick(300);
    const told = annaSocket
      .ofKind("answer")
      .map((f) => verifyAnswer(f.wire).unwrap())
      .map((a) => `${a.seq}:${a.verdict}`);
    console.log(
      "anna is told:",
      told,
      "| waiting in acme:",
      server.rooms.kept.counts().get(String(ACME)),
    );
    expect(told.filter((t) => t.endsWith("later"))).toEqual([]);
    acme.close();
    globex.close();
  });

  test("writes that name partitions nobody has share one small pool", async () => {
    const server = await openServer({ events: 2, bytes: 1_000_000 });
    const globex = (await server.room(GLOBEX)).room;
    const gus = member(99, [GLOBEX]);
    server.grants.register(gus.grant).unwrap();
    const gusSocket = await seated(globex, gus);
    for (let n = 0; n < 40; n += 1)
      gusSocket.send(
        eventFrame(stray(100 + n, parsePartitionKey(`org:made-up-${Math.floor(n / 2)}`).unwrap())),
      );
    await tick(400);
    const counts = server.rooms.kept.counts();
    const kept = Number(
      (await server.stores.driver.all("SELECT COUNT(*) FROM syncmesh.waiting"))[0]?.[0],
    );
    console.log(
      "partitions with waiting writes:",
      counts.size,
      "| rows in syncmesh.waiting:",
      kept,
      "(the budget is 2 events for each organization)",
    );
    expect(kept).toBeLessThanOrEqual(2);
    globex.close();
  });
});
