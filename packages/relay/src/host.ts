import type { EventStore, Log, RoomEventLog } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { BlobHomes, BlobLedger, BlobStore, Stores } from "@syncmesh/storage";
import type { Identity } from "@syncmesh/wire";

import { createLogger } from "@syncmesh/engine";
import { omitUndefined, panic } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, randomBytes } from "@syncmesh/wire";

import type { GrantCache } from "./grant-cache.js";
import type { RelayPosture } from "./posture.js";
import type { RelayConnection, RelayRoomOptions } from "./room.js";
import type { HeldRoom, OpenedRoom } from "./rooms.js";
import type { RelaySocket } from "./sender.js";

import { openDurableBlobs } from "./durable-blobs.js";
import {
  BROUGHT_TOO_MUCH,
  ROOM_UNAVAILABLE,
  createGate,
  postureGate,
  saidGate,
  saidOpening,
} from "./host-gate.js";
import { createIntakes } from "./intake.js";
import { DEFAULT_LIMITS } from "./limits.js";
import { pace } from "./pace.js";
import { createRoomAccess } from "./posture.js";
import { relayEpoch } from "./relay-meta.js";
import { assertTruthfulCustody, hostedCustody } from "./room-receipts.js";
import { openRelayRoom } from "./room.js";
import { createRoomTable } from "./rooms.js";

/** What a host passes through to each room it opens; the room's own name and store are its business. */
export type RoomTuning = Partial<
  Pick<
    RelayRoomOptions,
    | "keepaliveMs"
    | "pageSize"
    | "maxBacklog"
    | "versions"
    | "identity"
    | "limits"
    | "retention"
    | "fanout"
    | "blobs"
    | "onTelemetry"
    | "authorize"
    | "admission"
    | "custody"
    | "now"
  >
>;

/** One room's durable log, however the host keeps it: a file, a DO's SQLite, memory. */
export interface RoomStore {
  /** An event store of the room's own, or a slice of a log a server's engine keeps. */
  readonly store: RoomEventLog;
  readonly epoch: string;
  /**
   * Whether this log outlives the process (D42): a file or a platform's database does, memory does
   * not. Absent, it does not — only a room that says so has its acks counted by `mesh.synced()`.
   */
  readonly durable?: boolean;
  readonly blobs?: BlobStore;
  /** Where each of those blobs may be read (D44), kept beside them so a reopened room still knows. */
  readonly blobHomes?: BlobHomes;
  /** What the rows of this room referenced (gaps U18), kept beside those blobs so a trim forgets none of it. */
  readonly blobLedger?: BlobLedger;
  /**
   * The key kept beside this log, for a host where the room is its own process — a Durable
   * Object — and the name a client pins is the object's rather than a fleet's. Given, it signs
   * this room's hello in place of the host's key (D36), and the room signs no custody: a key
   * lost with the log names a new holder, and what the old one signed is never withdrawn (U38).
   */
  readonly identity?: Identity;
  /** Gives back whatever opening took: file handles, and nothing for borrowed stores. */
  readonly release: () => Promise<void> | void;
}

export interface RelayHostOptions extends RoomTuning {
  /**
   * Opens one room's log. Called lazily per room, never upfront: a host serves only
   * the rooms somebody dials. A caller-supplied single log bypasses this entirely —
   * see `singleRoom`.
   */
  readonly openRoomStore: (name: string) => Promise<RoomStore>;
  /**
   * Your own log instead of per-room ones; the host then serves a single room
   * whatever the path says. The caller opened that store and the caller closes it.
   */
  readonly singleRoom?: {
    readonly store: EventStore;
    readonly epoch?: string;
    /** Whether that store outlives this process (D42); absent, it is treated as one that does not. */
    readonly durable?: boolean;
  };
  /**
   * The versions one room speaks where they are not the host's: a host whose rooms are partitions
   * serves the sealed ones on the version that carries sealed events, and the others beside them.
   */
  readonly roomVersions?: (room: string) => readonly number[] | undefined;
  /** Who may open a socket, and onto which rooms: announce apart from access. */
  readonly posture?: RelayPosture;
  /**
   * How long a room with no socket on it is kept open before it is closed and its log handle
   * released. Absent, a room opened once is held for the life of the process. Its grant cache
   * outlives the eviction either way — see `createRoomTable` for why that one cannot be rebuilt.
   */
  readonly idleAfter?: Temporal.Duration;
  /**
   * Where everything this host reports goes (D51): a socket accepted, refused, hung up on or
   * closed, a room opened, evicted or failing to open, what it used to print, and every
   * telemetry event at `debug`. Absent, `consoleLog`: warnings and errors on the console.
   */
  readonly log?: Log;
  /**
   * Name the room, the peer and the event in the log (D51). Off by default: a relay sees many
   * people's traffic, and with this on its log is a record of who synced with whom. In an open
   * room (D40) the room name it records is a credential. Telemetry stays anonymous either way.
   */
  readonly identify?: boolean;
}

