import { describe, expect, test } from "bun:test";

import { createIntakes } from "../intake.js";
import { createPace } from "../pace.js";
import { until } from "./fixtures.js";

/** Keeps the event loop for `ms`, as checking signatures does. */
const busy = (ms: number): void => {
  const from = performance.now();
  while (performance.now() - from < ms);
};
const frame = (from: number, n: number): Uint8Array => Uint8Array.of(from, n);

describe("the frames of many sockets on one event loop", () => {
  test("a timer due meanwhile runs before a crowd's frames are all taken", async () => {
    const intakes = createIntakes(createPace(), 1e6);
    let taken = 0;
    const work = { receive: () => (busy(5), void (taken += 1)), overflowed: () => undefined };
    let ranAt = 0;
    setTimeout(() => (ranAt = taken), 1);
    // all of it arrives in one turn of the loop, as it does from sockets that were all waiting
    for (let socket = 0; socket < 20; socket += 1) {
      const intake = intakes(work);
      for (let n = 0; n < 5; n += 1) intake.receive(frame(socket, n));
    }
    expect(await until(() => taken === 100)).toBe(true);
    expect(ranAt).toBeGreaterThan(0);
    expect(ranAt).toBeLessThan(20);
  });

  test("a socket's own frames keep their order, and one that brings many holds nobody up", async () => {
    const intakes = createIntakes(createPace(), 1e6);
    const seen: (readonly [number, number])[] = [];
    const reads = {
      receive: ([from = 0, n = 0]: Uint8Array) => {
        busy(2);
        seen.push([from, n]);
      },
      overflowed: () => undefined,
    };
    const [many, one] = [intakes(reads), intakes(reads)];
    for (let n = 0; n < 100; n += 1) many.receive(frame(1, n));
    one.receive(frame(2, 0));
    let closed = -1;
    many.closed(() => (closed = seen.length));
    expect(await until(() => closed >= 0)).toBe(true);
    expect(seen.filter(([from]) => from === 1).map(([, n]) => n)).toEqual(
      Array.from({ length: 100 }, (_, n) => n),
    );
    expect(seen.findIndex(([from]) => from === 2)).toBeLessThan(20);
    // what it sent before it closed was acted on, and the closing came after
    expect(closed).toBe(101);
  });

  test("a socket that brings more than may wait is told so once what it brought is taken", async () => {
    const intakes = createIntakes(createPace(), 100);
    let taken = 0;
    let told = -1;
    const intake = intakes({
      receive: () => {
        busy(1);
        taken += 1;
      },
      overflowed: () => (told = taken),
    });
    for (let n = 0; n < 500; n += 1) intake.receive(frame(1, n % 200));
    expect(await until(() => told >= 0)).toBe(true);
    // the ones that found no time in the first turn, and no more than may wait: two bytes each
    expect(told).toBe(taken);
    expect(taken).toBeGreaterThan(50);
    expect(taken).toBeLessThan(100);
  });
});
