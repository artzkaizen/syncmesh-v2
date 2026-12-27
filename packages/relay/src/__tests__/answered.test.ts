import type { Procedure } from "@syncmesh/kernel";

import { createHlc, eventId, parseSeqNum } from "@syncmesh/kernel";
import { eventFrame, grantFrame } from "@syncmesh/transport";
import { signEvent, verifyAnswer } from "@syncmesh/wire";
import { expect, test } from "bun:test";

import { ACME, T0, createRelayGrant, dialTo, peer, secureProbe, tick, until } from "./fixtures.js";
import { HOLDER, openServer } from "./one-copy-server.js";

test("the server signs no `accepted` for a write it never judged or stored", async () => {
  const server = await openServer();
  const { room } = await server.room(ACME);
  const member = peer(50, "acct_50", 50_000, { keyHolder: HOLDER.peerId });
  const probe = await secureProbe(dialTo(room).dial, member.identity);
  probe.join();
  probe.send(grantFrame(createRelayGrant(member.identity, "acct_50")));
  await tick(30);
  const seqNum = parseSeqNum(7).unwrap();
  // an entry at one of its own ids that the server's engine drops unread: a blank it signed itself
  probe.send(
    eventFrame(
      signEvent(
        {
          v: 1,
          id: eventId(member.identity.peerId, seqNum),
          peerId: member.identity.peerId,
          seqNum,
          hlc: createHlc(T0.epochMilliseconds, 0),
          // SAFETY: test fixture
          procedure: "x" as Procedure,
          partition: ACME,
          changes: [],
          blank: {
            signer: member.identity.peerId,
            reason: "refused",
            tag: "x",
            touched: [],
            hash: new Uint8Array(32),
          },
        },
        member.identity,
      ).wire,
    ),
  );
  await until(() => probe.ofKind("answer").length > 0, 1_500);
  const answers = probe.ofKind("answer").map((f) => verifyAnswer(f.wire).unwrap());
  console.log(
    "answers:",
    answers.map(
      (a) => `${a.signer === HOLDER.peerId ? "server" : "?"} says ${a.verdict} for seq ${a.seq}`,
    ),
    "| acks:",
    probe.ofKind("ack").length,
    "| events the server stored:",
    await server.stored(),
  );
  expect(answers.filter((a) => a.verdict === "accepted")).toEqual([]);
  room.close();
});