/** One accepted socket: frames in, backpressure out, exactly one close. */
export interface SocketSession {
  readonly receive: (frame: Uint8Array) => void;
  readonly drain: () => void;
  /** The socket is gone, with its close code where the runtime has one. Called exactly once. */
  readonly closed: (code?: number) => void;
}

export interface RelayHost {
  /** The key every room here signs its link hello with (D36) — what a client pins with `relayKey`. */
  readonly peerId: PeerId;
  /** Everything that turns a request away before a socket exists, in refusal order. */
  readonly gate: (request: Request, room: string) => Promise<Response | undefined>;
  /**
   * The posture alone — origin, announce, `verifyJoin` — without the socket ceiling: what a
   * request that opens no socket, a describe, has to pass. A full house is a fact about sockets.
   */
  readonly admits: (request: Request, room: string) => Promise<Response | undefined>;
  /** A caller-supplied store serves one room whatever the path says; otherwise the path is the room. */
  readonly roomName: (path: string) => string;
  /**
   * Binds an accepted socket to its room. Returns at once; the room opens underneath
   * and frames that race it are flushed in order the moment the connection exists.
   * A socket closed while the room is still opening releases it on arrival instead
   * of holding it open for the life of the process.
   */
  readonly accept: (socket: RelaySocket, path: string) => SocketSession;
  /**
   * The room itself, for a host that binds its own connections — a hibernating one, which opens
   * a connection with the resume script it kept and cannot go through {@link accept}. Counted
   * like a socket: the room stays open until the hold is released.
   */
  readonly acquire: (path: string) => Promise<HeldRoom>;
  /** Live sockets across the whole host; the ceiling is enforced by the fetch layer. */
  readonly live: () => number;
  /**
   * Whether a socket for that room would be turned away for capacity: the host is full, the
   * room is, or the room is not open and the table already holds `maxRooms` rooms that each have
   * a socket on them. Below that, `accept` closes the room longest without a socket to seat it.
   */
  readonly atCapacity: (room: string) => boolean;
  /** Every open room has handed its sockets what it took in before the call. */
  readonly flush: () => Promise<void>;
  readonly close: () => Promise<void>;
}

/**
 * A room's log over stores somebody opened on a SQLite file: the epoch persisted beside it, and
 * the room's own blob store on the same connection — never shared across rooms, because a room
 * that inherited another room's store would serve and keep another room's bytes under D18.
 *
 * What every file-backed mount opens per room; `defaultStore` from the platform's SQLite adapter
 * is what it is handed.
 */
export async function durableRoomStore(
  stores: Stores,
  options: { readonly blobs?: boolean } = {},
): Promise<RoomStore> {
  const { driver } = stores;
  const blobs = options.blobs === false ? {} : await openDurableBlobs(driver);
  return {
    store: stores.events,
    epoch: await relayEpoch(driver),
    // a file the next process opens again: what this room acks survives its restart
    durable: true,
    ...blobs,
    release: stores.close,
  };
}

/**
 * The relay with no runtime in it: room lifecycle, posture gate, socket binding and the
 * process-wide connection ceiling. A host supplies the log opener and the socket accepts —
 * Bun, Node and Durable Objects each mount this same core and differ only in those two.
 */
