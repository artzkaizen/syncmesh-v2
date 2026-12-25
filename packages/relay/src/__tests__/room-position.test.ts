import type { PartitionKey } from "@syncmesh/kernel";

import { eventFrame, grantFrame } from "@syncmesh/transport";
import { expect, test } from "bun:test";

import type { EntitlementAsk } from "../admission.js";

import { heardFrame } from "../frames.js";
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

test("the position a device of one organization is told does not move with another organization's writes", async () => {
  const server = await openServer();
  const acme = (await server.room(ACME)).room;
  const globex = (await server.room(GLOBEX)).room;
  const anna = member(91, [ACME]);
  const gus = member(92, [GLOBEX]);
  for (const device of [anna, gus]) server.grants.register(device.grant).unwrap();
  const annaSocket = await seated(acme, anna);
  const gusSocket = await seated(globex, gus);
  const narrow = await seated(acme, member(93, [ACME]));
  const both = await seated(acme, member(94, [GLOBEX, ACME]));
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
  expect(narrow.ofKind("relayed").map((frame) => frame.offset)).toEqual([1, 2]);
  expect(both.ofKind("relayed").map((frame) => frame.offset)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  const late = await seated(acme, member(95, [ACME]));
  const wide = await seated(acme, member(96, [ACME, GLOBEX]));
  expect(late.ofKind("page").at(-1)?.offset).toBe(2);
  expect(wide.ofKind("page").at(-1)?.offset).toBe(7);
  const epoch = late.ofKind("hello")[0]?.epoch ?? "";
  const other = wide.ofKind("hello")[0]?.epoch ?? "";
  expect(epoch).toBe(annaSocket.ofKind("hello")[0]?.epoch ?? "");
  expect(other).toBe(both.ofKind("hello")[0]?.epoch ?? "");
  expect(other).not.toBe(epoch);
  expect(other).not.toContain(GLOBEX);

  server.forbidden.add("forbidden");
  annaSocket.send(eventFrame(await write(anna, "bad", "forbidden", ACME)));
  expect(await until(() => annaSocket.ofKind("answer").length === 3)).toBe(true);
  const reconnect = async (n: number, lineage: string, offset: number) => {
    const reader = member(n, [ACME]);
    const probe = await secureProbe(dialTo(acme).dial, reader.identity);
    probe.join(anna.engine.coverage().synced);
    probe.send(heardFrame(lineage, offset));
    probe.send(grantFrame(reader.grant));
    expect(await until(() => probe.ofKind("page").length > 0)).toBe(true);
    return probe.ofKind("relayed").length;
  };
  expect(await reconnect(97, epoch, 2)).toBe(1);
  expect(await reconnect(98, epoch, 3)).toBe(0);
  expect(await reconnect(99, other, 8)).toBe(1);
  acme.close();
  globex.close();
});

test("live delivery before catch-up and repeated acknowledgements claim no repairs", async () => {
  const server = await openServer();
  const anna = member(61, [ACME]);
  const late = member(62, [ACME]);
  const wait = Promise.withResolvers<void>();
  const { room } = await server.room(ACME, {
    admission: {
      tables: [],
      entitle: async ({ peer }: EntitlementAsk) => {
        if (peer === late.identity.peerId) await wait.promise;
        return { scope: "all", admits: () => true };
      },
    },
  });
  const author = await seated(room, anna);
  const reader = await seated(room, late);
  const wire = eventFrame(await write(anna, "first", "one", ACME));
  try {
    author.send(wire);
    expect(await until(() => reader.ofKind("relayed").length === 1)).toBe(true);
    const another = member(63, [ACME]);
    const socket = await seated(room, another);
    socket.send(eventFrame(await write(another, "second", "two", ACME)));
    expect(await until(() => socket.ofKind("ack").length === 1)).toBe(true);
    author.send(wire);
    expect(await until(() => author.ofKind("ack").length === 2)).toBe(true);
    expect(reader.ofKind("page")).toHaveLength(0);
    expect(reader.ofKind("relayed")[0]?.offset).toBe(0);
    expect(author.ofKind("ack").map(({ offset }) => offset)).toEqual([1, 1]);
  } finally {
    wait.resolve();
  }
  expect(await until(() => reader.ofKind("page").at(-1)?.offset === 2)).toBe(true);
  room.close();
});
