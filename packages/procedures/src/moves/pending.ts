import type { MoveRequest } from "@syncmesh/engine";
import type { TableState } from "@syncmesh/kernel";
import type { SchemaEntry } from "@syncmesh/schema";
import type { Table as DrizzleTable } from "drizzle-orm";

import { readMove } from "@syncmesh/engine";
import { recordRow } from "@syncmesh/kernel";
import { RESERVED } from "@syncmesh/schema";
import { getTableUniqueName } from "drizzle-orm";

/** One row on its way to another partition, until it has gone. */
export interface PendingMove {
  readonly id: string;
  /** Where it goes, by the partition's key: `workspace:acme/design`. */
  readonly to: string;
}

/** `client.moves`: rows that were asked to be moved and have not gone yet. */
export interface Moves {
  /**
   * The rows of a table on their way out of the partitions this device holds, live. A row stays
   * in it until it and everything that belongs with it has moved.
   *
   * @example
   * const moving = useSyncExternalStore(pending.subscribe, pending.get);
   */
  readonly pending: (table: DrizzleTable) => {
    readonly get: () => readonly PendingMove[];
    readonly subscribe: (listener: () => void) => () => void;
  };
}

/** Every request to move a row a device knows of, by the id of the write that made it. */
export interface MovesAsked {
  readonly get: (write: string) => MoveRequest | undefined;
  readonly all: () => readonly MoveRequest[];
  readonly subscribe: (listener: () => void) => () => void;
}

const NONE: readonly MoveRequest[] = [];
const read = new WeakMap<TableState, readonly MoveRequest[]>();

/** The requests among one table's records, the same list until one arrives or is answered. */
export const listMoves = (records: TableState | undefined): readonly MoveRequest[] => {
  if (records === undefined) return NONE;
  const held = read.get(records);
  if (held !== undefined) return held;
  const all = [...records.values()].flatMap((record) => readMove(recordRow(record)) ?? []);
  read.set(records, all);
  return all;
};

/** The table requests are kept in. */
export const MOVES = RESERVED.moves;

/** {@link Moves} over the requests a device knows of. */
export function createMoves(asked: MovesAsked, entries: readonly SchemaEntry[]): Moves {
  const tables = new Map<string, ReturnType<Moves["pending"]>>();
  return {
    pending: (table) => {
      const unique = getTableUniqueName(table);
      const known = tables.get(unique);
      if (known !== undefined) return known;
      const name = entries.find(
        (each) => (each.table.relation ?? `public.${each.table.name}`) === unique,
      )?.table.name;
      let from = NONE;
      let rows: readonly PendingMove[] = [];
      const pending = {
        get: () => {
          const all = asked.all();
          if (all === from) return rows;
          from = all;
          rows = all.flatMap((each) =>
            each.table === name && each.ended === undefined ? [{ id: each.key, to: each.to }] : [],
          );
          return rows;
        },
        subscribe: asked.subscribe,
      };
      tables.set(unique, pending);
      return pending;
    },
  };
}
