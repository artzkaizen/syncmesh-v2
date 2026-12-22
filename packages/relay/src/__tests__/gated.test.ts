import type { PartitionKey } from "@syncmesh/kernel";

import { entitledInterest, interestText } from "@syncmesh/engine";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { Temporal } from "@syncmesh/temporal";
import { eventFrame, grantFrame } from "@syncmesh/transport";
import { createIdentity, issueGrant, joinGrant, splitGrant } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { joinFrame } from "../frames.js";
import { createGrantCache } from "../grant-cache.js";
import { relayTransport } from "../transport.js";
import { REGRANTED, REVOKED, UNGRANTED } from "../trust.js";
import {
  ACME,
  GLOBEX,
  ISSUER,
  T0,
  relayNoteBody,
  relayChallenge,
  dialTo,
  fakeSocket,
  gatedRoom,
  createRelayGrant,
  peer,
  secureProbe,
  signedJoin,
  tick,
  until,
  write,
} from "./fixtures.js";

const later = (ms: number) => T0.add({ milliseconds: ms });

/** Whether a device's log holds any event of a partition — not a row, not a parked event, nothing. */
const holds = async (device: ReturnType<typeof peer>, partition: PartitionKey) =>
  (await device.engine.eventsSince(new Map()))
    .unwrap()
    .some((e) => e.event.partition === partition);

/** The author: granted both partitions, writing one row in each, on the room before anyone else. */
const authorIn = async (room: Awaited<ReturnType<typeof gatedRoom>>) => {
  const author = peer(40, "acct_author");
  const t = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
  await t.start(author.context);
  await t.whenReady();
  await tick(20);
  return { author, t };
};

