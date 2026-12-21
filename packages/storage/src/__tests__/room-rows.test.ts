import type { Engine } from "@syncmesh/engine";

import { openEngine } from "@syncmesh/engine";
import { createHlcClock } from "@syncmesh/kernel";
import { createIdentity, decodeSnapshotRows, encodeRecord, verifyCheckpoint } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { A, ACME, B, BODY, N2, NOTES, at, entry } from "../driver-tests/fixtures.js";
import { openStores } from "../open-stores.js";
import { openServerRooms } from "../room-store.js";
import { openPair } from "./pair.js";

/**
 * The rows as they stand and the statement over them (plan/api-redesign.md, 15.1 part 7) are
 * one reading of the database. An event's rows are in the database from the moment its
 * transaction commits, and the room hears of the event a moment later: a join served in between
 * must not be handed the statement of the state before with the rows of the state after.
 */
const HOLDER = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => i + 7)).unwrap();

/** How many turns of the microtask queue the room's hearing of a commit is held back by. */
const HOPS = 400;

/** A one-copy server whose rooms hear of a stored event some microtasks after its commit. */
const openServer = async () => {
  const stores = (await openStores(await openPair(), { oneCopy: true })).unwrap();
  const engine: Engine = (
    await openEngine({
      peerId: B,
      clock: createHlcClock({ now: () => at(1_000) }),
      store: stores.events,
      stateStore: stores.state,
      atomic: stores.atomic,
      rows: "on-demand",
      parks: "caller",
      keyHolder: HOLDER.peerId,
    })
  ).unwrap();
  const late: Engine["onStored"] = (listener) =>
    engine.onStored((entries) => {
      let hops = Promise.resolve();
      for (let n = 0; n < HOPS; n += 1) hops = hops.then(() => undefined);
      void hops.then(() => listener(entries));
    });
  const rooms = (
    await openServerRooms({
      driver: stores.driver,
      events: stores.events,
      engine: { ...engine, onStored: late },
      holder: HOLDER,
      now: () => at(1_000),
    })
  ).unwrap();
  return { stores, rooms };
};

/** Whether every set's rows hash to what its statement signs, and how many rows that is. */
function sound(standing: {
  readonly sets: readonly {
    readonly pages: readonly Uint8Array[];
    readonly statement: Uint8Array;
    readonly coverage: ReadonlyMap<string, number>;
  }[];
}) {
  let rows = 0;
  for (const set of standing.sets) {
    const held = set.pages.flatMap((page) => decodeSnapshotRows(page).unwrap());
    rows += held.length;
    const hashed = held.map((row) => ({
      table: String(row.table),
      key: String(row.key),
      record: encodeRecord(row.record),
    }));
    const verified = verifyCheckpoint(set.statement, HOLDER.peerId, hashed);
    if (verified.isErr()) return { ok: false, rows, why: verified.error.message };
    // the positions are the statement's own: what catch-up starts from is what the rows stand for
    if (Number(verified.value.coverage.get(A) ?? 0) !== Number(set.coverage.get(A) ?? 0))
      return { ok: false, rows, why: "the set's positions are not the statement's" };
  }
  return { ok: true, rows, why: "" };
}

describe("rows as they stand, read while an event's commit has not been heard yet", () => {
  test("the statement is over the rows it is sent with, and its positions count the event", async () => {
    const { stores, rooms } = await openServer();
    const acme = rooms.open(String(ACME));
    (await acme.append(entry(A, 1, 10, { partition: ACME }))).unwrap();
    // long enough for the room to have heard of the first: its statement is made and kept
    await new Promise((resolve) => setTimeout(resolve, 5));
    const first = (await acme.shared?.standingRows?.())?.unwrap();
    if (first === undefined) throw new Error("fixture: the room serves no rows as they stand");
    expect(sound(first)).toEqual({ ok: true, rows: 1, why: "" });
    expect(first.sets.map((set) => [set.room, Number(set.coverage.get(A) ?? 0)])).toContainEqual([
      String(ACME),
      1,
    ]);

    // the second event commits; the room has not heard of it when the join is served
    const made = entry(A, 2, 20, { partition: ACME });
    const another = {
      kind: "insert",
      table: NOTES,
      key: N2,
      row: new Map([[BODY, "two"]]),
    } as const;
    (await acme.append({ ...made, event: { ...made.event, changes: [another] } })).unwrap();
    const second = (await acme.shared?.standingRows?.())?.unwrap();
    if (second === undefined) throw new Error("fixture: the room serves no rows as they stand");
    expect(sound(second)).toEqual({ ok: true, rows: 2, why: "" });
    expect(Number(second.sets.find((set) => set.room === String(ACME))?.coverage.get(A))).toBe(2);
    rooms.close();
    await stores.close();
  });

  test("with nothing stored in between, the kept statement is the one sent again", async () => {
    const { stores, rooms } = await openServer();
    const acme = rooms.open(String(ACME));
    (await acme.append(entry(A, 1, 10, { partition: ACME }))).unwrap();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const first = (await acme.shared?.standingRows?.())?.unwrap();
    const again = (await acme.shared?.standingRows?.())?.unwrap();
    expect(again?.sets.map((set) => set.statement)).toEqual(
      first?.sets.map((set) => set.statement) ?? [],
    );
    rooms.close();
    await stores.close();
  });
});
