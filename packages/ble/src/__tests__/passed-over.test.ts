import { peer } from "@syncmesh/transport/test-fixtures";
import { expect, test } from "bun:test";

import { createPassedOver } from "../passed-over.js";
import { virtualAir } from "../testing/index.js";
import { bleTransport } from "../transport.js";

test("two that have each other reach one that is full, and through it everybody", async () => {
  const air = virtualAir();
  const open = async (at: number, reach: readonly string[], maxLinks: number) => {
    const { context } = peer(at * 40, `acct_${String(at)}`);
    const transport = bleTransport({
      characteristicUuid: "c",
      maxLinks,
      radio: air.createRadio(String(at), reach),
      serviceUuid: "s",
      spreadMs: 0,
      tickMs: 100,
    });
    await transport.start(context);
    return transport;
  };
  /** Phones say that they are there again and again. */
  const wait = async (holds: () => boolean): Promise<void> => {
    for (let turns = 0; !holds() && turns < 100; turns += 1) {
      air.readvertise();
      await air.settle();
      await Bun.sleep(20);
    }
  };
  const full = await open(1, ["2", "3"], 2);
  const others = [await open(2, ["1"], 2), await open(3, ["1"], 2)];
  const few = [await open(4, ["5"], 3), await open(5, ["4"], 3)];
  await wait(() => full.reaches?.().size === 2 && few.every((each) => each.reaches?.().size === 1));
  // what each says of itself in the air follows a moment after its last link
  await Bun.sleep(400);

  air.setReach("1", ["2", "3", "4", "5"]);
  air.setReach("4", ["5", "1"]);
  air.setReach("5", ["4", "1"]);
  await wait(() => (full.reaches?.().size ?? 0) > 2);
  expect(full.reaches?.().size).toBe(3);
  for (const each of [full, ...others, ...few]) await each.stop();
});

test("asks less and less often, and nobody who is reached or has a place", async () => {
  const asked: string[] = [];
  let looks = true;
  const { heard } = createPassedOver({
    ask: (key) => asked.push(key),
    isReached: (key) => key === "reached",
    looks: () => looks,
    tickMs: 5,
  });
  const listen = async (turns: number): Promise<void> => {
    for (let turn = 0; turn < turns; turn += 1) {
      heard("reached", "full");
      heard("roomy", "room");
      heard("full", "full");
      await Bun.sleep(2);
    }
  };
  heard("full", "full");
  expect(asked).toEqual([]);
  await listen(100);
  expect(new Set(asked)).toEqual(new Set(["full"]));
  // each pause is twice the one before: some 10, 20, 40, 80 and 160 milliseconds, more or less
  expect(asked.length).toBeLessThan(9);
  looks = false;
  const before = asked.length;
  await listen(20);
  expect(asked).toHaveLength(before);
});
