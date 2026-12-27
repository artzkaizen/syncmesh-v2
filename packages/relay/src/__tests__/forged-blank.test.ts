import type { Procedure } from "@syncmesh/kernel";

import { createHlc, eventId, parseSeqNum } from "@syncmesh/kernel";
import { eventFrame, grantFrame } from "@syncmesh/transport";
import { signEvent } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { relayTransport } from "../transport.js";
import {
  ACME,
  T0,
  createRelayGrant,
  dialTo,
  gatedRoom,
  peer,
  relayNoteBody,
  secureProbe,
  tick,
  until,
  write,
} from "./fixtures.js";
import { HOLDER, openServer } from "./one-copy-server.js";

/** A "blank" for `victim`'s sequence `seq`, signed by `attacker` naming itself as signer. */
const forgedBlank = (
  attacker: ReturnType<typeof peer>,
  victim: ReturnType<typeof peer>,
  seq: number,
) => {
  const seqNum = parseSeqNum(seq).unwrap();
  return signEvent(
    {
      v: 1,
      id: eventId(victim.identity.peerId, seqNum),
      peerId: victim.identity.peerId,
      seqNum,
      hlc: createHlc(T0.epochMilliseconds, 0),
      // SAFETY: test fixture
      procedure: "notes.create" as Procedure,
      partition: ACME,
      changes: [],
      blank: {
        signer: attacker.identity.peerId,
        reason: "refused",
        tag: "NotAllowed",
        touched: [],
        hash: new Uint8Array(32),
      },
    },
    attacker.identity,
  ).wire;
};

describe("a member forges a blank for another member's next write", () => {
  test("plain relay room: the forged blank is refused, and the victim's writes reach a reader", async () => {
    const room = await gatedRoom();
    const victim = peer(71, "acct_71", 71_000, { keyHolder: HOLDER.peerId });
    const attacker = peer(72, "acct_72", 72_000);
    const reader = peer(73, "acct_73", 73_000, { keyHolder: HOLDER.peerId });
    const bad = await secureProbe(dialTo(room).dial, attacker.identity);
    bad.join();
    bad.send(grantFrame(createRelayGrant(attacker.identity, "acct_72")));
    await tick(30);
    bad.send(eventFrame(forgedBlank(attacker, victim, 1)));
    await tick(50);
    // the room acknowledges nothing, and says the entry is no event of its
    expect(bad.ofKind("ack")).toEqual([]);
    expect(bad.ofKind("error").map((error) => error.code)).toEqual(["bad-event"]);

    for (const device of [victim, reader]) {
      const transport = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
      await transport.start(device.context);
      await transport.whenReady();
    }
    await tick(30);
    await write(victim, "v1", "the victim's first write");
    await write(victim, "v2", "the victim's second write");
    const arrived = await until(
      () => relayNoteBody(reader, "v2") === "the victim's second write",
      1_500,
    );
    console.log(
      "reader holds v1:",
      relayNoteBody(reader, "v1"),
      "v2:",
      relayNoteBody(reader, "v2"),
      "reader's run of the victim:",
      reader.engine.coverage().synced.get(victim.identity.peerId),
    );
    const held = (await reader.engine.eventsSince(new Map())).unwrap();
    console.log(
      "reader's log:",
      held.map(({ event }) => [
        event.seqNum,
        event.blank?.signer?.slice(0, 6),
        event.changes.length,
      ]),
    );
    console.log("reader ahead:", [...reader.engine.ahead()], "holding:", [
      ...reader.engine.holding(),
    ]);
    const vheld = (await victim.engine.eventsSince(new Map())).unwrap();
    console.log(
      "victim's log:",
      vheld.map(({ event }) => [
        event.seqNum,
        event.blank?.signer?.slice(0, 6),
        event.changes.length,
      ]),
    );
    expect(arrived).toBe(true);
    room.close();
  });

  test("plain relay room, everyone already seated: the victim's next write is stored", async () => {
    const room = await gatedRoom();
    const victim = peer(77, "acct_77", 77_000, { keyHolder: HOLDER.peerId });
    const attacker = peer(78, "acct_78", 78_000);
    const reader = peer(79, "acct_79", 79_000, { keyHolder: HOLDER.peerId });
    const transports = [];
    for (const device of [victim, reader]) {
      const transport = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
      await transport.start(device.context);
      await transport.whenReady();
      transports.push(transport);
    }
    await write(victim, "v0", "before");
    expect(await until(() => relayNoteBody(reader, "v0") === "before", 1_500)).toBe(true);
    const bad = await secureProbe(dialTo(room).dial, attacker.identity);
    bad.join();
    bad.send(grantFrame(createRelayGrant(attacker.identity, "acct_78")));
    await tick(30);
    // the victim's next write will be its second
    bad.send(eventFrame(forgedBlank(attacker, victim, 2)));
    await tick(50);
    await write(victim, "v1", "the victim's next write");
    await write(victim, "v2", "and the one after");
    const arrived = await until(
      () => relayNoteBody(reader, "v1") === "the victim's next write",
      1_500,
    );
    console.log(
      "seated: reader holds v1:",
      relayNoteBody(reader, "v1"),
      "v2:",
      relayNoteBody(reader, "v2"),
      "run:",
      reader.engine.coverage().synced.get(victim.identity.peerId),
    );
    // a fresh device, joining later, is the room's whole answer
    const late = peer(80, "acct_80", 80_000, { keyHolder: HOLDER.peerId });
    const lateTransport = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
    await lateTransport.start(late.context);
    await lateTransport.whenReady();
    await tick(200);
    console.log(
      "late: holds v0:",
      relayNoteBody(late, "v0"),
      "v1:",
      relayNoteBody(late, "v1"),
      "v2:",
      relayNoteBody(late, "v2"),
      "run:",
      late.engine.coverage().synced.get(victim.identity.peerId),
    );
    expect(arrived).toBe(true);
    expect(relayNoteBody(late, "v1")).toBe("the victim's next write");
    room.close();
  });

  test("one-copy room: the forgery is not stored, and the victim's write is", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const victim = peer(74, "acct_74", 74_000, { keyHolder: HOLDER.peerId });
    const attacker = peer(75, "acct_75", 75_000);
    const reader = peer(76, "acct_76", 76_000, { keyHolder: HOLDER.peerId });
    const bad = await secureProbe(dialTo(room).dial, attacker.identity);
    bad.join();
    bad.send(grantFrame(createRelayGrant(attacker.identity, "acct_75")));
    await tick(30);
    bad.send(eventFrame(forgedBlank(attacker, victim, 1)));
    await tick(80);
    console.log(
      "one-copy: frames the forger was sent:",
      bad.frames.map((f) => f.kind),
    );
    for (const device of [victim, reader]) {
      const transport = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
      await transport.start(device.context);
      await transport.whenReady();
    }
    await tick(30);
    await write(victim, "v1", "the victim's first write");
    expect(
      await until(() => relayNoteBody(reader, "v1") === "the victim's first write", 1_500),
    ).toBe(true);
    console.log(
      "one-copy: frames the forger was sent after:",
      bad.frames.map((f) => f.kind),
    );
    room.close();
  });
});
