import type { StoredEvent } from "@syncmesh/engine";
import type {
  CellValue,
  Change,
  ColumnName,
  Procedure,
  RowKey,
  SyncEvent,
  TableName,
} from "@syncmesh/kernel";

import {
  createEngine,
  createMemoryEventStore,
  createValidator,
  openEngine,
} from "@syncmesh/engine";
import { createHlc, createHlcClock, eventId, parseSeqNum } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { partition, ranked, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { openServerRooms, openStores } from "@syncmesh/storage";
import {
  contentHash,
  createGrantRegistry,
  createIdentity,
  signEvent,
  verifyAnswer,
} from "@syncmesh/wire";
import { expect, test } from "bun:test";

import { ACME, ISSUER, T0, createRelayGrant } from "./fixtures.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- test fixtures */
const org = partition("org", { roles: ranked("admin", "member") });
const schema = syncSchema({
  tables: {
    notes: {
      columns: { id: t.text().primaryKey(), body: t.text(), ownerId: t.text() },
      partition: org,
      // a row is its owner's to change: the rule the chaos schema has
      allow: ({ owner, role, any }) => ({
        $default: any(owner("ownerId"), role("admin")),
        read: role("member"),
      }),
    },
  },
});
const HOLDER = createIdentity(seed(90)).unwrap();
const ADA = createIdentity(seed(61)).unwrap();
const BOB = createIdentity(seed(62)).unwrap();
const NOTES = "notes" as TableName;
const cells = (values: Record<string, string>) =>
  new Map(Object.entries(values).map(([c, v]) => [c as ColumnName, v]));
const write = (
  author: typeof ADA,
  n: number,
  ms: number,
  changes: readonly Change[],
  basis?: SyncEvent["basis"],
): StoredEvent => {
  const seqNum = parseSeqNum(n).unwrap();
  const event: SyncEvent = {
    v: 1,
    id: eventId(author.peerId, seqNum),
    peerId: author.peerId,
    seqNum,
    hlc: createHlc(T0.epochMilliseconds + ms, 0),
    procedure: "notes.write" as Procedure,
    partition: ACME,
    changes,
    ...(basis !== undefined && { basis }),
  };
  const { core, sig } = signEvent(event, author);
  return { event, core, sig };
};
const grants = () => {
  const registry = createGrantRegistry({ issuer: ISSUER.peerId, now: () => T0 });
  registry.register(createRelayGrant(ADA, "acct_ada")).unwrap();
  registry.register(createRelayGrant(BOB, "acct_bob")).unwrap();
  return registry;
};

/**
 * Bob's edit names the transfer his permission came from (event key 13, D53), so the server that
 * has not been sent the transfer waits for it where it used to refuse the edit for good. The
 * arrival orders of longer chains, and references that do not hold, are in the driver suite
 * (`storage/src/driver-tests/hand-over.ts`), which runs on SQLite and Postgres.
 */
test("a write the rules allow is not refused for good when it reaches the server before the write it builds on", async () => {
  // Ada makes the note "k" and hands it over to Bob, who then edits it
  const adaInsert = write(ADA, 1, 10, [
    {
      kind: "insert",
      table: NOTES,
      key: "k" as RowKey,
      row: cells({ id: "k", body: "Ada's", ownerId: "acct_ada" }),
    },
  ]);
  const handOver = write(ADA, 2, 20, [
    { kind: "update", table: NOTES, key: "k" as RowKey, patch: cells({ ownerId: "acct_bob" }) },
  ]);
  const { peerId, seqNum } = handOver.event;
  const bobEdit = write(
    BOB,
    1,
    30,
    [{ kind: "update", table: NOTES, key: "k" as RowKey, patch: cells({ body: "Bob's, edited" }) }],
    [{ peerId, seqNum, hash: contentHash(handOver.core ?? new Uint8Array()) }],
  );
  // Bob reaches the server before Ada's second write does: two authors' writes arrive in no fixed order
  const arrival = [adaInsert, bobEdit, handOver];

  // a device, judging the same arrivals: the edit is set aside and taken once the row is Bob's
  const registry = grants();
  const device = createEngine({
    peerId: createIdentity(seed(63)).unwrap().peerId,
    clock: createHlcClock({ now: () => T0 }),
    store: createMemoryEventStore(),
    validate: createValidator({ schema, getGrant: (p) => registry.get(p) }),
  });
  for (const entry of arrival) (await device.receiveJudged([entry])).unwrap();
  const onDevice = device.row(NOTES, "k" as RowKey)?.get("body" as ColumnName);

  // the server that keeps one copy
  const stores = (await openStores(bunSqliteDriver(":memory:"), { oneCopy: true })).unwrap();
  let ms = 1_000;
  const serverGrants = grants();
  const engine = (
    await openEngine({
      peerId: HOLDER.peerId,
      clock: createHlcClock({ now: () => T0.add({ milliseconds: ms++ }) }),
      store: stores.events,
      stateStore: stores.state,
      atomic: stores.atomic,
      rows: "on-demand",
      parks: "caller",
      keyHolder: HOLDER.peerId,
      validate: createValidator({ schema, getGrant: (p) => serverGrants.get(p) }),
    })
  ).unwrap();
  const rooms = (
    await openServerRooms({
      driver: stores.driver,
      events: stores.events,
      engine,
      holder: HOLDER,
      now: () => T0.add({ milliseconds: ms++ }),
    })
  ).unwrap();
  const log = rooms.open(String(ACME));
  const said: string[] = [];
  log.shared?.onAnswer?.((answer) => {
    const a = verifyAnswer(answer.wire).unwrap();
    said.push(
      `${a.author === ADA.peerId ? "ada" : "bob"}#${a.seq}:${a.verdict}${a.tag === undefined ? "" : `:${a.tag}`}`,
    );
  });
  for (const entry of arrival) await log.append(entry);
  // the edit is judged again on a turn of its own, behind the one that took the transfer
  await log.append(adaInsert);
  const onServer = await engine.read(() =>
    engine.row(NOTES, "k" as RowKey)?.get("body" as ColumnName),
  );
  const held = (await log.all()).unwrap().map(({ event }) => event.blank === undefined);
  expect(said).toEqual([
    "ada#1:accepted",
    "bob#1:waiting:row-not-arrived",
    "ada#2:accepted",
    "bob#1:accepted",
  ]);
  expect(held).toEqual([true, true, true]);
  expect<CellValue | undefined>(onServer).toBe("Bob's, edited");
  expect(onServer).toBe(onDevice);
});
