import type { Change, PartitionKey } from "@syncmesh/kernel";

import { eventFrame, grantFrame } from "@syncmesh/transport";
import { decodeAndVerify, signEvent, verifyAnswer } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import {
  ACME,
  GLOBEX,
  createRelayGrant,
  dialTo,
  peer,
  secureProbe,
  tick,
  until,
  write,
} from "./fixtures.js";
import { HOLDER, openServer } from "./one-copy-server.js";

/**
 * What a server that keeps one copy does where a relay that keeps a log of its own does something
 * else (plan/api-redesign.md, 15.1). Each test here stands beside one in the suite that holds for
 * a relay and, by design, not for such a server: `opaque-change.test.ts`, the three signing tests
 * of `room-receipts.test.ts`, and the three two-instance tests of `room.test.ts` that pass an
 * event from one instance's log to another's.
 */
type Server = Awaited<ReturnType<typeof openServer>>;
type Room = Awaited<ReturnType<Server["room"]>>["room"];

/** A scripted socket seated as `who`, holding a grant: what it is sent stays readable. */
const seated = async (
  room: Room,
  who: ReturnType<typeof peer>,
  interest?: { readonly partitions: readonly PartitionKey[] },
) => {
  const probe = await secureProbe(dialTo(room).dial, who.identity);
  probe.join(new Map(), interest);
  probe.send(grantFrame(createRelayGrant(who.identity, "acct_probe")));
  await tick(30);
  return probe;
};
type Probe = Awaited<ReturnType<typeof seated>>;
const answers = (probe: Probe) =>
  probe.ofKind("answer").map((frame) => verifyAnswer(frame.wire).unwrap());
const paged = (probe: Probe) => probe.ofKind("page").flatMap((page) => page.events);

describe("an event a one-copy server cannot read (beside opaque-change.test.ts)", () => {
  test("waits in the database for a build that can judge it: not stored, not served, not refused", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const author = peer(40, "acct_a", 40_000);
    const plain = decodeAndVerify(await write(author, "n1", "one")).unwrap().event;
    const at = plain.changes[0];
    if (at === undefined) throw new Error("the write produced no change to stand in for");
    // tag 3 is a change kind no fold here reads: a newer build's write
    const newer: Change = {
      kind: "unknown",
      tag: 3,
      table: at.table,
      key: at.key,
      data: new Map(),
    };
    const wire = signEvent({ ...plain, changes: [newer] }, author.identity).wire;

    const writer = await seated(room, author);
    writer.send(eventFrame(wire));
    expect(await until(() => answers(writer).length === 1)).toBe(true);
    // a server folds what it stores, so what it cannot fold it cannot vouch for: the write is
    // kept, whole and still signed, and its author is told what it waits on
    expect(answers(writer)[0]).toMatchObject({ verdict: "waiting", tag: "unknown-table" });
    expect(writer.ofKind("error")).toEqual([]);
    expect(writer.ofKind("ack")).toEqual([]);
    expect(await server.stored()).toBe(0);
    expect(server.rooms.kept.counts().get(String(ACME))?.events).toBe(1);

    const joiner = await seated(room, peer(80, "acct_b", 80_000));
    expect(paged(joiner)).toEqual([]);
    room.close();
  });
});

