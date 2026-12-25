import type { PartitionKey } from "@syncmesh/kernel";
import type { EventCrypto } from "@syncmesh/wire";

import { createReadGate } from "@syncmesh/transport";
import {
  ACME,
  GLOBEX,
  ISSUER,
  createPeerGrant,
  peer,
  peerNoteBody,
  write,
} from "@syncmesh/transport/test-fixtures";
import { describe, expect, test } from "bun:test";

import { lan } from "../lan/transport.js";
import { virtualLan } from "../lan/virtual-lan.js";

const flip = (bytes: Uint8Array) => bytes.map((b) => b ^ 0x5a);
/** Globex is sealed: `member` holds its key, a carrier does not. */
const crypto = (member: boolean): EventCrypto => ({
  requiresSeal: (p) => p === GLOBEX,
  canSend: () => true,
  seal: (p, plain) => (p === GLOBEX ? flip(plain) : undefined),
  open: (p, sealed) => (p === GLOBEX && member ? flip(sealed) : undefined),
});

/** left — carrier — carrier — right over real handshakes, each holding its own access alone. */
const chain = async (of: readonly (readonly PartitionKey[])[]) => {
  const air = virtualLan();
  const peers = of.map((partitions, i) => {
    const device = peer(60 + i * 3, `acct_${String(i)}`);
    device.grants.revoke(device.identity.peerId);
    device.grants
      .register(createPeerGrant(device.identity, `acct_${String(i)}`, { partitions }))
      .unwrap();
    return device;
  });
  const names = peers.map((_p, i) => `d${String(i)}`);
  const transports = peers.map((_p, i) =>
    lan({
      spreadMs: 0,
      id: "sealed",
      network: air.createNetwork(
        names[i]!,
        [names[i - 1], names[i + 1]].filter((n): n is string => n !== undefined),
      ),
      name: `lan:${String(i)}`,
    }),
  );
  await Promise.all(
    transports.map((transport, i) => {
      const device = peers[i]!;
      const gate = createReadGate({
        grants: device.grants,
        self: device.identity.peerId,
        issuer: ISSUER.peerId,
        sealed: (p) => p === GLOBEX,
      });
      return transport.start({
        ...device.context,
        crypto: crypto(of[i]!.includes(GLOBEX)),
        readGate: gate,
      });
    }),
  );
  const settle = async (done: () => boolean) => {
    for (let round = 0; round < 60 && !done(); round += 1) {
      await air.settle();
      for (const transport of transports) await transport.flush?.();
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  };
  await settle(() => peers.every((p) => p.grants.all().length > 1));
  (await write(peers[0]!, "g1", "sealed", GLOBEX)).unwrap();
  await settle(() => peerNoteBody(peers[3]!, "g1") !== undefined);
  const got = peerNoteBody(peers[3]!, "g1");
  await Promise.all(transports.map((t) => t.stop()));
  return got;
};

describe("a sealed partition crosses a device that is not in it (D40)", () => {
  for (const [what, middle, ends] of [
    ["the carrier shares nothing with the ends", [ACME], [GLOBEX]],
    ["the carrier shares another partition with the ends", [ACME], [ACME, GLOBEX]],
  ] as const) {
    test(`where ${what}`, async () => {
      expect(await chain([ends, middle, middle, ends])).toBe("sealed");
    });
  }
});
