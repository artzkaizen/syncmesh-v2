import type { Mesh, Storage, Trust } from "@syncmesh/client";
import type { Cursors, Engine, Logger } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { RelayHostOptions } from "@syncmesh/relay";
import type { ServerRooms, SqlDriver, StandingDocs } from "@syncmesh/storage";
import type { GrantRegistry, Identity } from "@syncmesh/wire";

import { isWithdrawn } from "@syncmesh/engine";
import { parsePartitionKey, partitionKind } from "@syncmesh/kernel";
import { Result, omitUndefined, panic } from "@syncmesh/result";
import { authorityTables } from "@syncmesh/schema";
import { Temporal, durationMs } from "@syncmesh/temporal";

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
  /** Calls `listener` with each write the server refused for good. Returns the way to stop. */
  readonly onRefused: ServerRooms["onRefused"];
  /** How many arriving events are waiting for their organization's turn. */
  readonly waiting: () => number;
  /** The writes kept unjudged in the database: what each organization has against its budget. */
  readonly kept: ServerRooms["kept"];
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
  /** The server's own key: what it signs its answers and its blanks with. */
  readonly identity: Identity;
  /** The access records the server holds: one arriving has its author's waiting writes judged again. */
  readonly grants: Pick<GrantRegistry, "onRegistered" | "latest">;
  /** The server signs every access record there is: nobody writes where it signed them none. */
  readonly issues?: boolean;
  readonly now: () => Temporal.Instant;
  /**
   * The tables whose visibility the server decides row by row (`authorityTables`): left out of
   * the rows a room signs for and of the rows sent with a blank. They reach a device only
   * through the server's gate.
   */
  readonly withheld?: ReadonlySet<string> | undefined;
  /**
   * The server's documents: a row with a document column is sent as it stands with each
   * document's checkpoint, and a room is trimmed only past the updates a snapshot holds.
   */
  readonly docs?: StandingDocs | undefined;
  /**
   * The partition kinds whose events are sealed: a room of one serves no rows as they stand and
   * keeps its whole history, since the server folds nothing of a write it cannot read.
   */
  readonly sealedKinds?: ReadonlySet<string> | undefined;
}

/** Whether a room's name is a partition of a kind declared `sealed`. */
const roomSealed = (room: string, kinds: ReadonlySet<string> | undefined): boolean =>
  kinds !== undefined &&
  kinds.size > 0 &&
  parsePartitionKey(room)
    .map((partition) => kinds.has(partitionKind(partition)))
    .unwrapOr(false);

/** How often a server looks for waiting writes whose time has come. */
const DUE_EVERY = Temporal.Duration.from({ seconds: 5 });

/**
 * Has a server's waiting writes judged again when what they wait for may have arrived: an access
 * record for their author, the clock reaching their stamp, and once at start a build that may
 * know more. Returns the way to stop.
 */
