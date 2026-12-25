import type { Engine, ValidationError, Validator } from "@syncmesh/engine";
import type { PartitionKey } from "@syncmesh/kernel";
import type { TransportContext } from "@syncmesh/transport";

import {
  PartitionNotGranted,
  PolicyDenied,
  TableNotHeld,
  createValidator,
  openEngine,
} from "@syncmesh/engine";
import { createHlcClock } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { Result } from "@syncmesh/result";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { openServerRooms, openStores, type WaitingBudget } from "@syncmesh/storage";
import { createGrantRegistry, createIdentity } from "@syncmesh/wire";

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
  schema,
  tick,
} from "./fixtures.js";

/**
 * A server that keeps one copy, for the relay's tests (plan/api-redesign.md, 15.1): the real
 * engine over one-copy stores in memory, the rooms that are slices of its log, and switches that
 * stand in for the verdicts a schema's rules reach.
 */
export const HOLDER = createIdentity(seed(90)).unwrap();

/** A server: an engine that judges, over one-copy stores, and the rooms that are slices of its log. */
export const openServer = async (
  budget?: WaitingBudget,
  /** Runs after each batch the engine judged, before the rooms settle it: a write of the server's own. */
  afterJudged?: (engine: Engine) => Promise<void>,
) => {
  const stores = (await openStores(bunSqliteDriver(":memory:"), { oneCopy: true })).unwrap();
  const grants = createGrantRegistry({ issuer: ISSUER.peerId, now: () => T0 });
  grants.register(createRelayGrant(HOLDER, "server")).unwrap();
  /** The partitions the server turns away for now: a stand-in for any verdict that can change. */
  const refusing = new Set<PartitionKey>();
  /** The note bodies a rule of the schema refuses for good: a stand-in for any rule. */
  const forbidden = new Set<string>();
  /**
   * The note bodies a rule fails on for a reason of the server's own: a stand-in for a rule that
   * walks a table a one-copy server does not hold, which throws out of the judging.
   */
  const breaking = new Set<string>();
  const ladder = createValidator({ schema, getGrant: (p) => grants.get(p) });
  const denied = (key: string, op: string, message: string) =>
    Result.err<void, ValidationError>(new PolicyDenied({ table: "notes", key, op, message }));
  /**
   * A rule that reads the row, as `update: eq(row.authorId, user.id)` does: an update or a delete
   * of a row the server does not hold is refused, and so is any change carrying a forbidden body.
   */
  const rules: Validator["validate"] = (event, before) => {
    for (const change of event.changes) {
      if (change.kind === "unknown" || change.kind === "doc") continue;
      if (change.kind !== "insert" && before.row(change.table, change.key) === undefined)
        return denied(change.key, change.kind, "the rule reads a row this server does not hold");
      const cells =
        change.kind === "insert" ? change.row : change.kind === "update" ? change.patch : undefined;
      for (const value of cells?.values() ?? []) {
        if ([...breaking].some((body) => value === body)) throw new TableNotHeld(change.table);
        if ([...forbidden].some((body) => value === body))
          return denied(change.key, change.kind, "a rule of the schema refuses this body");
      }
    }
    return ladder.validate(event, before);
  };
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
        : rules(event, before),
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
      parks: "caller",
      keyHolder: HOLDER.peerId,
      validate,
    })
  ).unwrap();
  let judging = false;
  const judged: Engine["receiveJudged"] = async (entries) => {
    const taken = await engine.receiveJudged(entries);
    // once per batch, and not for what the hook itself has judged
    if (afterJudged !== undefined && !judging) {
      judging = true;
      await afterJudged(engine);
      judging = false;
    }
    return taken;
  };
  const rooms = (
    await openServerRooms({
      driver: stores.driver,
      events: stores.events,
      engine: afterJudged === undefined ? engine : { ...engine, receiveJudged: judged },
      holder: HOLDER,
      now: () => T0.add({ milliseconds: ms++ }),
      access: (device) => grants.get(device)?.partitions,
      ...(budget !== undefined && { budget }),
    })
  ).unwrap();
  const context: TransportContext = { engine, identity: HOLDER, grants, now: () => T0 };
  const stored = async () =>
    Number((await stores.driver.all("SELECT COUNT(*) FROM syncmesh.events"))[0]?.[0]);
  /**
   * One organization's room, or with no partition named a room over the whole log, with the
   * server's own node seated in it as the log's holder.
   */
  const room = async (partition?: PartitionKey, overrides = {}) => {
    const name = partition === undefined ? undefined : String(partition);
    const log = rooms.open(name);
    const opened = await gatedRoom({ name: name ?? "all", store: log, ...overrides });
    const seat = relayTransport({
      dial: dialTo(opened).dial,
      reconnectMs: 10,
      name: `custody:${name ?? "all"}`,
      holds: { cursors: () => rooms.runs(name) },
    });
    await seat.start(context);
    await seat.whenReady();
    return { room: opened, log };
  };
  return { engine, grants, rooms, room, stored, refusing, forbidden, breaking, stores };
};

/** A device on a room, over a real relay transport. */
export const join = async (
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
