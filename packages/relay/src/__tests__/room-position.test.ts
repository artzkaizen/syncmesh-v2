import type { PartitionKey } from "@syncmesh/kernel";

import { eventFrame, grantFrame } from "@syncmesh/transport";
import { expect, test } from "bun:test";

import {
  ACME,
  GLOBEX,
  createRelayGrant,
  dialTo,
  peer,
  secureProbe,
  tick,
  until,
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
  await tick(30);
  return probe;
};

/**
 * The position a device is told is how far into the log its own room runs
 * (plan/api-redesign.md, 15.1 trial T3). Today it is the whole server's: every write in another
 * organization moves it, so a device of one organization reads off how much another writes.
 *
 * Confirmed and not fixed: the position is also what a device's visibility token names and what
 * the blank offer is counted from, and a device seated in one room is sent the events of every
 * partition its access names. A position per room has to say what such a device is told for a
 * write in a partition that is not the room's; that is the "positions per held partition" step
 * (15.12, step 24), and is the owner's to rule on.
 */
test.todo("the position a device of one organization is told does not move with another organization's writes", async () => {
  const server = await openServer();
  const acme = (await server.room(ACME)).room;
  const globex = (await server.room(GLOBEX)).room;
  const anna = member(91, [ACME]);
  const gus = member(92, [GLOBEX]);
  for (const device of [anna, gus]) server.grants.register(device.grant).unwrap();
  const annaSocket = await seated(acme, anna);
  const gusSocket = await seated(globex, gus);
  const acked = () => annaSocket.ofKind("ack").map((frame) => frame.offset);

  annaSocket.send(eventFrame(await write(anna, "a1", "one", ACME)));
  expect(await until(() => acked().length === 1)).toBe(true);
  // five writes in the other organization, none of them anna's to know of
  for (const n of [1, 2, 3, 4, 5])
    gusSocket.send(eventFrame(await write(gus, `g${n}`, "theirs", GLOBEX)));
  expect(await until(() => gusSocket.ofKind("ack").length === 5)).toBe(true);
  annaSocket.send(eventFrame(await write(anna, "a2", "two", ACME)));
  expect(await until(() => acked().length === 2)).toBe(true);
  const [first = 0, second = 0] = acked();
  // one write of her own room since the first: the position moved by one, not by six
  expect(second - first).toBe(1);
  acme.close();
  globex.close();
});