describe("a one-copy server answers where a relay room signs custody (beside room-receipts.test.ts)", () => {
  test("a write's author hears the server vouch for it, under the server's key, and no room receipt", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const author = peer(41, "acct_a", 41_000);
    const link = await seated(room, author);
    link.send(eventFrame(await write(author, "n1", "one")));
    expect(await until(() => answers(link).length === 1)).toBe(true);
    expect(answers(link)[0]).toMatchObject({
      signer: HOLDER.peerId,
      author: author.identity.peerId,
      verdict: "accepted",
      seq: 1,
      through: 1,
    });
    // the answer is the one signed fact about the write: the room signs no receipt beside it
    await tick(60);
    expect(link.ofKind("session").filter((f) => f.frame.kind === "receipt")).toEqual([]);
    room.close();
  });

  test("a burst of writes is answered once each, by run: no write twice, none left out", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const author = peer(42, "acct_a", 42_000);
    const link = await seated(room, author);
    const burst: Uint8Array[] = [];
    for (const n of [1, 2, 3, 4, 5]) burst.push(await write(author, `n${n}`, "burst"));
    for (const wire of burst) link.send(eventFrame(wire));
    const covered = () =>
      answers(link).flatMap((a) =>
        Array.from({ length: a.through - Number(a.seq) + 1 }, (_, i) => Number(a.seq) + i),
      );
    expect(await until(() => covered().length >= 5)).toBe(true);
    await tick(60);
    expect(covered()).toEqual([1, 2, 3, 4, 5]);
    // a run the server took in one turn is one signature, as a room's receipt was
    expect(answers(link).length).toBeLessThan(5);
    room.close();
  });

  test("an author away when its write landed is answered when it sits down and offers it, once", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const author = peer(43, "acct_a", 43_000);
    const carrier = peer(44, "acct_c", 44_000);
    const wire = await write(author, "n1", "one");
    // carried in by another device while its author has no path to the server
    const carrying = await seated(room, carrier);
    carrying.send(grantFrame(createRelayGrant(author.identity, "acct_a")));
    carrying.send(eventFrame(wire));
    expect(await until(() => answers(carrying).length === 1)).toBe(true);
    expect(answers(carrying)[0]?.author).toBe(author.identity.peerId);

    const back = await seated(room, author);
    await tick(60);
    // nothing is pushed at a socket for a write it has not asked about
    expect(answers(back)).toEqual([]);
    back.send(eventFrame(wire));
    expect(await until(() => answers(back).length === 1)).toBe(true);
    expect(answers(back)[0]).toMatchObject({ verdict: "accepted", seq: 1 });
    await tick(60);
    expect(answers(back)).toHaveLength(1);
    expect(answers(carrying)).toHaveLength(1);
    expect(await server.stored()).toBe(1);
    room.close();
  });
});

describe("two rooms over one server's log (beside `fanout (D09-B)` in room.test.ts)", () => {
  test("a write taken through one room reaches the other's sockets, and is never doubled", async () => {
    const server = await openServer();
    const one = (await server.room(ACME)).room;
    const two = (await server.room(ACME)).room;
    const a = peer(45, "acct_a", 45_000);
    const sa = await seated(one, a);
    const sb = await seated(two, peer(46, "acct_b", 46_000));
    sa.send(eventFrame(await write(a, "n1", "one")));
    expect(await until(() => sb.ofKind("relayed").length === 1)).toBe(true);
    await tick(40);
    expect(sb.ofKind("relayed")).toHaveLength(1);
    expect(sa.ofKind("relayed")).toHaveLength(0);
    // one log between them: the write is stored once, and answered once
    expect(await server.stored()).toBe(1);
    expect(answers(sa)).toHaveLength(1);
    one.close();
    two.close();
  });

  test("the other room serves the write to a later joiner from the same log, byte for byte", async () => {
    const server = await openServer();
    const one = (await server.room(ACME)).room;
    const two = (await server.room(ACME)).room;
    const a = peer(47, "acct_a", 47_000);
    const sa = await seated(one, a);
    const wire = await write(a, "n1", "one");
    sa.send(eventFrame(wire));
    expect(await until(() => answers(sa).length === 1)).toBe(true);
    const later = await seated(two, peer(48, "acct_c", 48_000));
    expect(paged(later)).toEqual([wire]);
    one.close();
    two.close();
  });

  test("a narrowed interest is honoured whichever room the write came through", async () => {
    const server = await openServer();
    const one = (await server.room()).room;
    const two = (await server.room()).room;
    const a = peer(49, "acct_a", 49_000);
    const sa = await seated(one, a);
    const sb = await seated(two, peer(50, "acct_b", 50_000), { partitions: [ACME] });
    sa.send(eventFrame(await write(a, "n1", "one", GLOBEX)));
    expect(await until(() => answers(sa).length === 1)).toBe(true);
    await tick(40);
    expect(sb.ofKind("relayed")).toEqual([]);
    sa.send(eventFrame(await write(a, "n2", "two", ACME)));
    expect(await until(() => sb.ofKind("relayed").length === 1)).toBe(true);
    one.close();
    two.close();
  });
});
