import type { Mesh } from "@syncmesh/client";
import type { Logger } from "@syncmesh/engine";
import type { PartitionKey, PeerId, Row, SyncEvent } from "@syncmesh/kernel";
import type { RelayAdmission } from "@syncmesh/relay";
import type { SqlDriver, WatchLog } from "@syncmesh/storage";

import { recordRow } from "@syncmesh/kernel";
import { openShownRows, openWatchLog } from "@syncmesh/storage";

import type { GatedSchema, GatedTable } from "./rule.js";

import { openMemory } from "../install-memory.js";
import { PLACE, createHandOut, createSuperseded } from "./hand-out.js";
import { gatedTables, mayHave, standingName } from "./rule.js";
import { SHOW } from "./said-again.js";

/** How many events are read at a time. */
const PAGE = 200;
const TURNS = "server.shown";

export interface RowGateDeps {
  readonly mesh: Pick<Mesh, "engine" | "grants">;
  readonly schema: GatedSchema;
  readonly driver: SqlDriver;
  readonly log: Logger;
  /** Has the server's own node write in a partition it has not worked in yet. */
  readonly serve: (partition: PartitionKey) => Promise<void>;
  /** Hangs up on a device in some rooms, so what it may have is asked again. */
  readonly hangUp: (device: PeerId, rooms: readonly string[]) => Promise<void>;
}

/**
 * Decides which device is sent which row of the tables with `visibility: "server"`
 * (plan/api-redesign.md, H7). No write the app makes to one goes out as it was made: once it is
 * stored, each row it touched is said again whole, in an event of its own, and that event is what
 * a device gets, or never hears of. Whoever may no longer have a row is hung up on and sent its
 * rows anew, which takes that one away.
 */
export async function openRowGate(deps: RowGateDeps) {
  const { mesh, schema, driver, log } = deps;
  const { engine, grants } = mesh;
  const self = engine.peerId;
  const tables = gatedTables(schema);
  const shown = await openShownRows(driver);
  const superseded = createSuperseded();
  for (const { table, key, row } of await shown.moved()) superseded.set(table, key, recordRow(row));
  const memory = openMemory(driver);
  const places: WatchLog = (await openWatchLog(driver)).unwrap();
  // SAFETY: only `turn` below writes this value, in this form
  const turns = new Map(
    Object.entries(
      JSON.parse((await memory.read(TURNS)).unwrap() ?? "{}") as Readonly<Record<string, number>>,
    ),
  );

  const admits =
    (peer: PeerId) =>
    (event: SyncEvent): boolean => {
      const { partition } = event;
      const held = grants.latest(peer);
      return event.changes.every((change) => {
        const gated = tables.get(change.table);
        // a row of `everyone` names nobody it is for, and a delete says a key and nothing else
        if (gated === undefined || change.kind === "delete") return true;
        if (held === undefined || partition === undefined || change.kind !== "insert") return false;
        // a row handed over as it stands comes here as an event nobody wrote
        const handed = event.procedure === SHOW || String(event.procedure) === "";
        const now = superseded.get(change.table, change.key);
        const may = (row: Row): boolean => mayHave(gated, held, schema, partition, row);
        return handed && may(change.row) && (now === undefined || may(now));
      });
    };
  const entitle: RelayAdmission["entitle"] = ({ peer, room }) => {
    const held = grants.latest(peer);
    // SAFETY: a room is a partition's key, which the door has matched against the device's access
    const partition = room as PartitionKey;
    const scope =
      held === undefined
        ? "nobody"
        : standingName(tables, held, partition, turns.get(`${peer} ${room}`) ?? 0);
    return { scope, admits: admits(peer) };
  };

  /** Takes a row from the devices that may no longer have it: each is sent what it may, anew. */
  const takeAway = async (
    gated: GatedTable,
    partition: PartitionKey,
    was: Row,
    now: Row,
  ): Promise<void> => {
    for (const held of grants.all()) {
      if (held.device === self || !held.partitions.includes(partition)) continue;
      const may = (row: Row): boolean => mayHave(gated, held, schema, partition, row);
      if (!may(was) || may(now)) continue;
      const key = `${held.device} ${partition}`;
      turns.set(key, (turns.get(key) ?? 0) + 1);
      (await memory.keep(TURNS, JSON.stringify(Object.fromEntries(turns)))).unwrap();
      await deps.hangUp(held.device, [partition]);
    }
  };

  const { handOut, first } = createHandOut({
    ...deps,
    tables,
    shown,
    superseded,
    memory,
    takeAway,
  });
  let closed = false;
  let order: Promise<void> = Promise.resolve();
  const work = async (): Promise<void> => {
    for (let read = PAGE; read === PAGE && !closed;) {
      const from = (await places.place(PLACE)).unwrap();
      const events = (await places.after(from, PAGE)).unwrap();
      read = events.length;
      for (const { entry, arrival } of events) {
        await handOut(entry.event);
        (await places.keep(PLACE, arrival)).unwrap();
      }
    }
  };
  const look = (): void => {
    order = order.then(work).catch((cause: unknown) => {
      if (!closed)
        log.error("access.failed", "rows could not be handed to the devices that may have them", {
          cause,
        });
    });
  };
  let off = (): void => undefined;
  return {
    /** Hands out what was written while the server was away, and each write from here on. */
    start: async (): Promise<void> => {
      (await places.place(PLACE)).unwrap();
      for (const gated of tables.values()) await first(gated);
      off = engine.onStored(look);
      look();
    },
    admission: { tables: [...tables.values()].map(({ table }) => table.name), entitle },
    close: async (): Promise<void> => {
      closed = true;
      off();
      await order;
    },
  };
}

/** {@link openRowGate} for a server whose schema has such a table; nothing for any other. */
export const startRowGate = async (
  storage: { readonly driver?: SqlDriver; readonly oneCopy?: boolean } | undefined,
  deps: Omit<RowGateDeps, "driver">,
) =>
  storage?.driver === undefined || storage.oneCopy !== true || gatedTables(deps.schema).size === 0
    ? undefined
    : openRowGate({ ...deps, driver: storage.driver });
