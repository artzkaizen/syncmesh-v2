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
            blank: {
              signer: gus.identity.peerId,
              reason: "refused",
              tag: "x",
              touched: [],
              hash: new Uint8Array(32),
            },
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

/**
 * plan/api-redesign.md, 15.0 part 3: the server's answer to a write is signed so another device
 * can carry it to an author with no path to the server. The seat that brought the write is
 * remembered in the database, and told the answer each time it is seated until the author has
 * heard it itself: a carrier gone when the answer was signed is told at its next join.
 */
const said = (probe: Awaited<ReturnType<typeof seated>>) =>
  probe
    .ofKind("answer")
    .map((f) => verifyAnswer(f.wire).unwrap())
    .map((a) => `${a.author.slice(0, 6)}:${String(a.seq)}-${String(a.through)}:${a.verdict}`);

test("a carrier that was gone when the answer was signed is told it when it joins again, and the author directly once it comes", async () => {
  const server = await openServer();
  server.forbidden.add("forbidden");
  const acme = (await server.room(ACME)).room;
  const author = member(71, [ACME]);
  const carrier = member(72, [ACME]);
  const bystander = member(73, [ACME]);
  for (const device of [author, carrier, bystander]) server.grants.register(device.grant).unwrap();
  // the author has no path to the server: its writes reach it through the carrier
  const kept = await write(author, "a1", "kept");
  const refused = await write(author, "a2", "forbidden");
  const first = await seated(acme, carrier);
  // the server stops taking writes here for a moment: the two wait, and the carrier leaves
  server.refusing.add(ACME);
  first.send(eventFrame(kept));
  first.send(eventFrame(refused));
  expect(await until(() => said(first).filter((a) => a.endsWith("waiting")).length === 2)).toBe(
    true,
  );
  first.close();
  await tick(30);
  // judged with nobody seated to tell: one accepted, one refused for good
  server.refusing.delete(ACME);
  await server.rooms.retry({ author: author.identity.peerId });
  await tick(150);
  expect(await server.stored()).toBe(2);

  // a device that carried nothing is owed nothing
  const other = await seated(acme, bystander);
  await tick(60);
  expect(said(other)).toEqual([]);

  // the carrier joins again: told both answers, derived from what the log holds
  const again = await seated(acme, carrier);
  const who = author.identity.peerId.slice(0, 6);
  expect(await until(() => said(again).length === 2)).toBe(true);
  expect(said(again).sort()).toEqual([`${who}:1-1:accepted`, `${who}:2-2:refused`]);
  // and the blank with the refusal, which is what takes the write back out
  expect(again.ofKind("relayed").length).toBeGreaterThanOrEqual(1);

  // told again at every seating while the author has not heard it
  again.close();
  await tick(30);
  const third = await seated(acme, carrier);
  expect(await until(() => said(third).length === 2)).toBe(true);

  // the author reaches the server itself and offers its writes: it is told, and nobody carries
  const own = await seated(acme, author);
  own.send(eventFrame(kept));
  own.send(eventFrame(refused));
  expect(await until(() => said(own).length === 2)).toBe(true);
  third.close();
  own.close();
  await tick(30);
  const fourth = await seated(acme, carrier);
  await tick(80);
  expect(said(fourth)).toEqual([]);
  acme.close();
});

test("a carrier is told nothing for an author who is seated, and nothing of a room it may not read", async () => {
  const server = await openServer();
  const acme = (await server.room(ACME)).room;
  const author = member(81, [ACME]);
  const carrier = member(82, [ACME]);
  for (const device of [author, carrier]) server.grants.register(device.grant).unwrap();
  const wire = await write(author, "a1", "kept");
  const theirs = await seated(acme, author);
  const first = await seated(acme, carrier);
  // the carrier brings it while its author is here: the author is answered, the carrier is not
  first.send(eventFrame(wire));
  expect(await until(() => said(theirs).length === 1)).toBe(true);
  await tick(50);
  expect(said(first)).toEqual([]);
  // and at its next seating nothing is owed: the author heard the last word itself
  first.close();
  await tick(30);
  const again = await seated(acme, carrier);
  await tick(80);
  expect(said(again)).toEqual([]);
  acme.close();
});
