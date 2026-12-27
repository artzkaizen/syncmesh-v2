import type { PeerId } from "@syncmesh/kernel";

import { decodeFrame } from "@syncmesh/transport";
import { decodeAndVerify } from "@syncmesh/wire";
import { expect, test } from "bun:test";

import type { RelayDial } from "../transport.js";

import { challengeFrame, helloFrame, pageFrame, relayedFrame } from "../frames.js";
import { relayTransport } from "../transport.js";
import { createRelayGrant, peer, tick, until, write } from "./fixtures.js";

/** A hand-made room that keeps what it is sent, and says what it is told to. */
const createHandMade = () => {
  const frames = new Set<(bytes: Uint8Array) => void>();
  const sent: Uint8Array[] = [];
  let joined = false;
  const say = (...all: Uint8Array[]): void => {
    for (const bytes of all) for (const listener of frames) listener(bytes);
  };
  const dial = (): RelayDial => ({
    close: () => {},
    onClose: () => () => {},
    onFrame: (listener) => {
      frames.add(listener);
      queueMicrotask(() => listener(challengeFrame(new Uint8Array(32))));
      return () => void frames.delete(listener);
    },
    send: (frame) => {
      sent.push(frame);
      if (joined) return;
      joined = true;
      queueMicrotask(() =>
        say(helloFrame(2, 60_000, "epoch-x", new Map()), pageFrame([], [], false, 0)),
      );
    },
  });
  /** Whose events it was sent, in order. */
  const events = (): readonly PeerId[] =>
    sent.flatMap((frame) => {
      const read = decodeFrame(frame).unwrapOr(undefined);
      return read?.kind === "event" ? [decodeAndVerify(read.wire).unwrap().event.peerId] : [];
    });
  return { dial, events, say };
};

test("a room is sent each change once, and none of those it handed over itself", async () => {
  const [alice, bob] = [peer(40, "acct_a"), peer(80, "acct_b")];
  alice.grants.register(createRelayGrant(bob.identity, "acct_b")).unwrap();
  const room = createHandMade();
  const link = relayTransport({ dial: room.dial, reconnectMs: 10, versions: [2] });
  await link.start(alice.context);
  await link.whenReady();
  await tick(20);

  for (let n = 1; n <= 3; n += 1) {
    await write(alice, `a${String(n)}`, "hers");
    room.say(relayedFrame(await write(bob, `b${String(n)}`, "his"), n));
    await until(() => alice.engine.coverage().synced.get(bob.identity.peerId) === n, 1000);
    await tick(10);
  }
  expect(room.events()).toEqual(Array.from({ length: 3 }, () => alice.identity.peerId));
  await link.stop();
});
