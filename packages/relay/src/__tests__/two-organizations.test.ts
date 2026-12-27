import type { PartitionKey, PeerId } from "@syncmesh/kernel";

import { parseSchemaVersion, parseSeqNum } from "@syncmesh/kernel";
import { cursorsFrame, eventFrame, grantFrame } from "@syncmesh/transport";
import { decodeAndVerify, hexToBytes, verifyAnswer } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import type { RelayFrame } from "../frames.js";

import { relayTransport } from "../transport.js";
import {
  ACME,
  GLOBEX,
  createRelayGrant,
  dialTo,
  peer,
  relayNoteBody,
  secureProbe,
  tick,
  until,
  write,
} from "./fixtures.js";
import { HOLDER, openServer } from "./one-copy-server.js";

/**
 * Two organizations on one server (plan/api-redesign.md, 15.1 trial T3): the real rooms, each a
 * slice of the one log of a real engine, and devices of each organization on scripted sockets
 * whose every frame is read.
 */
type Server = Awaited<ReturnType<typeof openServer>>;
type Room = Awaited<ReturnType<Server["room"]>>["room"];

/** A device of the organizations named, with the grant a server would have issued it. */
const member = (n: number, partitions: readonly PartitionKey[]) => {
  const device = peer(n, `acct_${n}`, 100 + n * 1_000, { partitions, keyHolder: HOLDER.peerId });
  const grant = createRelayGrant(device.identity, `acct_${n}`, { partitions });
  return { ...device, grant };
};

/** A scripted socket seated as `who`, every frame it is sent kept. */
const seated = async (room: Room, who: ReturnType<typeof member>) => {
  const probe = await secureProbe(dialTo(room).dial, who.identity);
  probe.join();
  probe.send(grantFrame(who.grant));
  await tick(30);
  return probe;
};

/* oxlint-disable anti-slop/no-unknown-parameters -- a decoded frame is walked whatever it holds */
/** Whether anything inside a decoded frame names `device`: as text, or as its key's bytes. */
const names = (value: unknown, device: PeerId): boolean => {
  const key = hexToBytes(device).unwrap();
  const inBytes = (bytes: Uint8Array): boolean => {
    for (let at = 0; at + key.length <= bytes.length; at += 1)
      if (key.every((byte, i) => bytes[at + i] === byte)) return true;
    return false;
  };
  const walk = (node: unknown): boolean => {
    if (node instanceof Uint8Array) return inBytes(node);
    if (node instanceof Map) return [...node].some(([name, held]) => walk(name) || walk(held));
    if (Array.isArray(node) || node instanceof Set) return [...node].some(walk);
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a frame's leaves are read as they are
    if (typeof node === "string") return node.includes(device);
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a frame's leaves are read as they are
    if (node !== null && typeof node === "object") return Object.values(node).some(walk);
    return false;
  };
  return walk(value);
};
/* oxlint-enable anti-slop/no-unknown-parameters */

const naming = (frames: readonly RelayFrame[], device: PeerId) =>
  frames.filter((frame) => names(frame, device)).map((frame) => frame.kind);

