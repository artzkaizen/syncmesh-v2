import { bleTransport } from "@syncmesh/ble";
import { virtualAir } from "@syncmesh/ble/testing";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { airTransport, createAir } from "@syncmesh/transport/test-fixtures";
import { expect, test } from "bun:test";

import { phone } from "./two-phones.js";

const crew = { organizationId: "crew" };
const LINKS = 4;

/** Phones in one simulated Bluetooth, `near` says which of them a phone hears. */
const crowd = (count: number, near?: (at: number) => readonly string[]) => {
  const air = virtualAir(517);
  let dials = 0;
  const phones = Array.from({ length: count }, (_, at) => {
    const radio = air.createRadio(`phone-${String(at)}`, near?.(at));
    const transport = bleTransport({
      characteristicUuid: "c",
      group: "crew",
      maxLinks: LINKS,
      radio: {
        ...radio,
        connect: (to) => {
          dials += 1;
          return radio.connect(to);
        },
      },
      serviceUuid: "s",
    });
    return phone([transport], bunSqliteDriver(":memory:"));
  });
  const beat = setInterval(air.readvertise, 100);
  const links = () => phones.map((each) => each.devices.get().length);
  const until = async (holds: () => boolean | Promise<boolean>): Promise<void> => {
    while (!(await holds())) await Bun.sleep(20);
  };
  return {
    dials: () => dials,
    links,
    settled: () => until(() => links().every((n) => n >= LINKS - 1 || n >= count - 1)),
    add: async (at: number, id: string) => (await phones[at]?.api.add({ ...crew, id }))?.unwrap(),
    everybodyHas: (total: number) =>
      until(async () => {
        const lists = await Promise.all(phones.map((each) => each.api.list(crew)));
        return lists.every((list) => list.unwrap().data.length === total);
      }),
    close: async () => {
      clearInterval(beat);
      await Promise.all(phones.map((each) => each.close()));
    },
  };
};

test("thirty phones in a room come to rest, each with a few links, and all hear of a note", async () => {
  const room = crowd(30);
  await room.settled();
  const made = room.dials();
  // thirty phones with three or four links each are some fifty links, and hardly one is dialled in vain
  expect(made).toBeLessThan(150);
  await room.add(0, "one");
  await room.everybodyHas(1);
  await Bun.sleep(1500);
  expect(room.dials() - made).toBeLessThan(5);
  expect(Math.max(...room.links())).toBeLessThanOrEqual(LINKS);
  await room.close();
}, 60_000);

test("a note goes down a street in which each phone hears its next three", async () => {
  const names = Array.from({ length: 24 }, (_, at) => `phone-${String(at)}`);
  const street = crowd(24, (at) => names.filter((_, other) => Math.abs(other - at) <= 3));
  await street.add(0, "one");
  await street.add(23, "two");
  await street.everybodyHas(2);
  await street.close();
}, 60_000);

test("a radio of an app's own links to a few of those it hears, and not to a whole crowd", async () => {
  const air = createAir();
  const phones = Array.from({ length: 16 }, (_, at) =>
    phone([airTransport(air, at, {}, { maxLinks: 4 }).transport], bunSqliteDriver(":memory:")),
  );
  const links = () => phones.map((each) => each.devices.get().length);
  while (links().some((count) => count === 0)) await Bun.sleep(20);
  (await phones[0]?.api.add({ ...crew, id: "one" }))?.unwrap();
  const has = async () => {
    const lists = await Promise.all(phones.map((each) => each.api.list(crew)));
    return lists.every((list) => list.unwrap().data.length === 1);
  };
  while (!(await has())) await Bun.sleep(20);
  expect(Math.max(...links())).toBeLessThanOrEqual(5);
  await Promise.all(phones.map((each) => each.close()));
}, 60_000);
