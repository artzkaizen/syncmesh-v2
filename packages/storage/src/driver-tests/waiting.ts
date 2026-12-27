import type { StoredEvent, SuiteCase } from "@syncmesh/engine";
import type { RowKey } from "@syncmesh/kernel";

import { check, equal } from "@syncmesh/engine";
import { parsePartitionKey } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { createIdentity, encodeEventCore, issueBlank } from "@syncmesh/wire";

import type { SqlDriver } from "../driver.js";
import type { OpenDriver } from "./index.js";

import { createBlankLog } from "../blank-log.js";
import { openStores } from "../open-stores.js";
import { STRAY_KEPT } from "../waiting-pools.js";
import { openWaitingStore } from "../waiting-store.js";
import { A, ACME, B, N1, N2, NOTES, at, entry, ids2, seq } from "./fixtures.js";

const GLOBEX = parsePartitionKey("org:globex").unwrap();
const HOLDER = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => i + 7)).unwrap();

const open = async (driver: SqlDriver) => (await openStores(driver, { oneCopy: true })).unwrap();
/** A write as a socket sent it: the core its signature covers beside it. */
const signed = (...args: Parameters<typeof entry>): StoredEvent => {
  const made = entry(...args);
  return { ...made, core: encodeEventCore(made.event) };
};
const forRow = (key: RowKey) =>
  ({ kind: "waiting", tag: "row-not-arrived", rows: [[NOTES, key]] }) as const;
const access = { kind: "waiting", tag: "access" } as const;
const rows = (...keys: RowKey[]) => new Map([[NOTES, new Set(keys)]]);

const budgetCase = (openDriver: OpenDriver): SuiteCase => ({
  name: "waiting: a write is charged to the seat that brought it, and a stray never displaces an organization's",
  run: async () => {
    const stores = await open(await openDriver("waiting-budget"));
    const waiting = (
      await openWaitingStore(stores.driver, { events: 2, bytes: 1_000_000 })
    ).unwrap();
    const granted = { seat: A, granted: true, now: at(1_000) };
    const stray = { seat: B, granted: false, now: at(1_000) };
    const room = String(ACME);
    const first = (
      await waiting.keep(signed(A, 1, 10, { partition: ACME }), access, room, granted)
    ).unwrap();
    check(first.news && first.dropped.length === 0, "kept, and news");
    equal(
      (await waiting.keep(signed(A, 1, 10, { partition: ACME }), access, room, granted)).unwrap()
        .news,
      false,
      "kept again for the same thing: no news",
    );
    equal(
      (
        await waiting.keep(signed(A, 1, 10, { partition: ACME }), forRow(N1), room, granted)
      ).unwrap().news,
      true,
      "waiting for something else is news",
    );
    (await waiting.keep(signed(A, 2, 20, { partition: ACME }), access, room, granted)).unwrap();
    // strays that name the same organization, brought by another seat: their own small pool
    for (const n of [1, 2, 3]) {
      const kept = (
        await waiting.keep(signed(B, n, 30 + n, { partition: ACME }), access, room, stray)
      ).unwrap();
      check(
        kept.dropped.every((gone) => gone.author === B),
        "a stray pushes out only strays",
      );
    }
    equal(waiting.counts().get(room)?.events, 2, "the organization still has its two");
    check(
      waiting.has(signed(A, 1, 10).event.id) && waiting.has(signed(A, 2, 20).event.id),
      "both granted writes wait",
    );
    // a third granted write is over the budget: the seat with the most gives up its oldest
    const third = (
      await waiting.keep(signed(A, 3, 40, { partition: ACME }), access, room, granted)
    ).unwrap();
    equal(
      third.dropped.map((gone) => Number(gone.seq)),
      [1],
      "the oldest of the seat with the most",
    );
    // strays leave when their time is up, and nothing else does
    const gone = (await waiting.expire(at(1_000).add(STRAY_KEPT).add({ seconds: 1 }))).unwrap();
    check(gone.length > 0 && gone.every((one) => one.author === B), "the strays expired");
    equal(waiting.counts().get(room)?.events, 2, "the organization's writes did not");
    // a stray its author's access now stands behind joins its organization's pool
    (
      await waiting.keep(signed(B, 9, 90, { partition: GLOBEX }), access, String(GLOBEX), stray)
    ).unwrap();
    check(!waiting.counts().has(String(GLOBEX)), "a stray is in no organization's count");
    (
      await waiting.keep(signed(B, 9, 90, { partition: GLOBEX }), access, String(GLOBEX), {
        granted: true,
        now: at(2_000),
      })
    ).unwrap();
    equal(
      waiting.counts().get(String(GLOBEX))?.events,
      1,
      "granted since, it is the organization's",
    );
    await stores.close();
  },
});

