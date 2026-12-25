import type { MergeSpec } from "@syncmesh/kernel";

import { createEngine, createMemoryEventStore, openEngine } from "@syncmesh/engine";
import { counterValue, createHlcClock } from "@syncmesh/kernel";
import { column, seed } from "@syncmesh/kernel/test-fixtures";
import { createIdentity, issueBlank, signEvent } from "@syncmesh/wire";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { A, B, N1, NOTES, at, event } from "../driver-tests/fixtures.js";
import { openStores } from "../open-stores.js";
import { openPair } from "./pair.js";

const VIEWS = column("views");
const merge: MergeSpec = new Map([[NOTES, new Map([[VIEWS, "counter" as const]])]]);
const holder = createIdentity(seed(2)).unwrap();
const author = createIdentity(seed(3)).unwrap();
const clock = () => createHlcClock({ now: () => at(100) });
const bump = (n: number, by: number) =>
  signEvent(
    {
      ...event(author.peerId, n, 10 * n),
      changes: [{ kind: "update", table: NOTES, key: N1, patch: new Map([[VIEWS, { "+": by }]]) }],
    },
    author,
  );

async function open(log: string) {
  const stores = (await openStores(await openPair(log))).unwrap();
  const engine = (
    await openEngine({
      peerId: A,
      clock: clock(),
      store: stores.events,
      stateStore: stores.state,
      atomic: stores.atomic,
      keyHolder: holder.peerId,
      merge,
    })
  ).unwrap();
  return { engine, close: stores.close };
}

test("SQLite keeps the accepted increments across compaction, restart and stale repair", async () => {
  const dir = mkdtempSync(join(tmpdir(), "syncmesh-counter-reopen-"));
  const log = join(dir, "store.db");
  const kept = bump(1, 4);
  const refused = bump(2, 5);
  const later = bump(3, -1);
  const blank = issueBlank(holder, refused.event, { reason: "refused", tag: "NotAllowed" });
  const peer = createEngine({ peerId: B, clock: clock(), store: createMemoryEventStore(), merge });
  (await peer.receiveBatch([kept, refused, later])).unwrap();
  try {
    const first = await open(log);
    try {
      (await first.engine.receiveBatch([kept, refused])).unwrap();
      (await first.engine.receiveBatch([blank])).unwrap();
      first.engine.acknowledge(holder.peerId, first.engine.coverage().synced, at(500));
      expect((await first.engine.compact({ now: at(500) })).unwrap().removed).toBe(2);
    } finally {
      await first.close();
    }
    const second = await open(log);
    try {
      const { engine } = second;
      expect((await engine.blanksHeld()).unwrap()).toHaveLength(0);
      (await engine.repairRows(NOTES, peer.rowRecords(NOTES, [N1]))).unwrap();
      (await engine.receiveBatch([later])).unwrap();
      expect(counterValue(engine.row(NOTES, N1)?.get(VIEWS) ?? null)).toBe(3);
    } finally {
      await second.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
