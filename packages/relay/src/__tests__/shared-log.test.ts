import type { Engine, ValidationError, Validator } from "@syncmesh/engine";
import type { PartitionKey } from "@syncmesh/kernel";
import type { TransportContext } from "@syncmesh/transport";

import { PartitionNotGranted, createValidator, openEngine } from "@syncmesh/engine";
import { createHlcClock } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { Result } from "@syncmesh/result";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { openServerRooms, openStores } from "@syncmesh/storage";
import { eventFrame, grantFrame } from "@syncmesh/transport";
import { createGrantRegistry, createIdentity } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { relayTransport } from "../transport.js";
import {
  ACME,
  GLOBEX,
  ISSUER,
  T0,
  createRelayGrant,
  dialTo,
  gatedRoom,
  peer,
  relayNoteBody,
  schema,
  secureProbe,
  tick,
  until,
  write,
} from "./fixtures.js";

/**
 * A room over a slice of a server's one log (plan/api-redesign.md, 15.1): the room keeps its
 * sockets, seats and fan-out and no log. Everything here is the real room, the real engine and
 * the real event table, on a database in memory.
 */
const HOLDER = createIdentity(seed(90)).unwrap();

/** A server: an engine that judges, over one-copy stores, and the rooms that are slices of its log. */
const openServer = async () => {
  const stores = (await openStores(bunSqliteDriver(":memory:"), { oneCopy: true })).unwrap();
  const grants = createGrantRegistry({ issuer: ISSUER.peerId, now: () => T0 });
  grants.register(createRelayGrant(HOLDER, "server")).unwrap();
  /** The partitions the server turns away for now: a stand-in for any verdict that can change. */
  const refusing = new Set<PartitionKey>();
  const ladder = createValidator({ schema, getGrant: (p) => grants.get(p) });
  const validate: Validator = {
    ...ladder,
    validate: (event, before) =>
      event.partition !== undefined && refusing.has(event.partition)
        ? Result.err<void, ValidationError>(
            new PartitionNotGranted({
              table: "notes",
              partition: event.partition,
              message: "the server is not taking writes here yet",
            }),
          )
        : ladder.validate(event, before),
  };
  let ms = 1_000;
  const engine: Engine = (
    await openEngine({
      peerId: HOLDER.peerId,
      clock: createHlcClock({ now: () => T0.add({ milliseconds: ms++ }) }),
      store: stores.events,
      stateStore: stores.state,
      atomic: stores.atomic,
      rows: "on-demand",
      validate,
    })
  ).unwrap();
  const rooms = (
    await openServerRooms({ driver: stores.driver, events: stores.events, engine })
  ).unwrap();
  const context: TransportContext = { engine, identity: HOLDER, grants, now: () => T0 };
  const stored = async () =>
    Number((await stores.driver.all("SELECT COUNT(*) FROM syncmesh.events"))[0]?.[0]);
  /** One organization's room, with the server's own node seated in it as the log's holder. */
  const room = async (partition: PartitionKey, overrides = {}) => {
    const log = rooms.open(String(partition));
    const opened = await gatedRoom({ name: String(partition), store: log, ...overrides });
    const seat = relayTransport({
      dial: dialTo(opened).dial,
      reconnectMs: 10,
      name: `custody:${String(partition)}`,
      holds: { cursors: () => rooms.runs(String(partition)) },
    });
    await seat.start(context);
    await seat.whenReady();
    return { room: opened, log };
  };
  return { engine, grants, rooms, room, stored, refusing, stores };
};

/** A device on a room, over a real relay transport. */
const join = async (
  room: Awaited<ReturnType<typeof gatedRoom>>,
  n: number,
  account: string,
  partitions: readonly PartitionKey[] = [ACME, GLOBEX],
) => {
  const device = peer(n, account, 100 + n * 1_000, { partitions });
  const transport = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
  await transport.start(device.context);
  await transport.whenReady();
  await tick(20);
  return device;
};

