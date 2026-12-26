import type { LogEntry } from "@syncmesh/engine";

import { describe, expect, test } from "bun:test";

import type { Line } from "../change-log.js";

import { createChangeLog } from "../change-log.js";
import { measure } from "../measures.js";

const entry = (event: LogEntry["event"], fields: LogEntry["fields"]): LogEntry => ({
  event,
  fields,
  level: "info",
  message: "",
});

/** The lines two devices would have written, with every time and byte known. */
const known = (): Line[] => {
  const lines: Line[] = [];
  let at = 0;
  const device = (name: string) =>
    createChangeLog({
      about: "known",
      device: name,
      now: () => at,
      ranking: "measured",
      write: (line) => void lines.push(JSON.parse(line)),
    });
  const [a, b] = [device("a"), device("b")];
  const change = (n: number, applied?: number): void => {
    at = n * 1000;
    a.log(entry("mesh.event.written", { eventId: `a-${n}` }));
    if (applied === undefined) return;
    at += applied;
    b.log(entry("mesh.event.folded", { eventId: `a-${n}`, lagMs: 1 }));
  };
  change(1, 100);
  change(2, 200);
  change(3, 40_000);
  change(4);
  at = 5000;
  a.log(entry("mesh.route", { before: "ble", peer: "b", transport: "lan" }));
  a.log(entry("mesh.sent", { bytes: 900, frames: 9, measuring: 90, peer: "b", transport: "lan" }));
  a.log(entry("engine.fold", { events: 1 }));
  return lines;
};

describe("what is counted from the records", () => {
  test("a delay, a late change, a missing one, a switch and the bytes, all known before", () => {
    expect(measure(known(), { at: 4500, link: "ble" })).toEqual({
      due: 4,
      delivered: 0.75,
      inTime: 0.5,
      median: 200,
      p95: 40_000,
      slowest: 40_000,
      switched: [500],
      bytesEach: 300,
      measuringEach: 30,
      same: false,
    });
  });

  test("a change that is applied twice counts once, and one nobody wrote counts not at all", () => {
    const lines = known();
    const again = lines.filter(({ kind }) => kind === "applied");
    const stray: Line = { at: 1, change: "z-1", device: "b", kind: "applied" };
    expect(measure([...lines, ...again, stray]).delivered).toBe(0.75);
  });
});