function retrying(rooms: ServerRooms, deps: Pick<OneCopyDeps, "grants" | "now" | "log">) {
  const said = (which: Parameters<ServerRooms["retry"]>[0]): void =>
    void Result.tryPromise(() => rooms.retry(which)).then((tried) => {
      if (tried.isErr())
        deps.log.warn("storage.notice", "waiting writes could not be judged again", {
          cause: tried.error,
        });
    });
  const offGrants = deps.grants.onRegistered((grant) => said({ author: grant.device }));
  const timer = setInterval(() => said({ due: deps.now() }), durationMs(DUE_EVERY));
  said({});
  return (): void => {
    offGrants();
    clearInterval(timer);
  };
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
    const rooms = await storage.openServerRooms({
      driver,
      events: events.value,
      engine,
      holder: deps.identity,
      now: deps.now,
      withheld: deps.withheld,
      docs: deps.docs,
      sealed: (room) => roomSealed(room, deps.sealedKinds),
      access: (device) => {
        const held = deps.grants.latest(device);
        return held?.partitions.filter((each) => !isWithdrawn(engine, held, each, device));
      },
      // the ones its access ended in too, and one that lapsed: what it wrote before may still come
      ...(deps.issues === true && {
        stood: (device: PeerId) => [...(deps.grants.latest(device)?.entries.keys() ?? [])],
      }),
    });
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
  const stopRetrying = retrying(rooms, deps);
  return {
    openRoomStore: (name) => {
      const store = rooms.open(name);
      return Promise.resolve({ store, epoch, durable: true, ...files, release: store.release });
    },
    runs: rooms.runs,
    onRefused: rooms.onRefused,
    waiting: rooms.waiting,
    kept: rooms.kept,
    close: () => {
      stopRetrying();
      rooms.close();
    },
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

/**
 * The rooms of a one-copy server, opened over its engine; nothing for any other server.
 *
 * @throws {Panic} When the server has no key of its own: its answers would be signed by nobody.
 */
export const oneCopyRooms = async (
  options: {
    readonly storage?: Storage | undefined;
    readonly identity?: Identity | undefined;
    readonly trust?: Trust | undefined;
    /** What says which tables the server decides the visibility of, and which hold a document. */
    readonly schema: Parameters<typeof authorityTables>[0] & {
      readonly docs?: ReadonlyMap<string, unknown> | undefined;
      readonly sealedKinds?: ReadonlySet<string> | undefined;
    };
  },
  custody: Custody | undefined,
  mesh: Pick<OneCopyDeps, "engine" | "grants"> & Pick<Mesh, "docs">,
  now: () => Temporal.Instant,
  log: Logger,
): Promise<OneCopy | undefined> => {
  const driver = oneCopyDriver(options.storage);
  if (driver === undefined || custody === undefined) return undefined;
  // a room signs its own custody only over a log of its own: here the server's device signs
  if (custody.custody !== undefined)
    panic(
      "custody.custody has a room sign for what it holds; a server whose database is its only store has no room log, and its own device signs for every write it accepts",
    );
  const identity =
    options.identity ??
    panic("a server whose database is its only store signs its answers: it needs `identity`");
  const files = custody.blobs !== false;
  const withheld = new Set<string>(authorityTables(options.schema));
  const docs = standingDocs(new Set(options.schema.docs?.keys()), mesh.docs, identity, log);
  const read = { withheld, docs, sealedKinds: options.schema.sealedKinds };
  const { engine, grants } = mesh;
  const issues = options.trust?.issuer === identity.peerId;
  return openOneCopy({ engine, grants, issues, ...read, identity, now, log, driver, files });
};

/**
 * A server's documents as its rooms reach them: each document of a row signed by the server's
 * own key as it stands, and a document given its snapshot before a trim takes its updates. A
 * server that runs no document runtime carries none and covers none: every document update
 * stays an event, and its rooms' positions and trims stop below the first of each author.
 */
export const standingDocs = (
  tables: ReadonlySet<string>,
  runtime: Mesh["docs"],
  identity: Identity,
  log: Logger,
): StandingDocs => {
  if (runtime === undefined) return { tables };
  const pages = runtime.pages(identity);
  return {
    tables,
    stand: pages.stand,
    cover: async (documents) => {
      for (const address of documents) {
        const covered = await runtime.materialise(address);
        if (covered.isErr())
          log.warn("storage.notice", "a document could not be given its snapshot before a trim", {
            cause: covered.error,
          });
      }
    },
  };
};

/**
 * A one-copy server's options as given, once it is known they ask for no link of its own.
 *
 * Its devices reach it through its own rooms, whose seats carry events, access and answers and
 * no snapshot or digest. A transport of its own (a LAN, a radio, another relay) is a bridge to a
 * device: it would be asked for a snapshot and a digest of the whole state, which this server
 * does not hold in memory, and it would serve its one log across every organization.
 *
 * @throws {Panic} When `transports` names any: the configuration is refused before anything opens.
 */
export const withoutOwnLinks = <
  O extends { readonly storage?: Storage | undefined; readonly transports?: readonly unknown[] },
>(
  options: O,
): O =>
  options.storage?.oneCopy === true && (options.transports?.length ?? 0) > 0
    ? panic(
        "a server whose database is its only store takes no `transports`: its devices reach it through its own rooms. A link of its own to a device would be asked for a snapshot and a digest of its whole state, which it does not hold in memory, and would serve its one log across every organization",
      )
    : options;

/** Where answers to retried calls are kept when the server was told nothing. */
export const keptAnswers = (storage: Storage | undefined): IdempotencyStore => {
  const driver = oneCopyDriver(storage);
  return driver === undefined ? memoryIdempotency() : sqlIdempotency(driver);
};
