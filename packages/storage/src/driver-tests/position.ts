import type { SuiteCase } from "@syncmesh/engine";

import { check, equal } from "@syncmesh/engine";

import type { SqlDriver } from "../driver.js";
import type { Stores } from "../open-stores.js";
import type { ServerRooms } from "../room-store.js";
import type { OpenDriver } from "./index.js";

import { logPlacement, logTable } from "../namespace.js";
import { A, ACME, at, entry, seq } from "./fixtures.js";

const events = (driver: SqlDriver) => logTable("events", logPlacement(driver));

/** The log's position across a trim and a restart, over a server opened by `openServer`. */
export const positionCase = (
  openDriver: OpenDriver,
  openServer: (driver: SqlDriver) => Promise<{
    readonly stores: Stores;
    readonly rooms: ServerRooms;
  }>,
): SuiteCase => ({
  name: "one copy: the log's position never goes back, and no arrival number is given out twice, after a trim of the newest events",
  run: async () => {
    const before = await openServer(await openDriver("one-copy-position"));
    const room = before.rooms.open(String(ACME));
    for (const n of [1, 2, 3])
      (await room.append(entry(A, n, n * 10, { partition: ACME }))).unwrap();
    const reached = room.shared?.position() ?? 0;
    equal(room.shared?.count?.([ACME]), 3, "the reader sees the three committed writes");
    check(reached >= 3, "the position counts every event stored");
    const arrivals = async (stores: Stores) =>
      (
        await stores.driver.all(`SELECT arrival FROM ${events(stores.driver)} ORDER BY arrival`)
      ).map(([arrival]) => Number(arrival));
    const [, , newest] = await arrivals(before.stores);
    // every event goes, the newest among them
    equal(
      (await room.compactBelow(new Map([[A, seq(3)]]), "synced", at(1_000))).unwrap(),
      3,
      "trimmed",
    );
    before.rooms.close();
    await before.stores.close();
    const after = await openServer(await openDriver("one-copy-position"));
    const again = after.rooms.open(String(ACME));
    check(
      (again.shared?.position() ?? 0) >= reached,
      "the position did not go back across the restart",
    );
    (await again.append(entry(A, 4, 40, { partition: ACME }))).unwrap();
    equal(again.shared?.count?.([ACME]), 4, "the reader counts across trim and restart");
    const [next] = await arrivals(after.stores);
    check(
      next !== undefined && newest !== undefined && next > newest,
      "the next arrival is a new number",
    );
    after.rooms.close();
    await after.stores.close();
  },
});
