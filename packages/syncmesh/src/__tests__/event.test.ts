import type { SqlDriver } from "@syncmesh/storage";

import { bleTransport } from "@syncmesh/ble";
import { virtualAir } from "@syncmesh/ble/testing";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { lan } from "@syncmesh/transports";
import { virtualLan } from "@syncmesh/transports/testing";
import { expect, test } from "bun:test";

import { phone } from "./two-phones.js";

const crew = { organizationId: "crew" };
const until = async (holds: () => boolean | Promise<boolean>): Promise<number> => {
  const began = performance.now();
  while (!(await holds())) await Bun.sleep(50);
  return performance.now() - began;
};

interface Person {
  /** The network it is on, if it is on one. */
  readonly wifi?: string;
  /** Whom its Bluetooth hears; everybody, where nothing is said. */
  readonly near?: readonly string[];
}

/** People at one event, each with a phone that has Bluetooth, and some on a network as well. */
const event = (people: Readonly<Record<string, Person>>) => {
  const air = virtualAir(517);
  const networks = new Map<string, ReturnType<typeof virtualLan>>();
  const phones = new Map<string, ReturnType<typeof phone>>();
  const drivers = new Map<string, SqlDriver>();
  let turn = 0;
  const come = (name: string): void => {
    const { wifi, near } = people[name] ?? {};
    const driver = drivers.get(name) ?? bunSqliteDriver(":memory:");
    // a phone that comes back has what it had: closing the client leaves its database be
    drivers.set(name, { ...driver, close: () => Promise.resolve() });
    const bluetooth = bleTransport({
      characteristicUuid: "c",
      group: "crew",
      markMs: 200,
      maxLinks: 4,
      radio: air.createRadio(name, near),
      serviceUuid: "s",
      spreadMs: 100,
      tickMs: 200,
    });
    const network = wifi === undefined ? undefined : (networks.get(wifi) ?? virtualLan());
    if (wifi !== undefined && network !== undefined) networks.set(wifi, network);
    const own = network?.createNetwork(`${name}-${String((turn += 1))}`);
    const over = own && lan({ announceEveryMs: 300, id: "crew", network: own, spreadMs: 50 });
    phones.set(
      name,
      phone(over === undefined ? [bluetooth] : [bluetooth, over], drivers.get(name)),
    );
  };
  const beat = setInterval(air.readvertise, 100);
  const all = () => [...phones.values()];
  const overs = (name: string, radio: string): number =>
    phones
      .get(name)
      ?.devices.get()
      .filter(({ over }) => over.includes(radio)).length ?? 0;
  return {
    come,
    go: async (name: string): Promise<void> => {
      const leaving = phones.get(name);
      phones.delete(name);
      await leaving?.close();
    },
    add: async (name: string, id: string) =>
      (await phones.get(name)?.api.add({ ...crew, id }))?.unwrap(),
    /** How long it took until everybody who is there holds the same `total` notes. */
    same: (total: number) =>
      until(async () => {
        const lists = await Promise.all(all().map((each) => each.api.list(crew)));
        return lists.every((list) => list.unwrap().data.length === total);
      }),
    links: (radio: string) => [...phones.keys()].map((name) => overs(name, radio)),
    /** From now on these hear each other. */
    near: (names: readonly string[]): void => {
      for (const name of names) air.setReach(name, undefined);
    },
    settled: () => until(() => all().every((each) => each.devices.get().length > 0)),
    close: async () => {
      clearInterval(beat);
      await Promise.all(all().map((each) => each.close()));
    },
  };
};
const named = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, at) => `${prefix}${String(at)}`);

test("on one network nobody spends Bluetooth on who is on it too, and who is not is let in", async () => {
  const [staff, guests] = [named("staff", 10), named("guest", 3)];
  const people = Object.fromEntries([
    ...staff.map((name) => [name, { wifi: "hall" }]),
    ...guests.map((name) => [name, {}]),
  ]);
  const hall = event(people);
  for (const name of staff) hall.come(name);
  await hall.settled();
  await Bun.sleep(1500);
  // a few found each other over Bluetooth before the network was there
  const before = hall.links("ble").reduce((sum, count) => sum + count, 0);
  for (const name of guests) hall.come(name);
  await hall.settled();
  await hall.add("guest0", "from outside");
  await hall.add("staff3", "from the hall");
  expect(await hall.same(2)).toBeLessThan(3000);
  expect(before).toBeLessThan(10);
  await hall.close();
}, 60_000);

/** Two groups that are each well linked, and out of each other's range until they meet. */
const apart = async (wifi: boolean) => {
  const [here, there] = [named("a", 6), named("b", 6)];
  const both = event(
    Object.fromEntries(
      [here, there].flatMap((group, at) =>
        group.map((name) => [name, { near: group, ...(wifi && { wifi: `net ${String(at)}` }) }]),
      ),
    ),
  );
  for (const name of [...here, ...there]) both.come(name);
  await both.settled();
  await Bun.sleep(1500);
  await both.add("a0", "one");
  await both.add("b0", "two");
  await Bun.sleep(1000);
  return { ...both, meet: () => both.near([...here, ...there]) };
};

test("two networks side by side, on which nobody looks for anybody, find each other", async () => {
  const office = await apart(true);
  office.meet();
  // what each holds has to be old enough to be no note on its way
  expect(await office.same(2)).toBeLessThan(25_000);
  // and it takes a few of them, not everybody
  expect(office.links("ble").filter((count) => count > 0).length).toBeLessThan(12);
  await office.close();
}, 60_000);

test("two crowds that meet, where everybody has links enough, become one", async () => {
  const crowds = await apart(false);
  crowds.meet();
  expect(await crowds.same(2)).toBeLessThan(25_000);
  await crowds.add("b3", "after they met");
  expect(await crowds.same(3)).toBeLessThan(3000);
  await crowds.close();
}, 60_000);

test("people leave and come back, others write meanwhile, and nobody lacks a note", async () => {
  const names = [...named("hall", 8), ...named("yard", 8)];
  const day = event(
    Object.fromEntries(
      names.map((name) => [name, name.startsWith("hall") ? { wifi: "hall" } : {}]),
    ),
  );
  for (const name of names) day.come(name);
  await day.settled();
  let written = 0;
  for (const [at, name] of names.entries()) {
    if (at % 2 === 0) continue;
    await day.go(name);
    await day.add(names[at - 1] ?? "", `while ${name} was gone`);
    written += 1;
    day.come(name);
    await day.add(name, `from ${name}, back`);
    written += 1;
  }
  await day.same(written);
  // half of them for good, those that held the others together among them
  for (const name of names.slice(4, 12)) await day.go(name);
  await day.add("hall0", "after the end");
  await day.same(written + 1);
  await day.close();
}, 90_000);
