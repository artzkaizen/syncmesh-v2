import type { PeerId, SeqNum } from "@syncmesh/kernel";
import type { OperationRow } from "@syncmesh/storage";

import { Result } from "@syncmesh/result";
import { describe, expect, test } from "bun:test";

import type { StatusLedger } from "../device/write.js";

import { watchStatus } from "../device/write.js";
import { serverKey } from "./fixtures.js";
import { until } from "./standing-docs-fixtures.js";

const accepted = { verdict: "accepted", issuedMs: 2 } as const;
// SAFETY: test fixture ids in the shapes the ledger stores
const row = {
  id: "w1",
  peer: "aa".repeat(32) as PeerId,
  seq: 1 as SeqNum,
  label: "rooms.add",
  atMs: 1,
  status: "applied",
} satisfies OperationRow;

type Read = Awaited<ReturnType<StatusLedger["get"]>>;

/** A ledger whose reads a test answers one by one, in whatever order it likes. */
const answeredByHand = () => {
  const reads: ((read: Read) => void)[] = [];
  const listeners = new Set<() => void>();
  const ledger: StatusLedger = {
    get: () => new Promise((resolve) => reads.push(resolve)),
    vouches: async () => Result.ok([]),
    onChange: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return {
    ledger,
    reads,
    changed: (): void => {
      for (const listener of listeners) listener();
    },
  };
};

describe("the status of a write, as its ledger is read", () => {
  test("a read that began before the answer was kept does not land over it", async () => {
    const { ledger, reads, changed } = answeredByHand();
    const watched = watchStatus({ ledger: () => ledger, server: () => serverKey.peerId }, "w1");
    const off = watched.subscribe(() => undefined);
    changed();
    // the later read is answered first, where the ledger can answer them so
    reads[1]?.(Result.ok({ ...row, answer: accepted }));
    reads[0]?.(Result.ok(row));
    // or the later one waits for the first, and is made then
    expect(
      await until(() => {
        reads[1]?.(Result.ok({ ...row, answer: accepted }));
        return watched.status().server === "accepted";
      }),
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(watched.status().server).toBe("accepted");
    off();
  });

  test("a read that fails leaves the status as it was last read", async () => {
    const { ledger, reads, changed } = answeredByHand();
    const watched = watchStatus({ ledger: () => ledger, server: () => serverKey.peerId }, "w1");
    const off = watched.subscribe(() => undefined);
    reads[0]?.(Result.ok({ ...row, answer: accepted }));
    expect(await until(() => watched.status().server === "accepted")).toBe(true);
    changed();
    expect(await until(() => reads.length === 2)).toBe(true);
    reads[1]?.(Result.err(new Error("the tab holding this copy closed")));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(watched.status().server).toBe("accepted");
    off();
  });
});