export function createRelayHost(options: RelayHostOptions): RelayHost {
  // a single log of the caller's says whether it is durable; every room log the host opens does
  const durable = options.singleRoom === undefined || options.singleRoom.durable === true;
  assertTruthfulCustody(options.custody, { ...options, durable }, "a relay host");
  const access = createRoomAccess(options.posture);
  const log = createLogger(options.log);
  /** A room's name as a field, which the log carries only where the host asked for names (D51). */
  const named = (room: string) => (options.identify === true ? { room } : {});
  // one key for every room this process opens, so the relay has one name a client can pin (D36)
  const identity =
    options.identity ??
    createIdentity(randomBytes(32)).match({
      ok: (value) => value,
      err: (failure) => panic(`the relay's identity could not be made: ${failure.message}`),
    });
  const roomOptions = omitUndefined({
    keepaliveMs: options.keepaliveMs,
    pageSize: options.pageSize,
    maxBacklog: options.maxBacklog,
    versions: options.versions,
    limits: options.limits,
    retention: options.retention,
    onTelemetry: options.onTelemetry,
    log: options.log,
    identify: options.identify,
    fanout: options.fanout,
    trust: options.posture?.trust,
    authorize: options.authorize,
    admission: options.admission,
    now: options.now,
    identity,
  });

  /**
   * A caller-supplied store has one lineage for as long as this process holds it. Minting inside
   * `open` gave every idle-room eviction a fresh epoch over an unchanged log, which is the one
   * thing an epoch is supposed to mean it is not.
   */
  const singleEpoch = options.singleRoom?.epoch ?? crypto.randomUUID();
  /** The rooms already said to sign no custody, so an idle eviction does not say it again. */
  const unsigned = new Set<string>();

  const open = async (name: string, grants: GrantCache): Promise<OpenedRoom> => {
    if (options.singleRoom !== undefined) {
      const room = await openRelayRoom({
        ...roomOptions,
        name,
        grants,
        store: options.singleRoom.store,
        epoch: singleEpoch,
        ...omitUndefined({ durable: options.singleRoom.durable, custody: options.custody }),
      });
      // the caller opened that store and the caller closes it; an eviction here borrows nothing
      return room.match({
        ok: (value) => ({ room: value, release: () => undefined }),
        err: (failure) => panic(`the relay's store failed to open: ${failure.message}`),
      });
    }
    const held = await options.openRoomStore(name);
    const room = await openRelayRoom({
      ...roomOptions,
      ...omitUndefined({
        versions: options.roomVersions?.(name) ?? options.versions,
        blobs: held.blobs,
        blobHomes: held.blobHomes,
        blobLedger: held.blobLedger,
        identity: held.identity,
        durable: held.durable,
        custody: hostedCustody(options.custody, held, name, unsigned, log),
      }),
      name,
      grants,
      store: held.store,
      epoch: held.epoch,
    });
    return room.match({
      ok: (value) => ({ room: value, release: held.release }),
      err: (failure) => panic(`the relay's store failed to open: ${failure.message}`),
    });
  };

  const table = createRoomTable({
    open: saidOpening(open, log, named),
    ...omitUndefined({ idleAfter: options.idleAfter }),
    now: () => Temporal.Now.instant(),
    onEvict: (name) =>
      log.info("relay.room.evicted", "a room nobody was on was closed", { fields: named(name) }),
  });
  // a caller-supplied store is one log: it serves one room whatever the path says
  const roomName = (path: string): string => (options.singleRoom === undefined ? path : "main");

  // the host's, one room's, and the table's ceilings (gap audit №5); all three are approximate
  // under races — they count sockets already accepted, not upgrades still in flight — and all
  // three are refused at fetch, before a socket exists
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  let live = 0;
  const atCapacity = (room: string): boolean => {
    if (live >= limits.maxConnections) return true;
    const sockets = table.sockets(roomName(room));
    if (sockets !== undefined) return sockets >= limits.maxRoomConnections;
    // a room nobody is on is not counted: `accept` closes one to seat the new name
    return table.occupied() >= limits.maxRooms;
  };
  const gate = saidGate(createGate(access, atCapacity), log, named);

  const intakes = createIntakes(pace, limits.maxBacklogBytes);
  const accept = (socket: RelaySocket, path: string): SocketSession => {
    live += 1;
    let conn: RelayConnection | undefined;
    let pending: Uint8Array[] | undefined = [];
    let release: (() => void) | undefined;
    let gone = false;
    const name = roomName(path);
    // only an admitted socket closes an idle room, so a dial the posture refuses evicts nothing
    if (table.sockets(name) === undefined && table.count() >= limits.maxRooms) table.evictIdlest();
    void table.acquire(name).then(
      (held) => {
        if (gone) {
          // a socket closed while this was awaiting its room has already had its
          // `closed`, so nothing else will ever hand the room back and it would be
          // held open for the life of the process
          held.release();
          return;
        }
        release = held.release;
        conn = held.room.connect(socket);
        for (const frame of pending ?? []) conn.receive(frame);
        pending = undefined;
      },
      () => {
        // the room did not open, which `opening` has already said: this socket has nothing to
        // talk to, so it is hung up on and the frames it sent meanwhile are dropped
        pending = undefined;
        if (!gone) socket.close(ROOM_UNAVAILABLE);
      },
    );
    const intake = intakes({
      receive: (frame) => {
        if (conn === undefined) pending?.push(frame);
        else conn.receive(frame);
      },
      overflowed: () => {
        if (!gone) socket.close(BROUGHT_TOO_MUCH);
      },
    });
    return {
      receive: intake.receive,
      drain: () => {
        conn?.drain();
      },
      closed: (code) => {
        live -= 1;
        intake.closed(() => {
          gone = true;
          conn?.closed(code);
          release?.();
        });
      },
    };
  };

  return {
    peerId: identity.peerId,
    gate,
    admits: postureGate(access),
    roomName,
    accept,
    acquire: (path) => table.acquire(roomName(path)),
    live: () => live,
    atCapacity,
    flush: table.flush,
    close: () => table.close(),
  };
}