describe("a room over a server's one log (plan/api-redesign.md, 15.1)", () => {
  test("an event is stored once, by the server's engine, and reaches the other devices of the room", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const author = await join(room, 41, "acct_author");
    const reader = await join(room, 42, "acct_reader");
    await write(author, "a1", "acme one");
    expect(await until(() => relayNoteBody(reader, "a1") === "acme one")).toBe(true);
    // one row in the event table, and the row it wrote in the server's own state
    expect(await server.stored()).toBe(1);
    expect(server.engine["~rows"]?.held()).toBe(0);
    // the server's own seat was sent no event and sent none: nothing was offered a second time
    expect(Number(server.engine.coverage().synced.get(author.identity.peerId))).toBe(1);
    room.close();
  });

  test("the acknowledgement is not sent before the server's engine has stored the event", async () => {
    const server = await openServer();
    const log = server.rooms.open(String(ACME));
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    // the room's own log, with its append held back at the door of the server's engine
    const room = await gatedRoom({
      name: String(ACME),
      store: {
        ...log,
        append: async (entry) => {
          await held;
          return log.append(entry);
        },
      },
    });
    const author = peer(43, "acct_author");
    const wire = await write(author, "a1", "acme one");
    const probe = await secureProbe(dialTo(room).dial, author.identity);
    probe.join();
    probe.send(grantFrame(createRelayGrant(author.identity, "acct_author")));
    await tick(30);
    server.grants.register(createRelayGrant(author.identity, "acct_author")).unwrap();
    probe.send(eventFrame(wire));
    await tick(60);
    expect(probe.ofKind("ack")).toHaveLength(0);
    expect(await server.stored()).toBe(0);
    release();
    expect(await until(() => probe.ofKind("ack").length === 1)).toBe(true);
    expect(await server.stored()).toBe(1);
    room.close();
  });

  test("an event the server refuses is not acknowledged, not stored and not sent on; once it is taken it is all three", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const reader = await join(room, 44, "acct_reader");
    const author = peer(45, "acct_author");
    const refused = await write(author, "g1", "globex one", GLOBEX);
    const probe = await secureProbe(dialTo(room).dial, author.identity);
    probe.join();
    probe.send(grantFrame(createRelayGrant(author.identity, "acct_author")));
    await tick(30);
    server.refusing.add(GLOBEX);
    probe.send(eventFrame(refused));
    await tick(80);
    expect(probe.ofKind("ack")).toHaveLength(0);
    expect(await server.stored()).toBe(0);
    expect(relayNoteBody(reader, "g1")).toBeUndefined();
    expect(server.engine.quarantine().map((parked) => parked.verdict._tag)).toEqual([
      "PartitionNotGranted",
    ]);
    // what it waited for arrives: judged again, stored, sent on, and answered
    server.refusing.delete(GLOBEX);
    (await server.engine.retryQuarantined()).unwrap();
    expect(await until(() => relayNoteBody(reader, "g1") === "globex one")).toBe(true);
    expect(await server.stored()).toBe(1);
    expect(await until(() => probe.ofKind("ack").length === 1)).toBe(true);
    room.close();
  });

  test("a write stuck in one organization does not hold the author's run back in another", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const author = await join(room, 46, "acct_author");
    server.refusing.add(GLOBEX);
    await write(author, "a1", "acme one", ACME);
    await write(author, "g1", "globex stuck", GLOBEX);
    await write(author, "a2", "acme two", ACME);
    await tick(60);
    expect(await server.stored()).toBe(2);
    const log = server.rooms.open(String(ACME));
    // for a reader of acme alone the run goes through the stuck write; for one of both it stops below it
    expect(Number(log.shared?.run(author.identity.peerId))).toBe(3);
    expect(Number(log.shared?.run(author.identity.peerId, [GLOBEX]))).toBe(1);
    log.release();

    // a device of acme alone, joining after: it is sent acme's events and told the run, and folds both
    const reader = await join(room, 47, "acct_reader", [ACME]);
    expect(await until(() => relayNoteBody(reader, "a2") === "acme two")).toBe(true);
    expect(relayNoteBody(reader, "a1")).toBe("acme one");
    expect(Number(reader.engine.coverage().synced.get(author.identity.peerId))).toBe(3);
    // and live: the next acme write after another stuck one still folds
    await write(author, "g2", "globex stuck too", GLOBEX);
    await write(author, "a3", "acme three", ACME);
    expect(await until(() => relayNoteBody(reader, "a3") === "acme three")).toBe(true);
    expect(relayNoteBody(reader, "g1")).toBeUndefined();
    room.close();
  });
});
