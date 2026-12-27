import type { Air } from "@syncmesh/transport/test-fixtures";
import type { LinkFacts, MediumLink } from "syncmesh/transports";

import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { AIR_BYTES, airTransport, createAir } from "@syncmesh/transport/test-fixtures";
import { describe, expect, test } from "bun:test";
import { createTransport } from "syncmesh/transports";

import { phone, twoPhones } from "./two-phones.js";

const crew = { organizationId: "crew" };

type Phone = ReturnType<typeof phone>;
const add = async (device: Phone, id: string): Promise<void> => {
  (await device.api.add({ ...crew, id })).unwrap();
};
const sees = async (device: Phone, id: string): Promise<number> => {
  const began = performance.now();
  while (!(await device.api.list(crew)).unwrap().data.some((note) => note.id === id))
    await Bun.sleep(10);
  return performance.now() - began;
};

describe("a transport of the app's own", () => {
  test("two phones find each other, and sync in small packets of which some are lost", async () => {
    const air = createAir(0.1);
    const [one, two] = [1, 2].map((me) =>
      phone([airTransport(air, me, { packetBytes: 100 }).transport]),
    );
    if (one === undefined || two === undefined) throw new Error("two phones");
    await add(one, "from one");
    await add(two, "from two");
    await Promise.all([sees(two, "from one"), sees(one, "from two")]);
    expect(air.largest()).toBeLessThanOrEqual(100);
    await Promise.all([one.close(), two.close()]);
    expect(air.radios.size).toBe(0);
  });

  test("a device that went away and is told so is connected to again when it is heard", async () => {
    const air = createAir();
    const [near, far] = [airTransport(air, 1), airTransport(air, 2)];
    const [one, two] = [phone([near.transport]), phone([far.transport])];
    await add(one, "before");
    await sees(two, "before");
    air.away.add(2);
    for (const { links } of [near, far]) for (const link of links.values()) link.closed();
    await add(one, "meanwhile");
    air.away.delete(2);
    await sees(two, "meanwhile");
    await Promise.all([one.close(), two.close()]);
  });

  test("a phone whose app started again goes on, though nobody told the other one", async () => {
    const air = createAir();
    const driver = { ...bunSqliteDriver(":memory:"), close: () => Promise.resolve() };
    const one = phone([airTransport(air, 1).transport]);
    const two = phone([airTransport(air, 2).transport], driver);
    for (let i = 0; i < 20; i += 1) await add(one, `n${i}`);
    await sees(two, "n19");
    // one still holds its link to the app that is gone, with all it numbered on it
    await two.close();
    await add(one, "meanwhile");
    const again = phone([airTransport(air, 2).transport], driver);
    await sees(again, "meanwhile");
    await add(again, "back");
    await sees(one, "back");
    await Promise.all([one.close(), again.close()]);
  }, 20_000);

  test("one that is a socket is not cut into packets", async () => {
    const ends: (MediumLink | undefined)[] = [undefined, undefined];
    let largest = 0;
    const socket = (at: 0 | 1) =>
      createTransport({
        name: "socket",
        open: (medium) => {
          ends[at] = medium.link({
            stream: true,
            send: (bytes) => {
              largest = Math.max(largest, bytes.length);
              const copy = bytes.slice();
              const deliver = (): void =>
                void (ends[1 - at] === undefined
                  ? setTimeout(deliver, 1)
                  : ends[1 - at]?.received(copy));
              setTimeout(deliver, 1);
            },
          });
          return () => undefined;
        },
      });
    const phones = await twoPhones(200_000);
    await phones.add([socket(0), socket(1)]);
    await phones.here();
    expect(largest).toBeGreaterThan(100_000);
    await phones.close();
  });

  test("a link that costs money is used only while no free one is there", async () => {
    const [paid, free] = [createAir(), createAir()];
    let bytes = 0;
    const counted: Air = {
      ...paid,
      send: (from, to, kind, sent) => {
        if (kind === AIR_BYTES) bytes += sent.length;
        paid.send(from, to, kind, sent);
      },
    };
    const phones = await twoPhones(500_000);
    // both were measured, and both wait cheaply: neither is kept for something big
    const costs = { wait: 5, look: 60, linked: 3, send: 80, raiseMs: 500 };
    const pair = (air: Air, name: string, facts: LinkFacts) =>
      phones.add([
        airTransport(air, 1, facts, { name, costs }).transport,
        airTransport(air, 2, facts, { name, costs }).transport,
      ]);
    await pair(counted, "mobile", { metered: true, capacity: 100_000_000 });
    await pair(free, "zigbee", { capacity: 2_000_000 });
    await phones.here();
    expect(bytes).toBeLessThan(600_000);
    const before = bytes;
    await phones.note("over the free one");
    expect(bytes - before).toBeLessThan(200);
    free.away.add(1);
    await phones.note("over the paid one");
    expect(bytes - before).toBeGreaterThan(200);
    await phones.close();
  });

  test("many pairs, a third of the packets lost and phones out of reach for a while", async () => {
    const lossy = async (nth: number): Promise<void> => {
      const air = createAir(0.3);
      const ends = [1, 2].map((me) => airTransport(air, me, { packetBytes: 180 }));
      const [one, two] = ends.map(({ transport }) => phone([transport]));
      if (one === undefined || two === undefined) throw new Error("two phones");
      for (let i = 0; i < 4; i += 1) {
        const [from, to] = i % 2 === 0 ? [one, two] : [two, one];
        await add(from, `n${i}`);
        // out of reach just after it was written; on every other pair, the radio says so
        air.away.add(1);
        if (nth % 2 === 0)
          for (const { links } of ends) for (const link of links.values()) link.closed();
        await Bun.sleep(100);
        air.away.delete(1);
        await sees(to, `n${i}`);
      }
      await Promise.all([one.close(), two.close()]);
    };
    await Promise.all(Array.from({ length: 10 }, (_, nth) => lossy(nth)));
  }, 60_000);
});
