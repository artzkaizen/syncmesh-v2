import type { PartitionKey } from "@syncmesh/kernel";

import { eventFrame, grantFrame } from "@syncmesh/transport";
import { createGrantRegistry, decodeAndVerify } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { createAccessView } from "../access-view.js";
import { createGrantCache } from "../grant-cache.js";
import {
  ACME,
  GLOBEX,
  ISSUER,
  T0,
  createRelayGrant,
  dialTo,
  peer,
  secureProbe,
  tick,
  write,
} from "./fixtures.js";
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
/** Every access record a socket was handed, paged or live, as text. */
const records = (probe: Awaited<ReturnType<typeof seated>>) =>
  [
    ...probe.ofKind("page").flatMap((page) => page.grants),
    ...probe.ofKind("session").flatMap((f) => (f.frame.kind === "grant" ? [f.frame.wire] : [])),
  ].map(text);

/**
 * What an acme-only device is told of devices that are in globex too (plan/decisions/D54.md): a
 * record per organization is signed by itself, so the room hands over the one about acme and the
 * device cannot tell that there is another.
 */
describe("an access record sent to a device names no organization that device is not in", () => {
  test("the server's own, a silent device's and a writer's, paged and live", async () => {
    const server = await openServer();
    const acme = (await server.room(ACME)).room;
    const silent = member(85, [ACME, GLOBEX]);
    const writer = member(88, [ACME, GLOBEX]);
    const gus = member(89, [GLOBEX]);
    const anna = member(86, [ACME]);
    for (const device of [silent, writer, gus, anna]) server.grants.register(device.grant).unwrap();
    await seated(acme, silent);
    const writes = await seated(acme, writer);
    const early = await write(writer, "a1", "in acme", ACME);
    writes.send(eventFrame(early));
    await tick(40);

    const annaSocket = await seated(acme, anna);
    writes.send(eventFrame(await write(writer, "a2", "in acme too", ACME)));
    await tick(40);
    // the writer's role changes while Anna is connected: she is handed the acme half of that too
    const changed = createRelayGrant(writer.identity, "acct_88", {
      partitions: [ACME, GLOBEX],
      now: T0.add({ minutes: 1 }),
      replaces: writer.grant,
    });
    server.grants.register(changed).unwrap();
    await tick(80);

    const handed = records(annaSocket);
    for (const wire of handed) expect(wire).not.toContain("org:globex");
    const of = (account: string) => handed.filter((wire) => wire.includes(account));
    expect(of("server").length).toBeGreaterThan(0);
    expect(of("acct_85")).toHaveLength(1);
    // once before what they wrote, and again when it changed
    expect(of("acct_88").length).toBeGreaterThan(1);
    // nobody told her of a device in globex alone
    expect(of("acct_89")).toEqual([]);

    // and what she was handed is enough to judge what she was sent
    const grants = createGrantRegistry({ issuer: ISSUER.peerId, now: () => T0 });
    for (const page of annaSocket.ofKind("page"))
      for (const wire of page.grants) grants.register(wire).unwrap();
    const device = peer(87, "acct_87", 100, { granted: false });
    for (const wire of grants.allWires()) device.grants.register(wire).unwrap();
    const paged = annaSocket.ofKind("page").flatMap((page) => page.events);
    const taken = (
      await device.engine.receiveBatch(paged.map((wire) => decodeAndVerify(wire).unwrap()))
    ).unwrap();
    expect(taken).toMatchObject({ folded: 1, quarantined: 0 });
    acme.close();
  });

  test("a device in no organization of a writer's is handed the record that names none", () => {
    const cache = createGrantCache();
    const both = member(90, [ACME, GLOBEX]);
    cache.admit(both.grant);
    const reader = peer(91, "acct_91").identity.peerId;
    const view = createAccessView({ grants: cache }, { device: reader, partitions: [] });
    // it shares nothing, so it is told of nobody until something in no partition is sent it
    expect(view.paged(new Set())).toEqual([]);
    const named = view.before(both.identity.peerId);
    expect(named && text(named)).toContain("acct_90");
    expect(named && text(named)).not.toContain("org:");
  });
});
