import type { BleRadio } from "@syncmesh/ble";

import { bleTransport } from "@syncmesh/ble";
import { virtualAir } from "@syncmesh/ble/testing";
import { lan } from "@syncmesh/transports";
import { virtualLan } from "@syncmesh/transports/testing";
import { describe, expect, test } from "bun:test";

import { phone } from "./two-phones.js";

const crew = { organizationId: "crew" };
type Client = ReturnType<typeof phone>;

/** One packet of 512 bytes in this time: some 34 KB a second, as Bluetooth between phones is. */
const PACKET_MS = 15;

const held = async (client: Client): Promise<ReadonlySet<string>> =>
  new Set((await client.api.list(crew)).unwrap().data.map(({ id }) => id));
const until = async (holds: () => Promise<boolean>): Promise<number> => {
  const began = performance.now();
  while (!(await holds())) await Bun.sleep(20);
  return performance.now() - began;
};

/** An air whose radios are as slow as real ones, with what goes over it counted. */
const slowAir = () => {
  const air = virtualAir(517);
  let bytes = 0;
  const radio = (id: string): BleRadio => {
    const own = air.createRadio(id);
    let free = 0;
    const takes = async (value: string): Promise<void> => {
      bytes += value.length * 0.75;
      const now = performance.now();
      free = Math.max(free, now) + PACKET_MS;
      await Bun.sleep(free - now);
    };
    return {
      ...own,
      setCharacteristicValue: async (service, characteristic, value, notify, to) => {
        await takes(value);
        return own.setCharacteristicValue(service, characteristic, value, notify, to);
      },
      write: async (connection, service, characteristic, value, type) => {
        await takes(value);
        return own.write(connection, service, characteristic, value, type);
      },
    };
  };
  const beat = setInterval(() => air.readvertise(), 250);
  return {
    bytes: () => bytes,
    join: async (client: Client, id: string) =>
      (await client["~mesh"].opened).transports.add(
        bleTransport({
          characteristicUuid: "c",
          group: "crew",
          radio: radio(id),
          serviceUuid: "s",
          spreadMs: 0,
        }),
      ),
    outOfReach: (ids: readonly string[], ms: number): void => {
      for (const id of ids) air.setReach(id, []);
      setTimeout(() => ids.forEach((id) => air.setReach(id)), ms);
    },
    close: () => clearInterval(beat),
  };
};

/** A phone with this many notes. */
const full = async (notes: number): Promise<Client> => {
  const one = phone();
  for (let at = 0; at < notes; at += 1)
    (await one.api.add({ ...crew, id: `n${String(at)}` })).unwrap();
  return one;
};

describe("a second link to a phone that is linked already", () => {
  test.concurrent("carries what is written from then on", async () => {
    const air = slowAir();
    const wifi = virtualLan();
    const [one, two] = [phone(), phone()];
    await Promise.all([air.join(one, "one"), air.join(two, "two")]);
    (await one.api.add({ ...crew, id: "before" })).unwrap();
    await until(async () => (await held(two)).has("before"));
    for (const [id, client] of [
      ["one", one],
      ["two", two],
    ] as const)
      await (
        await client["~mesh"].opened
      ).transports.add(lan({ id: "crew", network: wifi.createNetwork(id) }));
    // both phones have both links
    await until(async () =>
      [one, two].every((each) => each.devices.get().some(({ over }) => over.length === 2)),
    );
    for (const [from, to, id] of [
      [one, two, "there"],
      [two, one, "back"],
    ] as const) {
      (await from.api.add({ ...crew, id })).unwrap();
      // it was sent over neither: the session went by the name of the link that had begun it
      expect(await until(async () => (await held(to)).has(id))).toBeLessThan(2000);
    }
    air.close();
    await Promise.all([one.close(), two.close()]);
  }, 20_000);
});

describe("a phone with much to hand over meets one that has nothing", () => {
  test.concurrent("a note written meanwhile does not wait for the rest", async () => {
    const air = slowAir();
    const [one, two] = [await full(1200), phone()];
    await Promise.all([air.join(one, "one"), air.join(two, "two")]);
    await until(async () => (await held(two)).size > 200);
    (await one.api.add({ ...crew, id: "now" })).unwrap();
    expect(await until(async () => (await held(two)).has("now"))).toBeLessThan(3000);
    // the last ones came first, and the rest is still under way
    const sofar = await held(two);
    expect(sofar.has("n1199")).toBe(true);
    expect(sofar.size).toBeLessThan(1000);
    await until(async () => (await held(two)).size === 1201);
    air.close();
    await Promise.all([one.close(), two.close()]);
  }, 40_000);

  test.concurrent("out of reach for a moment, it goes on where it was", async () => {
    const air = slowAir();
    const [one, two] = [await full(800), phone()];
    await Promise.all([air.join(one, "one"), air.join(two, "two")]);
    await until(async () => (await held(two)).size > 300);
    air.outOfReach(["one", "two"], 2000);
    await until(async () => (await held(two)).size === 800);
    // some 100 bytes each and what they are said with, and not twice of everything
    expect(air.bytes()).toBeLessThan(800 * 400);
    air.close();
    await Promise.all([one.close(), two.close()]);
  }, 40_000);

  test.concurrent("a faster link that comes up takes over what is left", async () => {
    const air = slowAir();
    const wifi = virtualLan();
    const [one, two] = [await full(3000), phone()];
    await Promise.all([air.join(one, "one"), air.join(two, "two")]);
    await until(async () => (await held(two)).size > 300);
    for (const [id, client] of [
      ["one", one],
      ["two", two],
    ] as const)
      await (
        await client["~mesh"].opened
      ).transports.add(lan({ id: "crew", network: wifi.createNetwork(id) }));
    // over Bluetooth alone it is more than twenty seconds
    expect(await until(async () => (await held(two)).size === 3000)).toBeLessThan(10_000);
    air.close();
    await Promise.all([one.close(), two.close()]);
  }, 40_000);

  test.concurrent("of three that have the same it takes a long run from one", async () => {
    const air = slowAir();
    const wifi = virtualLan();
    const [one, more, third] = [await full(700), phone(), phone()];
    for (const [id, client] of [
      ["one", one],
      ["more", more],
      ["third", third],
    ] as const)
      await (
        await client["~mesh"].opened
      ).transports.add(lan({ id: "crew", network: wifi.createNetwork(id) }));
    for (const each of [more, third]) await until(async () => (await held(each)).size === 700);
    const two = phone();
    await Promise.all([
      air.join(one, "one"),
      air.join(more, "more"),
      air.join(third, "third"),
      air.join(two, "two"),
    ]);
    expect(await until(async () => (await held(two)).size === 700)).toBeLessThan(25_000);
    // from each of the three it would be some 500 KB
    expect(air.bytes()).toBeLessThan(700 * 550);
    air.close();
    await Promise.all([one, more, third, two].map((each) => each.close()));
  }, 40_000);
});
