import { describe, expect, test } from "bun:test";

import type { Connect } from "../transport-tests/index.js";

import { airTransport, createAir } from "../test-fixtures/index.js";
import { suitePeers, transportTests } from "../transport-tests/index.js";

/** A chain of radios in the air, each hearing only the ones beside it. */
const connect: Connect = async (peers) => {
  const air = createAir();
  const ends = peers.map((_, i) => airTransport(air, i, {}, { hears: [i - 1, i + 1] }));
  const transports = ends.map(({ transport }) => transport);
  await Promise.all(transports.map((transport, i) => transport.start(peers[i]!)));
  return {
    transports,
    settle: () => Bun.sleep(150),
    stop: async () => {
      await Promise.all(transports.map((transport) => transport.stop()));
    },
    chaos: {
      drop: air.drop,
      resyncAll: () => transports.forEach((transport) => transport.resync?.()),
      sever: () => peers.forEach((_, i) => air.away.add(i)),
      restore: () => air.away.clear(),
    },
  };
};

describe("a transport made with createTransport runs the transport contract", () => {
  for (const suiteCase of transportTests(connect)) test.concurrent(suiteCase.name, suiteCase.run);
});

describe("a transport made with createTransport", () => {
  test("ends the link on both sides when one of them stops", async () => {
    const [a, b] = suitePeers();
    const air = createAir();
    const [here, there] = [airTransport(air, 1), airTransport(air, 2)];
    await Promise.all([here.transport.start(a), there.transport.start(b)]);
    await Bun.sleep(150);
    expect([here.links.size, there.links.size]).toEqual([1, 1]);
    await there.transport.stop();
    await Bun.sleep(20);
    expect(here.links.size).toBe(0);
    await here.transport.stop();
  });

  test("a device whose door says no is not dialled again at each announcement", async () => {
    const [a, b] = suitePeers();
    const air = createAir();
    const [here, there] = [airTransport(air, 1), airTransport(air, 2)];
    let asked = 0;
    const admits = () => {
      asked += 1;
      return Promise.resolve(false);
    };
    await Promise.all([
      here.transport.start({ ...a, admits }),
      there.transport.start({ ...b, admits }),
    ]);
    await Bun.sleep(1000);
    expect(asked).toBeGreaterThan(0);
    expect(asked).toBeLessThanOrEqual(4);
    await Promise.all([here.transport.stop(), there.transport.stop()]);
  });
});
