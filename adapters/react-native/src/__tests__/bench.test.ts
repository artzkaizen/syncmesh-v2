import type { Search } from "@syncmesh/transport";

import { describe, expect, mock, test } from "bun:test";

import type { BatteryGauge } from "../phone.js";

void mock.module("expo", () => ({ requireOptionalNativeModule: () => null }));
void mock.module("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: () => undefined }), currentState: "active" },
}));
const { BenchRefused, benchRadio } = await import("../bench.js");

/** A phone that uses 400 mW by itself, and a radio on top of it, at four volts. */
const bench = (uses: Readonly<Record<Search | "linked" | "send", number>>) => {
  let state: keyof typeof uses = "off";
  let linked = false;
  const gauge = (): BatteryGauge => ({
    charging: false,
    // some phones say what flows out as a negative number
    microamps: -((400 + uses[state] + (Math.random() - 0.5) * 6) / 4) * 1000,
    millivolts: 4000,
  });
  return {
    gauge,
    link: () => (linked = true),
    radio: {
      linked: () => linked,
      search: (how: Search) => (state = how === "off" && linked ? "linked" : how),
      send: () => void (state = "send"),
    },
  };
};
const quick = { everyMs: 1, holdMs: 60 };

describe("benchRadio", () => {
  test("takes away what the phone uses without the radio, in each of its states", async () => {
    const { gauge, link, radio } = bench({ off: 0, wait: 6, look: 90, linked: 4, send: 120 });
    const steps: string[] = [];
    const running = benchRadio(radio, {
      ...quick,
      gauge,
      onStep: (step) => {
        steps.push(step);
        if (step === "the radio looks") link();
      },
    });
    const costs = await running;
    expect(costs.wait).toBeWithin(2, 10);
    expect(costs.look).toBeWithin(80, 100);
    expect(costs.linked).toBeWithin(0, 8);
    expect(costs.send).toBeWithin(110, 130);
    expect(steps.at(-1)).toBe("done");
  });

  test("measures nothing on a phone that is plugged in, or that does not say", async () => {
    const plugged = () => ({ charging: true, microamps: 1000, millivolts: 4000 });
    await expect(benchRadio({}, { ...quick, gauge: plugged })).rejects.toThrow(BenchRefused);
    const silent = () => ({ charging: false, level: 0.8 });
    await expect(benchRadio({}, { ...quick, gauge: silent })).rejects.toThrow("does not say");
  });
});