describe("a grant-gated room (D40)", () => {
  test("serves a device only the partitions its grant names — catch-up and live alike", async () => {
    const room = await gatedRoom();
    const { author, t: ta } = await authorIn(room);
    await write(author, "a1", "acme one", ACME);
    await write(author, "g1", "globex secret", GLOBEX);
    await write(author, "a2", "acme two", ACME);
    await tick(30);

    const reader = peer(41, "acct_reader", 100, { partitions: [ACME] });
    const tr = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
    await tr.start(reader.context);
    await tr.whenReady();
    expect(await until(() => relayNoteBody(reader, "a2") === "acme two")).toBe(true);
    expect(relayNoteBody(reader, "a1")).toBe("acme one");
    expect(relayNoteBody(reader, "g1")).toBeUndefined();
    // the coverage names the entitlement, not the interest, so a wider grant later re-pages
    expect(reader.engine.coverage().scope).toBe(interestText(entitledInterest(undefined, [ACME])));

    // live: a globex write never reaches it, and the acme write after it still folds — the hole
    // the gate leaves in the author's run is accounted for, not a stall
    await write(author, "g2", "globex live", GLOBEX);
    await write(author, "a3", "acme three", ACME);
    expect(await until(() => relayNoteBody(reader, "a3") === "acme three")).toBe(true);
    expect(relayNoteBody(reader, "g2")).toBeUndefined();
    expect(await holds(reader, GLOBEX)).toBe(false);

    await ta.stop();
    await tr.stop();
    room.close();
  });

  test("an event the gate skips above a hole is told once the hole fills, before or after the seat", async () => {
    for (const before of [false, true]) {
      const room = await gatedRoom();
      const author = peer(40, "acct_author");
      // the author's run, carried in by a forwarder in the order it happened to hold them:
      // globex seq 2 first, so the room's run for the author has a hole under it
      const [a1, g2, a3] = [
        await write(author, "a1", "acme one", ACME),
        await write(author, "g2", "globex", GLOBEX),
        await write(author, "a3", "acme three", ACME),
      ];
      const forwarder = peer(44, "acct_fwd");
      const probe = await secureProbe(dialTo(room).dial, forwarder.identity);
      probe.join();
      probe.send(grantFrame(createRelayGrant(forwarder.identity, "acct_fwd")));
      probe.send(grantFrame(createRelayGrant(author.identity, "acct_author")));
      await tick(30);

      const reader = peer(41, "acct_reader", 100, { partitions: [ACME] });
      const tr = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
      const seat = async () => {
        await tr.start(reader.context);
        await tr.whenReady();
        await tick(40);
      };
      if (!before) await seat();
      probe.send(eventFrame(g2));
      await tick(30);
      if (before) await seat();
      probe.send(eventFrame(a1));
      await tick(30);
      probe.send(eventFrame(a3));

      expect(await until(() => relayNoteBody(reader, "a3") === "acme three")).toBe(true);
      expect(relayNoteBody(reader, "a1")).toBe("acme one");
      expect(relayNoteBody(reader, "g2")).toBeUndefined();
      expect(await holds(reader, GLOBEX)).toBe(false);

      await tr.stop();
      probe.close();
      room.close();
    }
  });

  test("a hole filled by an event the gate also skips tells the reach above it", async () => {
    const room = await gatedRoom();
    const author = peer(40, "acct_author");
    const [a1, g2, g3, a4] = [
      await write(author, "a1", "acme one", ACME),
      await write(author, "g2", "globex two", GLOBEX),
      await write(author, "g3", "globex three", GLOBEX),
      await write(author, "a4", "acme four", ACME),
    ];
    const forwarder = peer(44, "acct_fwd");
    const probe = await secureProbe(dialTo(room).dial, forwarder.identity);
    probe.join();
    probe.send(grantFrame(createRelayGrant(forwarder.identity, "acct_fwd")));
    probe.send(grantFrame(createRelayGrant(author.identity, "acct_author")));
    await tick(30);

    const reader = peer(41, "acct_reader", 100, { partitions: [ACME] });
    const tr = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
    await tr.start(reader.context);
    await tr.whenReady();
    await tick(40);
    // g3 lands above a hole; a1 is sent; g2 fills the hole and is passed over itself
    for (const event of [g3, a1, g2, a4]) {
      probe.send(eventFrame(event));
      await tick(30);
    }

    expect(await until(() => relayNoteBody(reader, "a4") === "acme four")).toBe(true);
    expect(relayNoteBody(reader, "a1")).toBe("acme one");
    expect(relayNoteBody(reader, "g2")).toBeUndefined();
    expect(relayNoteBody(reader, "g3")).toBeUndefined();

    await tr.stop();
    probe.close();
    room.close();
  });

  test("a held join is seated by its ticket arriving on another socket, before the wait is up", async () => {
    const room = await gatedRoom({
      trust: { issuers: [ISSUER.peerId], wait: Temporal.Duration.from({ seconds: 5 }) },
    });
    const { author, t: ta } = await authorIn(room);
    await write(author, "a1", "acme one", ACME);
    await tick(20);

    // the reader holds no grant of its own to send: its join waits on a ticket from elsewhere
    const reader = peer(41, "acct_reader", 100, { granted: false });
    // it re-joins once seated, when its own grant arrives and changes what it may read
    const tr = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
    await tr.start(reader.context);
    await tick(40);
    expect(relayNoteBody(reader, "a1")).toBeUndefined();

    const forwarder = peer(44, "acct_fwd");
    const probe = await secureProbe(dialTo(room).dial, forwarder.identity);
    probe.join();
    probe.send(grantFrame(createRelayGrant(forwarder.identity, "acct_fwd")));
    probe.send(
      grantFrame(createRelayGrant(reader.identity, "acct_reader", { partitions: [ACME] })),
    );
    expect(await until(() => relayNoteBody(reader, "a1") === "acme one", 1000)).toBe(true);

    await ta.stop();
    await tr.stop();
    probe.close();
    room.close();
  });

  test("a device with no grant is refused as ungranted and is sent no event", async () => {
    const room = await gatedRoom();
    const { author, t: ta } = await authorIn(room);
    await write(author, "a1", "acme one", ACME);
    await tick(20);

    const stranger = peer(42, "acct_stranger", 100, { granted: false });
    const ts = relayTransport({ dial: dialTo(room).dial, reconnectMs: 1000 });
    await ts.start(stranger.context);
    await tick(150);
    expect(relayNoteBody(stranger, "a1")).toBeUndefined();
    expect((await stranger.engine.eventsSince(new Map())).unwrap()).toHaveLength(0);

    await ta.stop();
    await ts.stop();
    room.close();
  });

  test("the refusal is the typed `ungranted`, sent before the socket closes, and no page comes first", async () => {
    const room = await gatedRoom({ versions: [2] });
    const socket = fakeSocket();
    const conn = room.connect(socket.socket);
    const stranger = createIdentity(seed(43)).unwrap();
    conn.receive(signedJoin(stranger, relayChallenge(socket)));
    await tick(120);
    expect(socket.ofKind("hello")).toHaveLength(0);
    expect(socket.ofKind("page")).toHaveLength(0);
    expect(socket.ofKind("error").map((f) => f.code)).toEqual([UNGRANTED]);
    expect(socket.closedWith).toEqual([UNGRANTED]);
    room.close();
  });

  test("a grant from an issuer the room does not trust seats nobody", async () => {
    const room = await gatedRoom({ versions: [2] });
    const rogue = createIdentity(seed(99)).unwrap();
    const device = createIdentity(seed(44)).unwrap();
    const forged = issueGrant(rogue, {
      account: "acct_x",
      device: device.peerId,
      partitions: [ACME, GLOBEX],
      validFor: Temporal.Duration.from({ days: 1 }),
      now: T0,
    });
    const socket = fakeSocket();
    const conn = room.connect(socket.socket);
    conn.receive(signedJoin(device, relayChallenge(socket)));
    conn.receive(grantFrame(forged));
    await tick(120);
    expect(socket.ofKind("hello")).toHaveLength(0);
    expect(socket.ofKind("error").map((f) => f.code)).toEqual([UNGRANTED]);
    room.close();
  });

  test("a bare join naming a granted device is refused unproven, never seated under its grant", async () => {
    // an operator listing 1 takes a bare join on trust in an open room; a gated room cannot,
    // because the seat is the grant the room holds for whichever key the join names
    const room = await gatedRoom({ versions: [1] });
    const device = createIdentity(seed(50)).unwrap();
    const owner = fakeSocket();
    const own = room.connect(owner.socket);
    own.receive(signedJoin(device, relayChallenge(owner), new Map(), undefined, [1, 2]));
    own.receive(grantFrame(createRelayGrant(device, "acct_d")));
    await tick(20);
    expect(owner.ofKind("hello")).toHaveLength(1);

    const impostor = fakeSocket();
    room.connect(impostor.socket).receive(joinFrame([1], device.peerId, new Map()));
    await tick(20);
    expect(impostor.ofKind("hello")).toHaveLength(0);
    expect(impostor.ofKind("page")).toHaveLength(0);
    expect(impostor.ofKind("error").map((f) => f.code)).toEqual(["unproven"]);
    room.close();
  });

  test("a forged later grant cannot evict a device's real one", async () => {
    const grants = createGrantCache();
    const room = await gatedRoom({ grants });
    const { author, t: ta } = await authorIn(room);
    await write(author, "a1", "acme one", ACME);
    await tick(20);
    const reader = peer(45, "acct_reader", 100, { partitions: [ACME] });
    const tr = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
    await tr.start(reader.context);
    await tr.whenReady();
    expect(await until(() => relayNoteBody(reader, "a1") === "acme one")).toBe(true);

    // a stranger mints a "newer" grant for the reader, signed by nobody the room trusts
    const rogue = createIdentity(seed(98)).unwrap();
    const forged = issueGrant(rogue, {
      account: "acct_reader",
      device: reader.identity.peerId,
      partitions: [],
      validFor: Temporal.Duration.from({ days: 1 }),
      now: later(60_000),
    });
    // behind a join, as any device's grants come: before one the room reads nothing
    const probe = await secureProbe(dialTo(room).dial, createIdentity(seed(97)).unwrap());
    probe.join();
    probe.send(grantFrame(forged));
    // and one carried beside a record the issuer did sign, which by itself would be believed
    const real = splitGrant(reader.grants.wire(reader.identity.peerId) ?? forged).unwrap();
    probe.send(grantFrame(joinGrant([...real, ...splitGrant(forged).unwrap()])));
    await tick(40);
    const held = grants.wire(reader.identity.peerId);
    expect(held).toEqual(reader.grants.wire(reader.identity.peerId));
    await write(author, "a2", "acme two", ACME);
    expect(await until(() => relayNoteBody(reader, "a2") === "acme two")).toBe(true);

    await ta.stop();
    await tr.stop();
    room.close();
  });
});

