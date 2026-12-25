import type { SuiteCase } from "@syncmesh/engine";

import { check, equal, openEngine } from "@syncmesh/engine";
import { createHlcClock, parsePartitionKey } from "@syncmesh/kernel";
import { createIdentity } from "@syncmesh/wire";

import type { SqlDriver } from "../driver.js";
import type { OpenDriver } from "./index.js";

import { logPlacement, logTable } from "../namespace.js";
import { openStores } from "../open-stores.js";
import { openServerRooms } from "../room-store.js";
import { carrierCases } from "./carriers.js";
import { A, ACME, B, BODY, N1, NOTES, at, entry, ids2, seq } from "./fixtures.js";
import { positionCase } from "./position.js";

const GLOBEX = parsePartitionKey("org:globex").unwrap();
/** The key the server's answers and blanks are signed with. */
const HOLDER = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => i + 7)).unwrap();
const signing = { holder: HOLDER, now: () => at(1_000) };
const events = (driver: SqlDriver) => logTable("events", logPlacement(driver));

const openOneCopy = async (driver: SqlDriver) =>
  (await openStores(driver, { oneCopy: true })).unwrap();

/** A server's engine over one-copy stores: rows on demand, every write in one transaction. */
export const openServer = async (driver: SqlDriver) => {
  const stores = await openOneCopy(driver);
  const engine = (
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
  const rooms = (
    await openServerRooms({ driver: stores.driver, events: stores.events, engine, ...signing })
  ).unwrap();
  return { stores, engine, rooms };
};

const layoutCase = (openDriver: OpenDriver): SuiteCase => ({
  name: "one copy: an event is written with its room and its arrival order, and read by room",
  run: async () => {
    const driver = await openDriver("one-copy-layout");
    const stores = await openOneCopy(driver);
    const written = [
      entry(A, 1, 10, { partition: ACME }),
      entry(A, 2, 20, { partition: GLOBEX }),
      entry(A, 3, 30),
    ];
    (await stores.events.appendBatch(written)).unwrap();
    const rows = await stores.driver.all(
      `SELECT seq, room, arrival FROM ${events(stores.driver)} ORDER BY arrival`,
    );
    equal(
      rows.map(([seq, room]) => `${String(seq)}:${String(room)}`),
      ["1:org:acme", "2:org:globex", "3:"],
      "rooms in arrival order",
    );
    check(
      rows.every(([, , arrival], i) => i === 0 || Number(arrival) > Number(rows[i - 1]?.[2])),
      "arrival numbers rise in the order the events were written",
    );
    const acme = (await stores.events.allSince(new Map(), "synced", [ACME])).unwrap();
    equal(
      ids2(acme),
      ids2([written[0], written[2]].flatMap((e) => (e ? [e] : []))),
      "acme's slice",
    );
    const whole = (await stores.events.allSince(new Map())).unwrap();
    equal(ids2(whole), ids2(written), "the whole tail");
    await stores.close();
    // Upgrade an existing log before the server has installed its per-room counters.
    const upgraded = await openServer(await openDriver("one-copy-layout"));
    const room = upgraded.rooms.open(String(ACME));
    equal(room.shared?.count?.([ACME, ""]), 2, "one Acme write and one public write");
    equal(room.shared?.count?.([ACME, GLOBEX, ""]), 3, "the public write counts once");
    upgraded.rooms.close();
    await upgraded.stores.close();
  },
});

const oldLayoutCase = (openDriver: OpenDriver): SuiteCase => ({
  name: "one copy: a database that holds a log in the earlier layout is refused in a sentence",
  run: async () => {
    const first = await openDriver("one-copy-old");
    const old = (await openStores(first)).unwrap();
    (await old.events.append(entry(A, 1, 10, { partition: ACME }))).unwrap();
    await old.close();
    const opened = await openStores(await openDriver("one-copy-old"), { oneCopy: true });
    check(opened.isErr(), "the earlier layout is not opened");
    check(
      opened.isErr() && opened.error.message.includes("before the server kept one copy"),
      "and the refusal says why",
    );
  },
});

const roomCase = (openDriver: OpenDriver): SuiteCase => ({
  name: "one copy: a room's six store calls are answered from the server's log, and an event is stored once",
  run: async () => {
    const { stores, engine, rooms } = await openServer(await openDriver("one-copy-room"));
    const acme = rooms.open(String(ACME));
    const globex = rooms.open(String(GLOBEX));
    const first = entry(A, 1, 10, { partition: ACME });
    const elsewhere = entry(A, 2, 20, { partition: GLOBEX });
    const third = entry(A, 3, 30, { partition: ACME });
    const heard: string[] = [];
    globex.shared?.onStored((stored) => void heard.push(stored.event.id));
    equal((await acme.append(first)).unwrap() ?? "", "stored", "the engine took it");
    equal((await acme.append(first)).unwrap() ?? "", "held", "a second copy is not stored");
    equal(acme.shared?.count?.([ACME]), 1, "a duplicate does not move the reader");
    // an event of another room, pushed through this one, is filed under its own
    equal((await acme.append(elsewhere)).unwrap() ?? "", "stored", "another room's event");
    equal((await acme.append(third)).unwrap() ?? "", "stored", "the third");
    const count = await stores.driver.all(`SELECT COUNT(*) FROM ${events(stores.driver)}`);
    equal(Number(count[0]?.[0]), 3, "one row per event");
    equal((await acme.has(first.event.id)).unwrap(), true, "has");
    equal(ids2((await acme.all()).unwrap()), ids2([first, third]), "all is the room's own");
    equal(ids2((await acme.allSince(new Map())).unwrap()), ids2([first, third]), "allSince");
    equal(ids2((await globex.all()).unwrap()), ids2([elsewhere]), "the other room's own");
    equal((await acme.compactedBelow()).unwrap().synced.size, 0, "nothing trimmed");
    // the author's run is whole across both rooms, and each room says so
    equal(acme.shared?.runs().get(A), 3, "acme states the whole run");
    equal(globex.shared?.runs().get(A), 3, "globex states the whole run");
    equal(
      heard,
      [first.event.id, elsewhere.event.id, third.event.id],
      "the other room hears what was stored",
    );
    equal(engine["~rows"]?.held(), 0, "no row is left in memory");
    equal(String(engine.rowPartition === undefined), "false", "the engine answers by key");
    const kept = await engine.read(() => engine.row(NOTES, N1)?.size ?? 0);
    equal(kept, 1, "a row is read on demand");
    equal(
      (await acme.compactBelow(new Map([[A, seq(3)]]), "synced", at(25))).unwrap(),
      1,
      "one trimmed",
    );
    equal((await acme.compactedBelow()).unwrap().synced.get(A), 1, "the room's floor");
    equal(ids2((await globex.all()).unwrap()), ids2([elsewhere]), "the other room is not trimmed");
    acme.release();
    globex.release();
    rooms.close();
    await stores.close();
  },
});

const restartCase = (openDriver: OpenDriver): SuiteCase => ({
  name: "one copy: a server opens with no row in memory, and folds the next batch against the rows it reads",
  run: async () => {
    const before = await openServer(await openDriver("one-copy-restart"));
    const room = before.rooms.open(String(ACME));
    (await room.append(entry(A, 1, 10, { partition: ACME }))).unwrap();
    before.rooms.close();
    await before.stores.close();
    const after = await openServer(await openDriver("one-copy-restart"));
    equal(after.engine["~rows"]?.held(), 0, "nothing is loaded at open");
    equal(after.engine.coverage().synced.get(A), 1, "the cursors are");
    const again = after.rooms.open(String(ACME));
    equal(
      (await again.append(entry(A, 1, 10, { partition: ACME }))).unwrap() ?? "",
      "held",
      "held",
    );
    equal(
      (await again.append(entry(A, 2, 20, { partition: ACME }))).unwrap() ?? "",
      "stored",
      "next",
    );
    const body = await after.engine.read(() => after.engine.row(NOTES, N1)?.get(BODY));
    equal(body === "2", true, "the later write won on the row the first made");
    after.rooms.close();
    await after.stores.close();
  },
});

const atomicCase = (openDriver: OpenDriver): SuiteCase => ({
  name: "one copy: an event and its row commit together, so a failure between the two leaves neither",
  run: async () => {
    const driver = await openDriver("one-copy-atomic");
    // a connection with no transaction commits a statement at a time: it cannot keep this promise,
    // and a server is not opened over one
    if (driver.transaction === undefined) return;
    const stores = await openOneCopy(driver);
    let failing = true;
    const engine = (
      await openEngine({
        peerId: B,
        clock: createHlcClock({ now: () => at(1_000) }),
        store: stores.events,
        stateStore: stores.state,
        // the transaction's own state store, failing after the event has been appended
        atomic: (fn) =>
          stores.atomic((scoped) =>
            fn({
              ...scoped,
              state: {
                ...scoped.state,
                commit: (rows, coverage) =>
                  failing
                    ? Promise.reject(new Error("the process stopped before the fold"))
                    : scoped.state.commit(rows, coverage),
              },
            }),
          ),
        rows: "on-demand",
        parks: "caller",
        keyHolder: HOLDER.peerId,
      })
    ).unwrap();
    const rooms = (
      await openServerRooms({ driver: stores.driver, events: stores.events, engine, ...signing })
    ).unwrap();
    const acme = rooms.open(String(ACME));
    const first = entry(A, 1, 10, { partition: ACME });
    const answered = await acme.append(first);
    check(answered.isErr(), "the append is not answered as stored");
    const count = async (table: string) =>
      Number((await stores.driver.all(`SELECT COUNT(*) FROM ${table}`))[0]?.[0]);
    equal(await count(events(stores.driver)), 0, "no event row");
    equal(engine.coverage().synced.has(A), false, "no cursor stands on it");
    equal(acme.shared?.runs().has(A), false, "and no room says it holds it");
    failing = false;
    equal((await acme.append(first)).unwrap() ?? "", "stored", "sent again, it is taken");
    equal(await count(events(stores.driver)), 1, "one event row");
    equal(acme.shared?.runs().get(A), 1, "the run");
    acme.release();
    rooms.close();
    await stores.close();
  },
});

/** The one-copy layout (plan/api-redesign.md, 15.1): the log by room, rows by key, rooms over one engine. */
export const oneCopyCases = (openDriver: OpenDriver): readonly SuiteCase[] => [
  layoutCase(openDriver),
  oldLayoutCase(openDriver),
  roomCase(openDriver),
  restartCase(openDriver),
  atomicCase(openDriver),
  positionCase(openDriver, openServer),
  ...carrierCases(openDriver, openServer),
];
