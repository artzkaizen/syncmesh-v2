import { expect, test } from "bun:test";

import type { BleRadio } from "../radio.js";

import { createDials } from "../held.js";
import { createLane } from "../lane.js";
import { createLooking } from "../looking.js";
import { virtualAir } from "../testing/index.js";

/** A radio that writes down what it is asked for, and when each was done. */
const slow = (refuses: string) => {
  const log: string[] = [];
  const takes = (what: string, ms: number) => async () => {
    log.push(what);
    await Bun.sleep(ms);
    log.push(`${what} done`);
  };
  const radio: BleRadio = {
    ...virtualAir().createRadio("me"),
    connect: async (peripheralId) => {
      await takes(`dial ${peripheralId}`, 40)();
      if (peripheralId === refuses) throw new Error("timed out");
      return { connectionId: peripheralId };
    },
    startAdvertising: takes("announce", 1),
    startScan: takes("scan", 1),
    stopAdvertising: takes("be silent", 1),
    stopScan: takes("stop scan", 1),
    subscribe: async () => undefined,
  };
  return { log, radio };
};

test("the scan is left alone during a dial, and the radio after one that failed", async () => {
  const { log, radio } = slow("gone");
  const lane = createLane();
  const looking = createLooking(radio, "service", () => undefined);
  await looking.open({ serviceUuids: ["service"] }, lane);
  const dials = createDials(
    { characteristicUuid: "c", radio, serviceUuid: "service", spreadMs: 0 },
    lane,
  );
  const began = performance.now();
  const first = dials(() => "gone");
  // what is wanted by the time its turn comes is what is done, once
  looking.search("wait");
  looking.search("look");
  looking.search("wait");
  const second = dials(() => "here");
  const nobody = dials(() => undefined);
  expect((await first)?.isErr()).toBe(true);
  expect((await second)?.isOk()).toBe(true);
  expect(await nobody).toBeUndefined();
  expect(performance.now() - began).toBeGreaterThan(1000);
  expect(log).toEqual([
    "announce",
    "announce done",
    "scan",
    "scan done",
    "dial gone",
    "dial gone done",
    "stop scan",
    "stop scan done",
    "scan",
    "scan done",
    "dial here",
    "dial here done",
  ]);
  looking.close();
});
