import type { PartitionKey } from "@syncmesh/kernel";

import { grantFrame } from "@syncmesh/transport";
import { expect, test } from "bun:test";

import { ACME, GLOBEX, createRelayGrant, dialTo, peer, secureProbe, tick } from "./fixtures.js";
import { HOLDER, openServer } from "./one-copy-server.js";

type Server = Awaited<ReturnType<typeof openServer>>;
type Room = Awaited<ReturnType<Server["room"]>>["room"];
const member = (n: number, partitions: readonly PartitionKey[]) => {
  const device = peer(n, `acct_${n}`, 100 + n * 1_000, { partitions, keyHolder: HOLDER.peerId });
  return { ...device, grant: createRelayGrant(device.identity, `acct_${n}`, { partitions }) };
};
const seated = async (room: Room, who: ReturnType<typeof member>) => {
  const probe = await secureProbe(dialTo(room).dial, who.identity);
  probe.join();
  probe.send(grantFrame(who.grant));
  await tick(40);
  return probe;
};
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

test("an acme-only device is not paged the access record of a device that is also in globex and wrote nothing it is sent", async () => {
  const server = await openServer();
  const acme = (await server.room(ACME)).room;
  const both = member(85, [ACME, GLOBEX]);
  const anna = member(86, [ACME]);
  for (const device of [both, anna]) server.grants.register(device.grant).unwrap();
  await seated(acme, both);
  const annaSocket = await seated(acme, anna);
  await tick(80);
  const grants = [
    ...annaSocket.ofKind("page").flatMap((page) => page.grants),
    ...annaSocket
      .ofKind("session")
      .flatMap((f) => (f.frame.kind === "grant" ? [f.frame.wire] : [])),
  ];
  const naming = grants.filter((wire) => text(wire).includes("org:globex"));
  console.log(
    "access records an acme-only device was sent:",
    grants.length,
    "| of them naming org:globex:",
    naming.length,
    "| one of them also names:",
    naming.map((w) => (text(w).match(/acct_\d+|server/) ?? [])[0]),
  );
  expect(naming).toEqual([]);
  acme.close();
});
