import type { Transport, TransportCondition } from "@syncmesh/transport";

import { createFrameTransport } from "@syncmesh/transport";
import { expect, test } from "bun:test";

import { divide } from "../radio-division.js";

const radio = (name: string, kind: "ble" | "awdl", says: () => TransportCondition): Transport => ({
  ...createFrameTransport({ condition: says, kind, name, open: () => undefined }),
  search: () => undefined,
});

test("a radio that is switched off keeps its job, and another waits in its place", () => {
  let bluetooth: TransportCondition = "ok";
  const all = [radio("ble", "ble", () => bluetooth), radio("awdl", "awdl", () => "ok")];
  const names = () => divide(all).waiting.map(({ name }) => name);
  expect(names()).toEqual(["ble"]);
  bluetooth = "radio-off";
  // told to stop for being off, it would stay silent once it is on again
  expect(names()).toEqual(["ble", "awdl"]);
  bluetooth = "ok";
  expect(names()).toEqual(["ble"]);
});
