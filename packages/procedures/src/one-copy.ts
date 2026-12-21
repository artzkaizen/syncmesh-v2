import type { Storage } from "@syncmesh/client";
import type { Cursors, Engine, Logger } from "@syncmesh/engine";
import type { RelayHostOptions } from "@syncmesh/relay";
import type { SqlDriver } from "@syncmesh/storage";

import { omitUndefined, panic } from "@syncmesh/result";

import type { Custody } from "./custody.js";
import type { IdempotencyStore } from "./idempotency.js";

import { memoryIdempotency, sqlIdempotency } from "./idempotency.js";

/**
 * A server whose database is its only store (plan/api-redesign.md, 15.1): what its rooms are
 * opened over, in place of a log of their own.
 */
export interface OneCopy {
  /**
   * Opens one room's log as a slice of the server's: no file, the six store calls answered from
   * the event table, and `append` handed to the server's engine. Files are kept in the same
   * database, shared by every room.
   */
  readonly openRoomStore: RelayHostOptions["openRoomStore"];
  /** Per author who writes in one room, how far the server holds that author's whole run. */
  readonly runs: (room: string) => Cursors;
  /** How many arriving events are waiting for their organization's turn. */
  readonly waiting: () => number;
  readonly close: () => void;
}

/** What a one-copy server's rooms are opened from. */
export interface OneCopyDeps {
  /** The connection the server's stores are on. */
  readonly driver: SqlDriver;
  readonly engine: Engine;
  /** Keep the bytes of files in the database too. Default true. */
  readonly files?: boolean;
  readonly log: Logger;
}

/**
 * Opens the rooms of a one-copy server over its engine and its one log.
 *
 * @throws {Panic} When the log cannot be read: there is nothing to serve from.
 */
export async function openOneCopy(deps: OneCopyDeps): Promise<OneCopy> {
  const { driver, engine } = deps;
  const storage = await import("@syncmesh/storage");
  const relay = await import("@syncmesh/relay");
  const read = async () => {
    const events = await storage.sqlEventStore(driver, { placed: true });
    if (events.isErr()) return events;
    const rooms = await storage.openServerRooms({ driver, events: events.value, engine });
    if (rooms.isErr()) return rooms;
    const epoch = await storage.readLogEpoch(driver);
    return epoch.map((lineage) => ({ rooms: rooms.value, epoch: lineage }));
  };
  const opened = await read();
  if (opened.isErr())
    return panic(`the server's log could not be opened: ${opened.error.message}`, opened.error);
  const { rooms, epoch } = opened.value;
  // one set of files for the whole server: a room's own slice is cut by the partition each put
  // was billed to, never by which room's table the bytes are in (D44)
  const files = deps.files === false ? {} : await relay.openDurableBlobs(driver);
  deps.log.info("storage.notice", "the server's rooms are served from its database", {
    fields: { epoch },
  });
  return {
    openRoomStore: (name) => {
      const store = rooms.open(name);
      return Promise.resolve({ store, epoch, durable: true, ...files, release: store.release });
    },
    runs: rooms.runs,
    waiting: rooms.waiting,
    close: rooms.close,
  };
}

/** `custody` with the server's own `limits` and `retention` over what it says of them. */
export const withRoomOptions = (
  custody: Custody | undefined,
  rooms: Pick<Custody, "limits" | "retention">,
): Custody | undefined => {
  const given = omitUndefined(rooms);
  return Object.keys(given).length === 0 ? custody : { ...custody, ...given };
};

/** What a server's storage says of keeping one copy: the connection, when its database is its only store. */
const oneCopyDriver = (storage: Storage | undefined): SqlDriver | undefined => {
  if (storage?.oneCopy !== true) return undefined;
  return (
    storage.driver ??
    panic("a server whose database is its only store is given that database: `storage.driver`")
  );
};

/** The rooms of a one-copy server, opened over its engine; nothing for any other server. */
export const oneCopyRooms = async (
  storage: Storage | undefined,
  engine: Engine,
  custody: Custody | undefined,
  log: Logger,
): Promise<OneCopy | undefined> => {
  const driver = oneCopyDriver(storage);
  if (driver === undefined || custody === undefined) return undefined;
  // a room signs its own custody only over a log of its own: here the server's device signs
  if (custody.custody !== undefined)
    panic(
      "custody.custody has a room sign for what it holds; a server whose database is its only store has no room log, and its own device signs for every write it accepts",
    );
  return openOneCopy({ driver, engine, files: custody.blobs !== false, log });
};

/** Where answers to retried calls are kept when the server was told nothing. */
export const keptAnswers = (storage: Storage | undefined): IdempotencyStore => {
  const driver = oneCopyDriver(storage);
  return driver === undefined ? memoryIdempotency() : sqlIdempotency(driver);
};
