import type { PartitionKey } from "@syncmesh/kernel";
import type { EventCrypto } from "@syncmesh/wire";

import { describe, expect, test } from "bun:test";

import { bridgeFramedLink } from "../bridge.js";
import { loopbackPair } from "../link.js";
import { createReadGate } from "../read-gate.js";
import {
  ACME,
  GLOBEX,
  ISSUER,
  T0,
  createPeerGrant,
  peer,
  peerNoteBody,
  write,
  type Peer,
} from "./fixtures.js";

/** Globex is sealed: its members open it, and a device outside it carries it unread (D40). */
const sealed = (partition: PartitionKey) => partition === GLOBEX;
const flip = (bytes: Uint8Array) => bytes.map((byte) => byte ^ 0x5a);
const createCrypto = (member: boolean): EventCrypto => ({
  requiresSeal: sealed,
  canSend: () => true,
  seal: (partition, plain) => (sealed(partition) ? flip(plain) : undefined),
  open: (partition, bytes) => (sealed(partition) && member ? flip(bytes) : undefined),
});

/** A device holding its own access and nobody else's: a neighbour was shown nothing (step 14). */
const deviceIn = (n: number, account: string, partitions: readonly PartitionKey[]) => {
  const device = peer(n, account);
  device.grants.revoke(device.identity.peerId);
  device.grants.register(createPeerGrant(device.identity, account, { partitions })).unwrap();
  return device;
};

const side = (device: Peer, link: Parameters<typeof bridgeFramedLink>[0], far: Peer) =>
  bridgeFramedLink(link, {
    engine: device.engine,
    identity: device.identity,
    grants: device.grants,
    now: () => T0,
    crypto: createCrypto(
      device.grants.latest(device.identity.peerId)?.partitions.includes(GLOBEX) === true,
    ),
    readGate: createReadGate({
      grants: device.grants,
      self: device.identity.peerId,
      issuer: ISSUER.peerId,
      sealed,
    }),
    peer: far.identity.peerId,
  });

/** The devices in a row, each linked to the next. */
const chain = (devices: readonly Peer[]) => {
  const links = devices.slice(1).flatMap((next, i) => {
    const before = devices[i];
    if (before === undefined) return [];
    const { a, b, control } = loopbackPair();
    return [{ control, bridges: [side(before, a, next), side(next, b, before)] }];
  });
  return {
    settle: async () => {
      for (let round = 0; round < 20; round += 1)
        for (const { control, bridges } of links) {
          await control.flush();
          for (const bridge of bridges) await bridge.flush();
        }
    },
    close: () => {
      for (const { bridges } of links) for (const bridge of bridges) bridge.close();
    },
  };
};

const held = (device: Peer) =>
  device.grants.allWires().map((wire) => new TextDecoder().decode(wire));
const people = () => {
  const ada = deviceIn(40, "ada", [ACME, GLOBEX]);
  const first = deviceIn(43, "carrier_1", [ACME]);
  const second = deviceIn(46, "carrier_2", []);
  const bob = deviceIn(49, "bob", [GLOBEX]);
  return { ada, first, second, bob, row: [ada, first, second, bob] };
};

describe("a sealed event over devices that are not in its partition", () => {
  test("brings its author's record for that partition, and no other record of anybody", async () => {
    const { ada, first, second, bob, row } = people();
    const mesh = chain(row);
    await mesh.settle();
    // nobody wrote: a carrier is told of nobody it shares nothing with
    expect(held(second).join("")).not.toContain("globex");
    (await write(ada, "g1", "sealed", GLOBEX)).unwrap();
    await mesh.settle();
    expect(peerNoteBody(bob, "g1")).toBe("sealed");
    for (const carrier of [first, second]) {
      expect(peerNoteBody(carrier, "g1")).toBeUndefined();
      expect(carrier.engine.quarantine()).toEqual([]);
      const known = carrier.grants.all().map(({ account }) => account);
      // Bob wrote nothing, so his record stays with the devices of his partition
      expect(known).not.toContain("bob");
    }
    // the second is in neither of Ada's partitions, and hears of the one she wrote in
    expect(held(second).join("")).toContain("org:globex");
    expect(held(second).join("")).not.toContain("org:acme");
    expect(held(bob).join("")).not.toContain("org:acme");
    mesh.close();
  });

  test("written before the links opened arrives with it too", async () => {
    const { ada, bob, row } = people();
    (await write(ada, "g1", "early", GLOBEX)).unwrap();
    const mesh = chain(row);
    await mesh.settle();
    expect(peerNoteBody(bob, "g1")).toBe("early");
    mesh.close();
  });

  test("and what changes in it is passed on after it", async () => {
    const { ada, second, bob, row } = people();
    const mesh = chain(row);
    (await write(ada, "g1", "sealed", GLOBEX)).unwrap();
    await mesh.settle();
    const before = ada.grants.latest(ada.identity.peerId);
    const left = createPeerGrant(ada.identity, "ada", {
      partitions: [ACME],
      now: T0.add({ seconds: 1 }),
      replaces: before,
    });
    ada.grants.register(left).unwrap();
    await mesh.settle();
    for (const device of [second, bob])
      expect(device.grants.latest(ada.identity.peerId)?.entries.get(GLOBEX)?.endedAt).toBeDefined();
    mesh.close();
  });

  test("an unsealed one is not carried, and brings no record", async () => {
    const { ada, first, second, row } = people();
    ada.grants.register(first.grants.wire(first.identity.peerId)!).unwrap();
    const mesh = chain(row);
    (await write(ada, "a1", "acme's own", ACME)).unwrap();
    await mesh.settle();
    expect(peerNoteBody(first, "a1")).toBe("acme's own");
    expect(second.engine.quarantine()).toEqual([]);
    expect(held(second).join("")).not.toContain("ada");
    mesh.close();
  });
});