describe("two organizations on one server (15.1 T3)", () => {
  test("no frame sent to a device of one names a device or an event of the other", async () => {
    const server = await openServer();
    const acme = (await server.room(ACME)).room;
    const globex = (await server.room(GLOBEX)).room;
    const anna = member(81, [ACME]);
    const gus = member(82, [GLOBEX]);
    const both = member(83, [ACME, GLOBEX]);
    // the server issued every one of these, and its own seat hands what it holds to each room
    for (const device of [anna, gus, both]) server.grants.register(device.grant).unwrap();

    const annaSocket = await seated(acme, anna);
    const gusSocket = await seated(globex, gus);
    const bothInAcme = await seated(acme, both);
    const bothInGlobex = await seated(globex, both);
    // each writes where it may; the one in both writes in both, and one write of Gus is refused
    annaSocket.send(eventFrame(await write(anna, "a1", "acme one", ACME)));
    gusSocket.send(eventFrame(await write(gus, "g1", "globex one", GLOBEX)));
    bothInAcme.send(eventFrame(await write(both, "b1", "in acme", ACME)));
    bothInGlobex.send(eventFrame(await write(both, "b2", "in globex", GLOBEX)));
    server.forbidden.add("forbidden");
    gusSocket.send(eventFrame(await write(gus, "g2", "forbidden", GLOBEX)));
    gusSocket.send(eventFrame(await write(gus, "g3", "globex three", GLOBEX)));
    expect(await until(() => gusSocket.ofKind("answer").length === 3)).toBe(true);
    expect(await until(() => annaSocket.ofKind("answer").length === 1)).toBe(true);
    await tick(80);
    // a late device of each, so catch-up, grants and positions are read as well as live traffic
    const lateAnna = await seated(acme, member(84, [ACME]));
    const lateGus = await seated(globex, member(85, [GLOBEX]));
    await tick(80);

    for (const socket of [annaSocket, lateAnna]) {
      expect(socket.frames.length).toBeGreaterThan(1);
      expect(naming(socket.frames, gus.identity.peerId)).toEqual([]);
    }
    for (const socket of [gusSocket, lateGus])
      expect(naming(socket.frames, anna.identity.peerId)).toEqual([]);
    // and the frames do carry what is theirs: the control for the scan above
    expect(naming(lateAnna.frames, anna.identity.peerId).length).toBeGreaterThan(0);
    expect(naming(lateGus.frames, gus.identity.peerId).length).toBeGreaterThan(0);
    // the device in both is named in each, by its own writes there and nothing more: its globex
    // write is in no frame an acme device was sent
    const globexWrite = lateGus
      .ofKind("page")
      .flatMap((page) => page.events)
      .concat(lateGus.ofKind("rows").map((rows) => rows.page));
    expect(globexWrite.length).toBeGreaterThan(0);
    const acmeBytes = [...annaSocket.frames, ...lateAnna.frames];
    expect(JSON.stringify(acmeBytes.map((frame) => frame.kind))).not.toContain("globex");
    for (const frame of acmeBytes) {
      if (frame.kind !== "relayed" && frame.kind !== "page") continue;
      const wires = frame.kind === "relayed" ? [frame.wire] : frame.events;
      for (const wire of wires) expect(new TextDecoder().decode(wire)).not.toContain("org:globex");
    }
    acme.close();
    globex.close();
  });

  test("a device in both organizations shares only the reader's authors on join and in live cursor reports", async () => {
    const server = await openServer();
    const acme = (await server.room(ACME)).room;
    const anna = member(71, [ACME]);
    const gus = member(72, [GLOBEX]);
    const known = member(74, [ACME]);
    const both = member(73, [ACME, GLOBEX]);
    const reader = await seated(acme, anna);
    await seated(acme, known);
    const writer = await secureProbe(dialTo(acme).dial, both.identity);
    const one = parseSeqNum(1).unwrap();
    const three = parseSeqNum(3).unwrap();
    const version = parseSchemaVersion(12).unwrap();
    const peers = [anna.identity.peerId, gus.identity.peerId, known.identity.peerId];
    const held = new Map(peers.map((peer) => [peer, one]));
    writer.join(held);
    writer.send(grantFrame(both.grant));
    const reports = () =>
      reader
        .ofKind("session")
        .flatMap(({ frame }) =>
          frame.kind === "cursors" && frame.from === both.identity.peerId ? [frame] : [],
        );
    expect(await until(() => reports().length === 1)).toBe(true);
    writer.send(
      cursorsFrame(
        both.identity.peerId,
        held,
        new Map(peers.map((peer) => [peer, [three]])),
        held,
        version,
      ),
    );
    expect(await until(() => reports().length === 2)).toBe(true);
    const [joined, live] = reports();
    expect(joined?.cursors.get(anna.identity.peerId)).toBe(one);
    expect(joined?.cursors.get(known.identity.peerId)).toBe(one);
    expect(live?.schemaVersion).toBe(version);
    expect(live?.cursors.get(anna.identity.peerId)).toBe(one);
    expect(live?.ahead?.get(anna.identity.peerId)).toEqual([three]);
    expect(live?.floor?.get(anna.identity.peerId)).toBe(one);
    expect(naming(reader.frames, gus.identity.peerId)).toEqual([]);
    acme.close();
  });

  test("a person in both, with one write waiting in one, does not stall the other", async () => {
    const server = await openServer();
    const acme = (await server.room(ACME)).room;
    const globex = (await server.room(GLOBEX)).room;
    const anna = member(86, [ACME]);
    const both = member(87, [ACME, GLOBEX]);
    const reader = relayTransport({ dial: dialTo(acme).dial, reconnectMs: 10 });
    await reader.start(anna.context);
    await reader.whenReady();
    const inAcme = await seated(acme, both);
    const inGlobex = await seated(globex, both);
    // the person's globex write waits; their next write, in acme, is judged and stored at once
    server.refusing.add(GLOBEX);
    inGlobex.send(eventFrame(await write(both, "g1", "waits in globex", GLOBEX)));
    expect(await until(() => inGlobex.ofKind("answer").length === 1)).toBe(true);
    inAcme.send(eventFrame(await write(both, "a1", "goes on in acme", ACME)));
    const answers = () =>
      [...inAcme.ofKind("answer"), ...inGlobex.ofKind("answer")].map((frame) => {
        const answer = verifyAnswer(frame.wire).unwrap();
        return `${answer.seq}:${answer.verdict}`;
      });
    expect(await until(() => answers().includes("2:accepted"))).toBe(true);
    expect(answers()).toContain("1:waiting");
    // a device of acme alone is sent the acme write and holds it, past the write that waits
    expect(await until(() => relayNoteBody(anna, "a1") === "goes on in acme")).toBe(true);
    expect(Number(anna.engine.coverage().synced.get(both.identity.peerId))).toBe(2);
    // and when the wait ends the globex write is stored too, with nothing sent again
    server.refusing.delete(GLOBEX);
    await server.rooms.retry({ author: both.identity.peerId });
    expect(await until(() => answers().includes("1:accepted"))).toBe(true);
    expect(await server.stored()).toBe(2);
    acme.close();
    globex.close();
  });

  test.each(["first", "last"])(
    "a reader in both folds Acme with the Globex wait arriving %s",
    async (order) => {
      const server = await openServer();
      const acme = (await server.room(ACME)).room;
      const globex = (await server.room(GLOBEX)).room;
      const both = member(88, [ACME, GLOBEX]);
      const other = member(89, [ACME, GLOBEX]);
      const reader = relayTransport({ dial: dialTo(acme).dial, reconnectMs: 10 });
      await reader.start(other.context);
      await reader.whenReady();
      const inAcme = await seated(acme, both);
      const inGlobex = await seated(globex, both);
      server.refusing.add(GLOBEX);
      const waiting = eventFrame(await write(both, "g1", "waits in globex", GLOBEX));
      const author = both.identity.peerId;
      if (order === "first") {
        inGlobex.send(waiting);
        expect(await until(() => inGlobex.ofKind("answer").length === 1)).toBe(true);
      }
      inAcme.send(eventFrame(await write(both, "a1", "goes on in acme", ACME)));
      if (order === "last") {
        expect(await until(() => inAcme.ofKind("ack").length === 1)).toBe(true);
        await tick(40);
        expect(relayNoteBody(other, "a1")).toBeUndefined();
        inGlobex.send(waiting);
      }
      expect(await until(() => relayNoteBody(other, "a1") === "goes on in acme", 1_000)).toBe(true);
      expect(other.engine.coverage().synced.has(author)).toBe(false);
      expect(other.engine.ahead().get(author)).toEqual([parseSeqNum(2).unwrap()]);
      expect(relayNoteBody(other, "g1")).toBeUndefined();
      server.refusing.delete(GLOBEX);
      await server.rooms.retry({ author });
      expect(await until(() => relayNoteBody(other, "g1") === "waits in globex")).toBe(true);
      expect(other.engine.coverage().synced.get(author)).toBe(parseSeqNum(2).unwrap());
      expect(other.engine.ahead().has(author)).toBe(false);
      await reader.stop();
      acme.close();
      globex.close();
    },
  );

  test.each([ACME, GLOBEX])(
    "catch-up keeps a wait in %s open and releases only other partitions",
    async (waitingIn) => {
      const server = await openServer();
      const acme = (await server.room(ACME)).room;
      const writer = member(66, [ACME, GLOBEX]);
      const socket = await seated(acme, writer);
      server.refusing.add(waitingIn);
      socket.send(eventFrame(await write(writer, "first", "delayed", waitingIn)));
      expect(await until(() => socket.ofKind("answer").length === 1)).toBe(true);
      server.refusing.delete(waitingIn);
      socket.send(eventFrame(await write(writer, "second", "accepted", ACME)));
      expect(await until(() => socket.ofKind("ack").length === 1)).toBe(true);
      const other = member(67, [ACME, GLOBEX]);
      const reader = relayTransport({ dial: dialTo(acme).dial, reconnectMs: 10 });
      await reader.start(other.context);
      await reader.whenReady();
      const author = writer.identity.peerId;
      if (waitingIn === GLOBEX)
        expect(await until(() => relayNoteBody(other, "second") === "accepted", 1000)).toBe(true);
      else {
        await tick(50);
        expect(relayNoteBody(other, "second")).toBeUndefined();
      }
      expect(other.engine.coverage().synced.has(author)).toBe(false);
      expect(relayNoteBody(other, "first")).toBeUndefined();
      await server.rooms.retry({ author });
      expect(await until(() => relayNoteBody(other, "first") === "delayed", 1000)).toBe(true);
      expect(relayNoteBody(other, "second")).toBe("accepted");
      expect(other.engine.coverage().synced.get(author)).toBe(parseSeqNum(2).unwrap());
      await reader.stop();
      acme.close();
    },
  );

  test("a long catch-up releases another organization's writes before the buffer fills", async () => {
    const server = await openServer();
    const writer = member(68, [ACME, GLOBEX]);
    server.grants.register(writer.grant).unwrap();
    const log = server.rooms.open(String(ACME));
    server.refusing.add(GLOBEX);
    const first = await write(writer, "first", "waiting", GLOBEX);
    expect((await log.append(decodeAndVerify(first).unwrap())).isErr()).toBe(true);
    const later = [];
    for (let n = 0; n < 513; n++)
      later.push(decodeAndVerify(await write(writer, `a${n}`, "accepted", ACME)).unwrap());
    for (const result of await Promise.all(later.map((entry) => log.append(entry))))
      result.unwrap();
    expect(await server.stored()).toBe(513);
    log.release();
    const { room } = await server.room(ACME, { pageSize: 2000 });
    const other = member(69, [ACME, GLOBEX]);
    const probe = await seated(room, other);
    expect(await until(() => probe.ofKind("page").at(-1)?.more === false)).toBe(true);
    const frames = probe.frames.filter((f) => f.kind === "partition-ready" || f.kind === "page");
    // more than one page, of no more than the buffer holds or a slow network carries in time, and
    // after each the partition it filled is released
    const kinds = frames.map((frame) => frame.kind);
    expect(probe.ofKind("page").length).toBeGreaterThan(1);
    expect(kinds).toEqual(probe.ofKind("page").flatMap(() => ["page", "partition-ready"]));
    expect(probe.ofKind("page")[0]?.more).toBe(true);
    expect(probe.ofKind("partition-ready")[0]?.partition).toBe(ACME);
    const reader = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
    await reader.start(other.context);
    await reader.whenReady();
    const author = writer.identity.peerId;
    expect(await until(() => relayNoteBody(other, "a512") === "accepted", 10_000)).toBe(true);
    expect(other.engine.ahead().get(author)).toHaveLength(513);
    expect(other.engine.coverage().synced.has(author)).toBe(false);
    server.refusing.delete(GLOBEX);
    await server.rooms.retry({ author });
    expect(await until(() => Number(other.engine.coverage().synced.get(author)) === 514)).toBe(
      true,
    );
    await reader.stop();
    room.close();
  });
});
