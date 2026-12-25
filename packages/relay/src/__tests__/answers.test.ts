import type { PartitionKey } from "@syncmesh/kernel";

import { eventFrame, grantFrame } from "@syncmesh/transport";
import { issueAnswer, signEvent, verifyAnswer } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { relayTransport } from "../transport.js";
import {
  ACME,
  GLOBEX,
  T0,
  createRelayGrant,
  dialTo,
  editNote,
  peer,
  relayNoteBody,
  secureProbe,
  tick,
  until,
  write,
} from "./fixtures.js";
import { HOLDER, openServer } from "./one-copy-server.js";

/**
 * The key holder's answer to every write, and what becomes of a write it does not take
 * (plan/api-redesign.md, 15.1 parts 4 and 5, trial T2): the real room, the real engine over
 * one-copy stores in memory, and devices that believe the server's key.
 */
type Server = Awaited<ReturnType<typeof openServer>>;
type Room = Awaited<ReturnType<Server["room"]>>["room"];

/** A device that believes the server as its key holder, on one room over a real relay transport. */
const device = async (
  room: Room,
  n: number,
  partitions: readonly PartitionKey[] = [ACME, GLOBEX],
) => {
  const joined = peer(n, `acct_${n}`, 100 + n * 1_000, { partitions, keyHolder: HOLDER.peerId });
  const transport = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
  await transport.start(joined.context);
  await transport.whenReady();
  await tick(20);
  return { ...joined, transport };
};

/** A scripted socket seated as `who`: what it is sent stays readable frame by frame. */
const seated = async (room: Room, who: ReturnType<typeof peer>) => {
  const probe = await secureProbe(dialTo(room).dial, who.identity);
  probe.join();
  probe.send(grantFrame(createRelayGrant(who.identity, "acct_probe")));
  await tick(30);
  return probe;
};
const answersOn = (probe: Awaited<ReturnType<typeof seated>>) =>
  probe.ofKind("answer").map((frame) => verifyAnswer(frame.wire).unwrap());
const said = (probe: Awaited<ReturnType<typeof seated>>) =>
  answersOn(probe).map((a) => (a.tag === undefined ? a.verdict : `${a.verdict}:${a.tag}`));

const verdicts = (author: { readonly told: readonly { verdict: string; tag?: string }[] }) =>
  author.told.map((answer) =>
    answer.tag === undefined ? answer.verdict : `${answer.verdict}:${answer.tag}`,
  );

describe("the answer after judgement (plan/api-redesign.md, 15.1 T2)", () => {
  test("a write the server takes is answered accepted, under the server's key, once it is stored", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const author = await device(room, 51);
    await write(author, "a1", "acme one");
    expect(await until(() => author.told.length === 1)).toBe(true);
    expect(author.told[0]).toMatchObject({ verdict: "accepted", signer: HOLDER.peerId, seq: 1 });
    // the answer was made after the commit: the event is in the server's table by now
    expect(await server.stored()).toBe(1);
    room.close();
  });

  test("a refused write reads refused, becomes a blank everywhere, and the same device's next write is accepted", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const author = await device(room, 52);
    const reader = await device(room, 53);
    await write(author, "a1", "kept");
    server.forbidden.add("forbidden");
    const refused = await editNote(author, "a1", "forbidden");
    expect(relayNoteBody(author, "a1")).toBe("forbidden");
    expect(await until(() => verdicts(author).includes("refused:NotAllowed"))).toBe(true);
    // the blank displaces the write on its author's own device, and the row is as the server holds it
    expect(await until(() => relayNoteBody(author, "a1") === "kept")).toBe(true);
    const blanks = (await author.engine.blanksBy(author.identity.peerId)).unwrap();
    expect(blanks.map(({ event }) => [event.id, event.blank?.signer, event.blank?.tag])).toEqual([
      [refused.id, HOLDER.peerId, "NotAllowed"],
    ]);
    // the next write is not stalled behind it, on the server or on another device (H2)
    await write(author, "a2", "next");
    expect(await until(() => relayNoteBody(reader, "a2") === "next")).toBe(true);
    expect(await until(() => verdicts(author).at(-1) === "accepted")).toBe(true);
    expect(Number(reader.engine.coverage().synced.get(author.identity.peerId))).toBe(3);
    expect(relayNoteBody(reader, "a1")).toBe("kept");
    // the reader holds the blank in the write's place, and never held the write
    const held = (await reader.engine.blanksBy(author.identity.peerId)).unwrap();
    expect(held).toHaveLength(1);
    room.close();
  });

  test("an edit that arrives before its row's insert waits, and is accepted when the row arrives", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const reader = await device(room, 54);
    // Ada inserts a row with no path to the server; Bob, beside her, is handed it and edits it
    const ada = peer(55, "acct_55", 55_000);
    const inserted = await write(ada, "n1", "Ada's");
    const bob = peer(56, "acct_56", 56_000);
    const [handed] = (await ada.engine.eventsSince(new Map())).unwrap();
    if (handed === undefined) throw new Error("fixture: Ada wrote nothing");
    (await bob.engine.receive(handed)).unwrap();
    const edited = signEvent(await editNote(bob, "n1", "Bob's edit"), bob.identity).wire;
    // Bob reaches the server first, with his edit alone: the server holds no such row
    const link = await seated(room, bob);
    link.send(eventFrame(edited));
    expect(await until(() => said(link).length === 1)).toBe(true);
    expect(said(link)).toEqual(["waiting:row-not-arrived"]);
    expect(server.rooms.kept.counts().get(String(ACME))?.events).toBe(1);
    expect(await server.stored()).toBe(0);
    expect(relayNoteBody(reader, "n1")).toBeUndefined();
    // the row arrives, carried in by Bob: the edit is judged again, stored and answered
    link.send(grantFrame(createRelayGrant(ada.identity, "acct_55")));
    link.send(eventFrame(inserted));
    // Bob is told both answers: his own, and Ada's, whose write he carried in for her
    expect(await until(() => said(link).filter((v) => v === "accepted").length === 2)).toBe(true);
    expect(answersOn(link).map((a) => a.author)).toContain(ada.identity.peerId);
    expect(await server.stored()).toBe(2);
    expect(server.rooms.kept.counts().size).toBe(0);
    expect(await until(() => relayNoteBody(reader, "n1") === "Bob's edit")).toBe(true);
    room.close();
  });

  test("an edit of a row whose own insert was refused is refused too: that row is not on its way", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const author = await device(room, 58);
    server.forbidden.add("forbidden");
    await write(author, "n1", "forbidden");
    expect(await until(() => verdicts(author).includes("refused:NotAllowed"))).toBe(true);
    await tick(40);
    // this device no longer holds the row either, so it writes the row again in part
    await editNote(author, "n1", "an edit");
    expect(
      await until(() => verdicts(author).filter((v) => v.startsWith("refused")).length === 2),
    ).toBe(true);
    expect(server.rooms.kept.counts().size).toBe(0);
    room.close();
  });

  test("a write offered again is answered again: accepted, or refused with its blank", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const author = peer(59, "acct_59", 59_000);
    const kept = await write(author, "k1", "kept");
    server.forbidden.add("forbidden");
    const refused = await write(author, "r1", "forbidden");
    const first = await seated(room, author);
    first.send(eventFrame(kept));
    first.send(eventFrame(refused));
    expect(await until(() => said(first).length === 2)).toBe(true);
    // the answers were lost with the socket: the device offers both writes again on its next
    const second = await seated(room, author);
    second.send(eventFrame(kept));
    second.send(eventFrame(refused));
    expect(await until(() => said(second).length === 2)).toBe(true);
    expect([...said(second)].sort()).toEqual(["accepted", "refused:NotAllowed"]);
    // the refusal comes with the blank, and the write it rules out is not acknowledged as held
    expect(second.ofKind("relayed")).toHaveLength(1);
    expect(second.ofKind("ack")).toHaveLength(1);
    expect(await server.stored()).toBe(2);
    room.close();
  });
});

