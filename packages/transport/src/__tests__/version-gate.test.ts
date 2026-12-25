import type { PeerId } from "@syncmesh/kernel";

import { seed } from "@syncmesh/kernel/test-fixtures";
import { createIdentity } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import type { Bridge } from "../bridge.js";
import type { FrameLink } from "../link.js";
import type { Transport } from "../transport.js";

import { decodeFrame, grantFrame, versionFrame } from "../frame.js";
import { loopbackPair } from "../link.js";
import { secureLink } from "../session.js";
import { createFrameTransport } from "../transport.js";
import { createUpgrader } from "../upgrade.js";
import { PROTOCOL_VERSION } from "../version-gate.js";
import { peer } from "./fixtures.js";

/**
 * Two devices that meet say which protocol they speak before anything else crosses
 * (plan/api-redesign.md, 15.0 part 1): the same one, and the session opens; another, and the
 * link ends on both sides with the older one told it needs an update.
 */
const bridge = (): Bridge => ({
  resync: () => undefined,
  requestSnapshot: () => undefined,
  requestGrant: () => undefined,
  sendGrant: () => undefined,
  sendPresence: () => undefined,
  onError: () => () => undefined,
  flush: () => Promise.resolve(),
  close: () => undefined,
});

/** One device's end of a link, speaking `version`, and everything its upgrade said. */
const device = (n: number, version?: number) => {
  const identity = createIdentity(seed(n)).unwrap();
  const attached: PeerId[] = [];
  const refused: PeerId[] = [];
  const outdated: number[] = [];
  const closed: string[] = [];
  /** Every frame the session handed the bridge. */
  const read: Uint8Array[] = [];
  const said = { attached, refused, outdated, closed, read };
  const upgrader = createUpgrader({
    identity,
    transport: "test",
    ...(version !== undefined && { version }),
    attach: (link, peer) => {
      said.attached.push(peer);
      link.onFrame((frame) => void said.read.push(frame));
      return bridge();
    },
  });
  const upgrade = (link: FrameLink) =>
    upgrader.frames(link, {
      onRefused: (peer) => void said.refused.push(peer),
      onOutdated: (_peer, theirs) => void said.outdated.push(theirs),
      onClosed: (why) => void said.closed.push(why),
    });
  return { identity, upgrade, said };
};