const rowsCase = (openDriver: OpenDriver): SuiteCase => ({
  name: "waiting: a row that lands is taken off what a write waits for, and the write is due when none is left",
  run: async () => {
    const stores = await open(await openDriver("waiting-rows"));
    const waiting = (await openWaitingStore(stores.driver)).unwrap();
    const charged = { seat: A, granted: true, now: at(1_000) };
    const both = {
      kind: "waiting",
      tag: "row-not-arrived",
      rows: [
        [NOTES, N1],
        [NOTES, N2],
      ],
    } as const;
    const first = signed(A, 1, 10, { partition: ACME });
    const second = signed(B, 1, 20, { partition: ACME });
    (await waiting.keep(first, both, String(ACME), charged)).unwrap();
    (await waiting.keep(second, forRow(N1), String(ACME), charged)).unwrap();
    equal(
      ids2((await waiting.landed(rows(N1))).unwrap()),
      ids2([second]),
      "only the write that waits for nothing else",
    );
    equal(
      ids2((await waiting.landed(rows(N2))).unwrap()),
      ids2([first, second]),
      "then the other, while the first is not settled",
    );
    (await waiting.settle([second.event.id])).unwrap();
    // an author's own writes that wait for a row: what its refused insert rules out
    (await waiting.keep(second, forRow(N2), String(ACME), charged)).unwrap();
    equal(ids2((await waiting.ruledOut(rows(N2), B)).unwrap()), ids2([second]), "its author's");
    equal(ids2((await waiting.ruledOut(rows(N2), A)).unwrap()), [], "and nobody else's");
    // what a stop left listed though the log took it is forgotten at the next open
    (await waiting.reconcile((id) => Promise.resolve(Result.ok(id === first.event.id)))).unwrap();
    check(!waiting.has(first.event.id) && waiting.has(second.event.id), "reconciled");
    await stores.close();
    const again = await open(await openDriver("waiting-rows"));
    const reopened = (await openWaitingStore(again.driver)).unwrap();
    check(reopened.has(second.event.id) && !reopened.has(first.event.id), "read back at open");
    equal(reopened.rooms().get(B)?.get(seq(1)), String(ACME), "with the room it waits in");
    await again.close();
  },
});

const blankCase = (openDriver: OpenDriver): SuiteCase => ({
  name: "blanks: a record goes with its blank and never before it, and names the rows its write would have made",
  run: async () => {
    const stores = await open(await openDriver("blank-log"));
    // the blank records live in the tables the waiting store lays out
    (await openWaitingStore(stores.driver)).unwrap();
    const blanks = createBlankLog(stores.driver);
    const refused = signed(A, 2, 20, { partition: ACME });
    const made = issueBlank(HOLDER, refused.event, { reason: "refused", tag: "NotAllowed" });
    const blank = { event: made.event, core: made.core, sig: made.sig };
    (await stores.events.appendBatch([signed(A, 1, 10, { partition: ACME }), blank])).unwrap();
    (await blanks.record([{ blank, inserted: [[NOTES, N1]] }], 7)).unwrap();
    equal(
      (await blanks.stored(A, seq(2)))?.event.blank?.tag,
      "NotAllowed",
      "the blank is what the log holds there",
    );
    const first = await blanks.stored(A, seq(1));
    check(
      first !== undefined && first.event.blank === undefined,
      "an event is what it holds at an event's id",
    );
    check((await blanks.stored(A, seq(3))) === undefined, "and nothing where it holds nothing");
    equal(
      [
        ...(await blanks.named(
          [
            [NOTES, N1],
            [NOTES, N2],
          ],
          A,
        )),
      ],
      [`${NOTES}\u0000${N1}`],
      "the row its author's refused write would have made",
    );
    equal([...(await blanks.named([[NOTES, N1]], B))], [], "is still on its way from anybody else");
    equal(
      ids2((await blanks.since(6, [String(ACME)])).unwrap()),
      ids2([blank]),
      "stored after position 6",
    );
    equal(ids2((await blanks.since(7, [String(ACME)])).unwrap()), [], "and not after 7");
    equal(ids2((await blanks.since(0, [String(GLOBEX), ""])).unwrap()), [], "nor in another room");
    // a trim that leaves the blank in the log leaves its record
    (await blanks.trim(String(ACME))).unwrap();
    equal(
      (await blanks.counts()).unwrap().get(String(ACME)),
      1,
      "kept while the log holds the blank",
    );
    (await stores.events.evict([blank.event.id])).unwrap();
    (await blanks.trim(String(ACME))).unwrap();
    equal((await blanks.counts()).unwrap().get(String(ACME)), undefined, "gone with it");
    equal([...(await blanks.named([[NOTES, N1]], A))], [], "and the rows it named with it");
    await stores.close();
  },
});

/** What a one-copy server keeps of writes it did not take (plan/api-redesign.md, 15.1 part 5). */
export const waitingCases = (openDriver: OpenDriver): readonly SuiteCase[] => [
  budgetCase(openDriver),
  rowsCase(openDriver),
  blankCase(openDriver),
];