describe("revocation at the room (D40)", () => {
  /** A reader granted both partitions, caught up on a room whose author writes in both. */
  const caughtUpReader = async () => {
    const room = await gatedRoom();
    const { author, t: ta } = await authorIn(room);
    await write(author, "a1", "acme one", ACME);
    await write(author, "g1", "globex one", GLOBEX);
    await tick(20);
    const reader = peer(46, "acct_reader");
    const tr = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
    await tr.start(reader.context);
    await tr.whenReady();
    expect(await until(() => relayNoteBody(reader, "g1") === "globex one")).toBe(true);
    return { room, author, ta, reader, tr };
  };

  const narrowed = (
    partitions: readonly PartitionKey[],
    at: number,
    device: ReturnType<typeof peer>,
  ) =>
    createRelayGrant(device.identity, "acct_reader", {
      partitions,
      now: later(at),
      replaces: device.grants.wire(device.identity.peerId),
    });

  test("a narrower grant closes the reader's socket; after it re-joins, nothing of the dropped partition reaches it", async () => {
    const { room, author, ta, reader, tr } = await caughtUpReader();
    // the authority re-issues the reader's grant without globex; it travels to the room
    author.grants.register(narrowed([ACME], 1000, reader)).unwrap();
    expect(
      await until(() => reader.grants.get(reader.identity.peerId)?.partitions.length === 1),
    ).toBe(true);
    await write(author, "g2", "globex after", GLOBEX);
    await write(author, "a2", "acme after", ACME);
    expect(await until(() => relayNoteBody(reader, "a2") === "acme after")).toBe(true);
    await tick(50);
    expect(relayNoteBody(reader, "g2")).toBeUndefined();
    // the only globex event it holds is the one written before the cut
    const globex = (await reader.engine.eventsSince(new Map()))
      .unwrap()
      .filter((e) => e.event.partition === GLOBEX);
    expect(globex).toHaveLength(1);
    // what it read before the cut it keeps: no scheme undoes a read
    expect(relayNoteBody(reader, "g1")).toBe("globex one");

    await ta.stop();
    await tr.stop();
    room.close();
  });

  test("the socket is told why: revoked for a narrower grant, regranted for a wider one", async () => {
    const room = await gatedRoom({ versions: [2] });
    const device = createIdentity(seed(47)).unwrap();

    const first = fakeSocket();
    const one = room.connect(first.socket);
    one.receive(signedJoin(device, relayChallenge(first)));
    const wide = createRelayGrant(device, "acct_d", { partitions: [ACME, GLOBEX] });
    one.receive(grantFrame(wide));
    await tick(20);
    expect(first.ofKind("hello")).toHaveLength(1);
    const narrow = { partitions: [ACME], now: later(1000), replaces: wide };
    one.receive(grantFrame(createRelayGrant(device, "acct_d", narrow)));
    expect(first.ofKind("error").map((f) => f.code)).toEqual([REVOKED]);

    const second = fakeSocket();
    const two = room.connect(second.socket);
    two.receive(signedJoin(device, relayChallenge(second)));
    await tick(20);
    // seated straight away under the grant the room already holds
    expect(second.ofKind("hello")).toHaveLength(1);
    two.receive(
      grantFrame(
        createRelayGrant(device, "acct_d", { partitions: [ACME, GLOBEX], now: later(2000) }),
      ),
    );
    expect(second.ofKind("error").map((f) => f.code)).toEqual([REGRANTED]);
    room.close();
  });

  test("a wider grant re-pages what the narrower one kept out", async () => {
    const room = await gatedRoom();
    const { author, t: ta } = await authorIn(room);
    await write(author, "a1", "acme one", ACME);
    await write(author, "g1", "globex one", GLOBEX);
    await tick(20);
    const reader = peer(48, "acct_reader", 100, { partitions: [ACME] });
    const tr = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
    await tr.start(reader.context);
    await tr.whenReady();
    expect(await until(() => relayNoteBody(reader, "a1") === "acme one")).toBe(true);
    expect(relayNoteBody(reader, "g1")).toBeUndefined();

    author.grants
      .register(
        createRelayGrant(reader.identity, "acct_reader", {
          partitions: [ACME, GLOBEX],
          now: later(1000),
        }),
      )
      .unwrap();
    expect(await until(() => relayNoteBody(reader, "g1") === "globex one")).toBe(true);

    await ta.stop();
    await tr.stop();
    room.close();
  });

  test("a grant that lapses stops fan-out to its socket and hangs up", async () => {
    let now = T0;
    const room = await gatedRoom({ now: () => now });
    const { author, t: ta } = await authorIn(room);
    const reader = peer(49, "acct_reader");
    const tr = relayTransport({ dial: dialTo(room).dial, reconnectMs: 5000 });
    await tr.start(reader.context);
    await tr.whenReady();
    await write(author, "a1", "acme one", ACME);
    expect(await until(() => relayNoteBody(reader, "a1") === "acme one")).toBe(true);

    // a day and a minute on: the author's own grant is past too, but its write still reaches the
    // room — the gate is on reading, and this socket's ticket has run out
    now = T0.add({ hours: 24, minutes: 1 });
    await write(author, "a2", "acme two", ACME);
    await tick(80);
    expect(relayNoteBody(reader, "a2")).toBeUndefined();

    await ta.stop();
    await tr.stop();
    room.close();
  });

  test("a grant renewed before it lapses keeps the socket past the old expiry", async () => {
    let now = T0;
    const room = await gatedRoom({ now: () => now });
    const { author, t: ta } = await authorIn(room);
    const reader = peer(49, "acct_reader");
    const tr = relayTransport({ dial: dialTo(room).dial, reconnectMs: 5000 });
    await tr.start(reader.context);
    await tr.whenReady();
    await write(author, "a1", "acme one", ACME);
    expect(await until(() => relayNoteBody(reader, "a1") === "acme one")).toBe(true);

    // 23 hours on, both renew for a fresh day, naming the same partitions; the reader's travels
    // to the room on its own socket
    now = T0.add({ hours: 23 });
    reader.grants.register(createRelayGrant(reader.identity, "acct_reader", { now })).unwrap();
    author.grants.register(createRelayGrant(author.identity, "acct_author", { now })).unwrap();
    await tick(40);

    // past the first grant's expiry: the reconnect delay is longer than the wait below, so a
    // hang-up would show as a missed write
    now = T0.add({ hours: 24, minutes: 1 });
    await write(author, "a2", "acme two", ACME);
    expect(await until(() => relayNoteBody(reader, "a2") === "acme two", 400)).toBe(true);

    await ta.stop();
    await tr.stop();
    room.close();
  });
});