const settle = async (control: ReturnType<typeof loopbackPair>["control"], rounds = 8) => {
  for (let round = 0; round < rounds; round += 1) {
    await control.flush();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe("the protocol version at the opening of a device-to-device link", () => {
  test("two devices on the same version open a session, and the version frame is not the bridge's to read", async () => {
    const [x, y] = [device(50), device(51)];
    const { a, b, control } = loopbackPair();
    x.upgrade(a);
    y.upgrade(b);
    await settle(control);
    expect(x.said.attached).toEqual([y.identity.peerId]);
    expect(y.said.attached).toEqual([x.identity.peerId]);
    expect(x.said.closed).toEqual([]);
    expect(x.said.outdated).toEqual([]);
    for (const frame of [...x.said.read, ...y.said.read])
      expect(decodeFrame(frame).unwrap().kind).not.toBe("version");
  });

  test("an older device and a newer one both end the link, and only the older reads that it needs an update", async () => {
    const [older, newer] = [device(52, PROTOCOL_VERSION), device(53, PROTOCOL_VERSION + 1)];
    const { a, b, control } = loopbackPair();
    older.upgrade(a);
    newer.upgrade(b);
    await settle(control);
    // neither end read a frame of the other's session: what was sealed for it was set aside
    expect(older.said.read).toEqual([]);
    expect(newer.said.read).toEqual([]);
    expect(older.said.outdated).toEqual([PROTOCOL_VERSION + 1]);
    expect(newer.said.outdated).toEqual([]);
    // each end closed, once, with a reason a person can act on
    expect(older.said.closed).toHaveLength(1);
    expect(newer.said.closed).toHaveLength(1);
    expect(older.said.closed[0]).toContain("update");
    expect(newer.said.closed[0]).toContain("older");
    // and each remembers the peer as refused, which is what backs the next dial off
    expect(older.said.refused).toEqual([newer.identity.peerId]);
    expect(newer.said.refused).toEqual([older.identity.peerId]);
  });

  test("a far side whose version was not heard is not hung up on: its frames are read as before the exchange", async () => {
    const x = device(54);
    const other = createIdentity(seed(55)).unwrap();
    const { a, b, control } = loopbackPair();
    x.upgrade(a);
    // sessions that start over while frames are in flight lose a version frame: what arrives
    // first is whatever the session says next
    const theirs = secureLink(b, { identity: other });
    const told: string[] = [];
    theirs.onFrame((frame) => void told.push(decodeFrame(frame).unwrap().kind));
    theirs.send(grantFrame(new Uint8Array([1, 2, 3])));
    theirs.send(grantFrame(new Uint8Array([4, 5, 6])));
    await settle(control);
    expect(x.said.closed).toEqual([]);
    expect(x.said.refused).toEqual([]);
    // its frames are the session's, as they were before the exchange
    expect(x.said.read).toHaveLength(2);
    // it was told this build's version at the start of the session, and nothing more was sent for it
    expect(told.filter((kind) => kind === "version")).toHaveLength(1);
    // a far side on another version ends the link over that, whenever it reads it
    theirs.send(versionFrame(PROTOCOL_VERSION + 3));
    await settle(control);
    expect(x.said.outdated).toEqual([PROTOCOL_VERSION + 3]);
    expect(x.said.closed).toHaveLength(1);
  });

  test("a peer that comes back on the same link speaking a newer version ends the session it had", async () => {
    const x = device(56);
    const theirs = createIdentity(seed(57)).unwrap();
    const { a, b, control } = loopbackPair();
    // the far end without its close, so ending one session there does not take the medium down
    const end: FrameLink = { send: b.send, onFrame: b.onFrame };
    x.upgrade(a);
    const first = secureLink(end, { identity: theirs });
    first.send(versionFrame(PROTOCOL_VERSION));
    await settle(control);
    expect(x.said.attached).toEqual([theirs.peerId]);
    // the far side was updated and started again: a second hello, and then its new version
    first.close?.();
    const restarted = secureLink(end, { identity: theirs });
    restarted.send(versionFrame(PROTOCOL_VERSION + 2));
    await settle(control);
    expect(x.said.outdated).toEqual([PROTOCOL_VERSION + 2]);
    expect(x.said.closed).toHaveLength(1);
    expect(x.said.refused).toEqual([theirs.peerId]);
  });

  test("a far side that never opened the session is left as it was before the exchange: nothing waits on it", async () => {
    const x = device(58);
    const { a, b, control } = loopbackPair();
    x.upgrade(a);
    // its hello reaches this end, and this end's hello never reached it: it seals nothing
    const theirs = createIdentity(seed(59)).unwrap();
    const lost: FrameLink = { send: b.send, onFrame: () => () => undefined };
    secureLink(lost, { identity: theirs });
    await settle(control);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // no timer ends the link and nothing is remembered against the peer: the medium's own
    // liveness is what finds a link nothing crosses, as it always was
    expect(x.said.closed).toEqual([]);
    expect(x.said.refused).toEqual([]);
    expect(x.said.read).toEqual([]);
  });

  test("a version frame that is not a whole number reads as no version at all", () => {
    expect(decodeFrame(versionFrame(7)).unwrap()).toEqual({
      kind: "version",
      version: 7,
      reads: 0,
    });
    // a fraction is what a broken peer would send
    const broken = decodeFrame(versionFrame(1.5));
    expect(broken.isErr()).toBe(true);
  });
});

describe("a transport whose peer speaks a newer protocol", () => {
  /** A medium of one link, given by the test: what `createFrameTransport` extends for every radio. */
  const medium = (link: FrameLink, version?: number): Transport =>
    createFrameTransport({
      name: "radio",
      kind: "ble",
      ...(version !== undefined && { version }),
      open: (_ctx, _attach, upgrade) => void upgrade.frames(link),
    });
  const context = (n: number) => peer(n, `acct_${String(n)}`).context;

  test("reads `update-needed` on the older device and `ok` on the newer one", async () => {
    const { a, b, control } = loopbackPair();
    const [older, newer] = [medium(a), medium(b, PROTOCOL_VERSION + 1)];
    const events: string[] = [];
    older.onLinkEvent?.((event) => void events.push(`${event.kind}: ${event.why ?? ""}`));
    expect(older.condition?.()).toBe("ok");
    // both ends listening before either hello is delivered, as two radios that meet are
    await Promise.all([older.start(context(60)), newer.start(context(61))]);
    await settle(control);
    expect(older.condition?.()).toBe("update-needed");
    expect(newer.condition?.()).toBe("ok");
    expect(events.some((line) => line.startsWith("refused") && line.includes("update"))).toBe(true);
    await older.stop();
    await newer.stop();
  });

  test("two devices on the same version leave the condition as the medium says it", async () => {
    const { a, b, control } = loopbackPair();
    const [x, y] = [medium(a), medium(b)];
    await Promise.all([x.start(context(62)), y.start(context(63))]);
    await settle(control);
    expect(x.condition?.()).toBe("ok");
    expect(y.condition?.()).toBe("ok");
    await x.stop();
    await y.stop();
    expect(x.condition?.()).toBe("temporarily-unavailable");
  });
});