describe("what waits is kept in the database, inside a budget (15.1 part 5)", () => {
  test("over the budget the device holding the most gives up its oldest, which is answered `later`", async () => {
    const server = await openServer({ events: 3, bytes: 1_000_000 });
    const { room } = await server.room(ACME);
    const hog = peer(61, "acct_61", 61_000);
    const other = peer(62, "acct_62", 62_000);
    const hogLink = await seated(room, hog);
    const otherLink = await seated(room, other);
    server.refusing.add(ACME);
    otherLink.send(eventFrame(await write(other, "o1", "waits")));
    for (const n of [1, 2, 3]) hogLink.send(eventFrame(await write(hog, `h${n}`, "waits")));
    expect(await until(() => said(hogLink).length === 4)).toBe(true);
    // three wait; the fourth write pushed the hog's own oldest out, never the other device's
    expect(said(hogLink)).toEqual(["waiting:access", "waiting:access", "waiting:access", "later"]);
    expect(said(otherLink)).toEqual(["waiting:access"]);
    expect(server.rooms.kept.counts().get(String(ACME))?.events).toBe(3);
    const dropped = answersOn(hogLink).at(-1);
    expect(Number(dropped?.seq)).toBe(1);
    // what was dropped is held nowhere: sent again once there is room, it is judged like any write
    server.refusing.delete(ACME);
    await server.rooms.retry({ author: hog.identity.peerId });
    await server.rooms.retry({ author: other.identity.peerId });
    expect(await until(() => server.rooms.kept.counts().size === 0)).toBe(true);
    expect(await server.stored()).toBe(3);
    room.close();
  });
});

describe("an answer a device does not believe", () => {
  test("signed by anyone but its key holder, an answer is dropped and changes nothing", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const author = await device(room, 63);
    await write(author, "a1", "acme one");
    expect(await until(() => author.told.length === 1)).toBe(true);
    const request = { author: author.identity.peerId, seq: author.told[0]!.seq, now: T0 };
    const forged = issueAnswer(author.identity, {
      ...request,
      verdict: "refused",
      tag: "NotAllowed",
    });
    expect(author.context.answers?.take(forged)).toMatch(/not this device's key holder/);
    expect(author.context.answers?.take(Uint8Array.of(1, 2, 3))).toMatch(/did not verify/);
    // a replay of the key holder's own older answer is taken, and is no news: one answer per run
    const genuine = issueAnswer(HOLDER, { ...request, verdict: "accepted" });
    expect(author.context.answers?.take(genuine)).toBeUndefined();
    expect(verdicts(author)).toEqual(["accepted", "accepted"]);
    room.close();
  });
});
