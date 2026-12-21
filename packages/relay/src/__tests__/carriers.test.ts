import type { PartitionKey, Procedure } from "@syncmesh/kernel";

import { createHlc, eventId, parseSeqNum } from "@syncmesh/kernel";
import { eventFrame, grantFrame } from "@syncmesh/transport";
import { signEvent, verifyAnswer } from "@syncmesh/wire";
import { expect, test } from "bun:test";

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

test("a globex device that names itself the carrier of an acme device's next writes is sent none of the server's answers to them", async () => {
  const server = await openServer();
  const acme = (await server.room(ACME)).room;
  const globex = (await server.room(GLOBEX)).room;
  const anna = member(95, [ACME]);
  const gus = member(96, [GLOBEX]);
  for (const device of [anna, gus]) server.grants.register(device.grant).unwrap();
  const annaSocket = await seated(acme, anna);
  const gusSocket = await seated(globex, gus);
  // Gus offers "blanks" he signed himself at Anna's next three ids; the server believes none of them
  for (const seq of [1, 2, 3]) {
    const seqNum = parseSeqNum(seq).unwrap();
    gusSocket.send(
      eventFrame(
        signEvent(
          {
            v: 1,
            id: eventId(anna.identity.peerId, seqNum),
            peerId: anna.identity.peerId,
            seqNum,
            hlc: createHlc(T0.epochMilliseconds, 0),
            // SAFETY: test fixture
            procedure: "x" as Procedure,
            partition: GLOBEX,
            changes: [],
            blank: { signer: gus.identity.peerId, reason: "refused", tag: "x", touched: [] },
          },
          gus.identity,
        ).wire,
      ),
    );
  }
  await tick(80);
  const before = gusSocket.ofKind("answer").length;
  server.forbidden.add("forbidden");
  annaSocket.send(eventFrame(await write(anna, "a1", "acme one", ACME)));
  annaSocket.send(eventFrame(await write(anna, "a2", "forbidden", ACME)));
  expect(await until(() => annaSocket.ofKind("answer").length === 2)).toBe(true);
  await tick(100);
  const told = gusSocket
    .ofKind("answer")
    .slice(before)
    .map((frame) => verifyAnswer(frame.wire).unwrap())
    .map(
      (a) =>
        `${a.author === anna.identity.peerId ? "anna" : a.author}:${a.seq}:${a.verdict}:${a.tag ?? ""}`,
    );
  console.log("answers a globex-only socket was sent about an acme-only device:", told);
  expect(told).toEqual([]);
  acme.close();
  globex.close();
});
