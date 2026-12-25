import type { ColumnName, PartitionKey, Procedure, RowKey, TableName } from "@syncmesh/kernel";
import type { TransportContext } from "@syncmesh/transport";

import { createEngine, createMemoryEventStore, openEngine } from "@syncmesh/engine";
import { createHlcClock } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { openServerRooms, openStores } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";
import { createAnswerCarrier } from "@syncmesh/transport";
import { createGrantRegistry, createIdentity } from "@syncmesh/wire";
import { expect, test } from "bun:test";

import { relayTransport } from "../transport.js";
import { ACME, ISSUER, T0, createRelayGrant, dialTo, gatedRoom, tick, until } from "./fixtures.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- test fixtures */
const HOLDER = createIdentity(seed(90)).unwrap();
const NOTES = "notes" as TableName;
const SETTINGS = "settings" as TableName;
const BODY = "body" as ColumnName;
const WRITE = "write" as Procedure;

/** A device with no rules of its own: what it holds is exactly what it was sent. */
const plain = (n: number) => {
  const identity = createIdentity(seed(n)).unwrap();
  const grants = createGrantRegistry({ issuer: ISSUER.peerId, now: () => T0 });
  grants.register(createRelayGrant(identity, `acct_${n}`, { partitions: [ACME] })).unwrap();
  let ms = n * 1_000;
  const engine = createEngine({
    peerId: identity.peerId,
    clock: createHlcClock({ now: () => Temporal.Instant.fromEpochMilliseconds(ms++) }),
    store: createMemoryEventStore(),
    keyHolder: HOLDER.peerId,
  });
  const answers = createAnswerCarrier({
    self: identity.peerId,
    keyHolder: HOLDER.peerId,
    onAnswer: () => undefined,
  });
  const context: TransportContext = { engine, identity, grants, now: () => T0, answers };
  return { identity, engine, context };
};
const put = (
  who: ReturnType<typeof plain>,
  table: TableName,
  id: string,
  body: string,
  partition?: PartitionKey,
) =>
  who.engine.mutate(
    WRITE,
    (tx) => tx.insert(table, id as RowKey, new Map([[BODY, body]])),
    partition === undefined ? {} : { partition },
  );
const body = (who: ReturnType<typeof plain>, table: TableName, id: string) =>
  who.engine.row(table, id as RowKey)?.get(BODY);

test("a new device is sent the rows of its organization as they stand, and the rows of a table everyone holds", async () => {
  const stores = (await openStores(bunSqliteDriver(":memory:"), { oneCopy: true })).unwrap();
  let ms = 1_000;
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
  const grants = createGrantRegistry({ issuer: ISSUER.peerId, now: () => T0 });
  const room = await gatedRoom({
    name: String(ACME),
    store: rooms.open(String(ACME)),
    trust: { issuers: [ISSUER.peerId, HOLDER.peerId] },
  });
  const seat = relayTransport({
    dial: dialTo(room).dial,
    reconnectMs: 10,
    name: "custody",
    holds: { cursors: () => rooms.runs(String(ACME)) },
  });
  await seat.start({ engine, identity: HOLDER, grants, now: () => T0 });
  await seat.whenReady();

  const join = async (who: ReturnType<typeof plain>) => {
    const transport = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
    await transport.start(who.context);
    await transport.whenReady();
    await tick(30);
  };
  const author = plain(31);
  const early = plain(32);
  await join(author);
  await join(early);
  (await put(author, SETTINGS, "motd", "a row in no partition: everyone holds it")).unwrap();
  (await put(author, NOTES, "a1", "an acme row", ACME)).unwrap();
  expect(await until(() => body(early, NOTES, "a1") === "an acme row")).toBe(true);
  expect(body(early, SETTINGS, "motd")).toBe("a row in no partition: everyone holds it");
  await tick(80);

  const late = plain(33);
  await join(late);
  expect(await until(() => body(late, NOTES, "a1") === "an acme row", 1_500)).toBe(true);
  await tick(300);
  console.log(
    "late: motd =",
    body(late, SETTINGS, "motd"),
    "position:",
    Number(late.engine.coverage().synced.get(author.identity.peerId)),
    "events held:",
    (await late.engine.eventsSince(new Map())).unwrap().length,
  );
  // the device that was there holds it; the one that took rows as they stand must too
  expect(body(late, SETTINGS, "motd")).toBe("a row in no partition: everyone holds it");
  room.close();
});
