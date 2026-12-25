import type { Quarantined } from "@syncmesh/engine";
import type { SeqNum } from "@syncmesh/kernel";

import { parseSchemaVersion } from "@syncmesh/kernel";
import { describe, expect, test } from "bun:test";

import type { BridgeError } from "../bridge.js";
import type { Frame } from "../frame.js";
import type { FrameLink } from "../link.js";

import { bridgeFramedLink } from "../bridge.js";
import { cursorsFrame, decodeFrame } from "../frame.js";
import { loopbackPair } from "../link.js";
import { ISSUER, T0, peerNoteBody, connect, createPeerGrant, peer, write } from "./fixtures.js";

describe("the bridge over a loopback", () => {
  test("an unchanged missing run does not cause two peers to echo cursors forever", async () => {
    const local = peer(40, "acct_a");
    const remote = peer(80, "acct_b");
    const author = peer(90, "acct_c");
    const one = (await write(author, "n1", "one")).unwrap();
    const two = (await write(author, "n2", "two")).unwrap();
    const sent: Frame[] = [];
    let deliver: ((frame: Uint8Array) => void) | undefined;
    const link: FrameLink = {
      send: (bytes) => void sent.push(decodeFrame(bytes).unwrap()),
      onFrame: (cb) => {
        deliver = cb;
        return () => undefined;
      },
    };
    const bridge = bridgeFramedLink(link, { ...local, now: () => T0 });
    await bridge.flush();
    sent.length = 0;
    const offer = async (seq: SeqNum) => {
      deliver?.(cursorsFrame(remote.identity.peerId, new Map([[author.identity.peerId, seq]])));
      await bridge.flush();
      await bridge.flush();
    };
    await offer(one.seqNum);
    await offer(one.seqNum);
    expect(sent.filter((frame) => frame.kind === "cursors")).toHaveLength(1);
    await offer(two.seqNum);
    expect(sent.filter((frame) => frame.kind === "cursors")).toHaveLength(2);
    // what the copy looks like is said to the first and to the one repeated, which asks; in the
    // middle of a burst it is not
    expect(sent.filter((frame) => frame.kind === "digest")).toHaveLength(2);
    bridge.close();
  });

  test("an event a peer says it already holds above its cursor is not sent again", async () => {
    const author = peer(40, "acct_a");
    const events = [];
    for (const n of [1, 2, 3]) events.push((await write(author, `n${n}`, `b${n}`)).unwrap());

    // one link end, driven by hand: we play a peer standing at cursor 1 that already holds seq 3
    const sent: Frame[] = [];
    const link: FrameLink = {
      send: (bytes) => void sent.push(decodeFrame(bytes).unwrap()),
      onFrame: (cb) => {
        deliver = cb;
        return () => undefined;
      },
    };
    let deliver: ((frame: Uint8Array) => void) | undefined;
    const bridge = bridgeFramedLink(link, {
      engine: author.engine,
      identity: author.identity,
      grants: author.grants,
      now: () => T0,
    });

    const seqs = events.map((event) => event.seqNum);
    // SAFETY: the loop above wrote three events, so both indexes exist
    const [first, , third] = seqs as [SeqNum, SeqNum, SeqNum];
    const at = new Map([[author.identity.peerId, first]]);
    const held = new Map([[author.identity.peerId, [third]]]);
    deliver?.(cursorsFrame(peer(81, "acct_b").identity.peerId, at, held));
    await bridge.flush();

    const offered = sent.filter((f) => f.kind === "event").length;
    expect(offered).toBe(1); // seq 2 only: seq 3 is one they told us they hold
    bridge.close();
  });

  test("grants travel first: two granted strangers converge with zero quarantines", async () => {
    const alice = peer(40, "acct_a");
    const bob = peer(80, "acct_b", 500);
    (await write(alice, "n1", "from-alice")).unwrap();
    const quarantined: Quarantined[] = [];
    bob.engine.onQuarantine((q) => void quarantined.push(q));

    const { settle } = connect(alice, bob);
    await settle();
    expect(quarantined).toEqual([]);
    expect(peerNoteBody(bob, "n1")).toBe("from-alice");

    (await write(bob, "n2", "from-bob")).unwrap();
    await settle();
    expect(peerNoteBody(alice, "n2")).toBe("from-bob");
  });

  test("gap rule: a dropped middle frame is held out, never jumped; resync recovers it", async () => {
    const alice = peer(40, "acct_a");
    const bob = peer(80, "acct_b", 500);
    const { control, by, settle } = connect(alice, bob);
    await settle();

    (await write(alice, "n1", "one")).unwrap();
    await settle();
    control.dropNext(1); // n2's live frame leaves alice and dies in the air
    (await write(alice, "n2", "two")).unwrap();
    (await write(alice, "n3", "three")).unwrap();
    await settle();
    expect(peerNoteBody(bob, "n1")).toBe("one");
    expect(peerNoteBody(bob, "n2")).toBeUndefined(); // held out — a max cursor would have jumped it
    expect(peerNoteBody(bob, "n3")).toBeUndefined();
    expect((await bob.engine.cursors()).unwrap().get(alice.identity.peerId)).toBe(
      (await alice.engine.eventsSince(new Map())).unwrap()[0]?.event.seqNum,
    );

    by.resync();
    await settle();
    expect(peerNoteBody(bob, "n2")).toBe("two");
    expect(peerNoteBody(bob, "n3")).toBe("three");
  });

  test("three peers: A's events and grant reach C through B, with A's original signature", async () => {
    const alice = peer(40, "acct_a");
    const bob = peer(80, "acct_b", 500);
    const carol = peer(120, "acct_c", 900);
    (await write(alice, "n1", "hello-carol")).unwrap();

    const ab = connect(alice, bob);
    await ab.settle();
    expect(peerNoteBody(bob, "n1")).toBe("hello-carol");

    // B↔C only — A is out of range. B relays A's grant (registered during A↔B) and A's event.
    const bc = connect(bob, carol);
    await bc.settle();
    expect(peerNoteBody(carol, "n1")).toBe("hello-carol");
    expect(carol.grants.get(alice.identity.peerId)).toBeDefined();
  });

  test("grant-request: an ungranted newcomer asks, the far side answers, writes light up", async () => {
    const member = peer(40, "acct_m");
    const newcomerId = peer(160, "acct_n"); // helper builds a registry; make an ungranted one
    const newcomer = {
      ...newcomerId,
      grants: (await import("@syncmesh/wire")).createGrantRegistry({
        issuer: ISSUER.peerId,
        now: () => T0,
      }),
    };

    const { a, b, control } = loopbackPair();
    const requests: { peerId: string; invite?: string }[] = [];
    bridgeFramedLink(a, {
      engine: member.engine,
      identity: member.identity,
      grants: member.grants,
      now: () => T0,
      onGrantRequest: (r) => {
        const seen = { peerId: String(r.peerId) };
        if (r.invite !== undefined) Object.assign(seen, { invite: r.invite });
        requests.push(seen);
        // "M forwards to the issuer and carries the answer back" — registering emits the grant frame
        member.grants.register(createPeerGrant(newcomer.identity, "acct_n")).unwrap();
      },
    });
    const bn = bridgeFramedLink(b, {
      engine: newcomer.engine,
      identity: newcomer.identity,
      grants: newcomer.grants,
      now: () => T0,
    });

    bn.requestGrant("inv-42");
    // one round per hop the answer takes: the request leaves the outbox, the far side registers
    // the grant it was asked for, and the grant frame comes back
    for (let round = 0; round < 3; round += 1) await control.flush();
    expect(requests).toEqual([{ peerId: String(newcomer.identity.peerId), invite: "inv-42" }]);
    expect(newcomer.grants.get(newcomer.identity.peerId)?.account).toBe("acct_n");
  });

  test("takes what a link held for it, there and then", async () => {
    const [alice, bob] = [peer(40, "acct_a"), peer(80, "acct_b", 500)];
    (await write(alice, "n1", "early")).unwrap();
    const early: Uint8Array[] = [];
    const says = { now: () => T0 };
    const ax = bridgeFramedLink(
      { close: () => undefined, onFrame: () => () => undefined, send: (f) => void early.push(f) },
      { ...alice, ...says },
    );
    await ax.flush();
    const errors: BridgeError[] = [];
    const bx = bridgeFramedLink(
      {
        close: () => undefined,
        onFrame: (take) => {
          for (const frame of early) take(frame);
          return () => undefined;
        },
        send: () => undefined,
      },
      { ...bob, ...says },
    );
    bx.onError((error) => void errors.push(error));
    await bx.flush();
    expect(early.length).toBeGreaterThan(0);
    expect(errors).toEqual([]);
    ax.close();
    bx.close();
  });

  test("send on a dead link is a loud error value, not silence", async () => {
    const alice = peer(40, "acct_a");
    const bob = peer(80, "acct_b", 500);
    const { control, bx, by, settle } = connect(alice, bob);
    await settle();
    const errors: BridgeError[] = [];
    bx.onError((e) => void errors.push(e));
    control.setOnline(false);
    (await write(alice, "n1", "lost")).unwrap();
    expect(errors.map((e) => e._tag)).toEqual(["SendFailed"]);

    control.setOnline(true);
    by.resync(); // the receiver re-requests — it is the side missing data
    await settle();
    expect(peerNoteBody(bob, "n1")).toBe("lost");
  });

  test("each side's schema version reaches the other's fleet reading, on cursors and on events (D31)", async () => {
    const alice = peer(40, "acct_a", 100, { schemaVersion: parseSchemaVersion(3).unwrap() });
    const bob = peer(80, "acct_b", 500, { schemaVersion: parseSchemaVersion(5).unwrap() });
    const { settle } = connect(alice, bob);
    await settle();
    // nothing written yet: the cursors frame alone says which build is on the other end
    expect<number | undefined>(bob.engine.oldestSchema().get(alice.identity.peerId)?.version).toBe(
      3,
    );
    expect<number | undefined>(alice.engine.oldestSchema().get(bob.identity.peerId)?.version).toBe(
      5,
    );

    (await write(alice, "n1", "one")).unwrap();
    await settle();
    expect(peerNoteBody(bob, "n1")).toBe("one");
    // and the event carries its stamp through the wire, signed with the rest of the core
    expect(bob.engine.quarantine()).toEqual([]);
    expect<number | undefined>(bob.engine.oldestSchema().get(alice.identity.peerId)?.version).toBe(
      3,
    );
  });
});
