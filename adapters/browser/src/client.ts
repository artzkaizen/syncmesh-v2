import type { Handle, Mesh, MeshSchema, OnOptions } from "@syncmesh/client";
import type { LiveSource } from "@syncmesh/drizzle";
import type { FoldBatch, Principal, ValidatorSchema } from "@syncmesh/engine";
import type { EventId, InvalidPartitionKey, PeerId } from "@syncmesh/kernel";
import type { AccessDesk, CaughtUp } from "@syncmesh/procedures/device";
import type { Result as ResultType } from "@syncmesh/result";
import type { SqlRow, SqlValue } from "@syncmesh/storage";

import { parsePartitionKey } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import type { RemoteDevice } from "./device.js";
import type { RemoteInspect } from "./inspect.js";
import type { RemoteOperations } from "./ledger.js";
import type { MeshLink } from "./link.js";
import type { MeshWire } from "./wire.js";

import { remoteAccess } from "./access.js";
import { createAsked } from "./asked.js";
import { remoteDevice } from "./device.js";
import { remoteInspect } from "./inspect.js";
import { remoteLedger } from "./ledger.js";
import { remoteHandle } from "./remote-handle.js";
import { openWire } from "./wire.js";

/**
 * The mesh as a tab that does not hold it can honestly answer.
 *
 * Narrower than `Mesh`, and the line it draws is **facts cross, controls do not**. `recovery`,
 * `accounts`, `blobs`, `presence`, and the `add`/`remove`/`force` half of `transports` are
 * controls of **the device**, and a follower tab is not a device — it is one of several windows
 * onto one. A radio toggled in tab three is the origin's radio, and deciding what that means is a
 * product question (`research/browser-durability.md` §4 settles identity, not settings). The
 * *facts* on those same surfaces — {@link FollowerMesh.status}, the media and who they reach,
 * {@link FollowerMesh.peers}, {@link FollowerMesh.routes}, the session — are read in windows and
 * nowhere else, so they cross as one pushed reading (`device.ts`) and answer synchronously from it.
 *
 * Two more cross as what they are. {@link FollowerMesh.operations} is the origin's **one** write
 * ledger, because a write made in any window becomes the same row; and {@link FollowerMesh.inspect}
 * is a door onto the device's own feeds that exists only where the host was handed an inspector.
 * The device's *controls* still reach through that door rather than sitting on this interface,
 * because a radio held from tab three is held for the device — which is a sentence a caller should
 * have to read.
 *
 * It satisfies `@syncmesh/procedures`'s `ApiMesh` structurally, so `meshApi(mesh, router)` builds the
 * same api here that it builds on the leader — one implementation of the app's surface, not two.
 * No scope is bound at construction, here or there: a call carries the replica it is about in its
 * own input (book ch. 3), which is what lets one api answer for every workspace a window opens.
 */
export interface FollowerMesh extends Pick<
  Mesh,
  "can" | "query" | "flush" | "ready" | "settled" | "schema"
> {
  /** Whether this tab's own worker is the host. For the header, the way the storage badge is. */
  readonly role: MeshLink["role"];
  /** The fold feed a live query re-runs on — here, batches that arrived over the port. */
  readonly engine: LiveSource;
  readonly on: (instance?: string, options?: OnOptions) => ResultType<Handle, InvalidPartitionKey>;
  /** Only the subscription; issuing and revoking grants is the device's business, not a window's. */
  readonly grants: { readonly onRegistered: (listener: () => void) => () => void };
  /**
   * The origin's durable write ledger (book ch. 10), read across the port.
   *
   * Always here, because a window cannot ask synchronously whether the leader was built over a
   * store — so the object exists and its reads answer `NoWriteLedger` where there is none, which
   * is a sentence rather than an empty table.
   */
  readonly operations: RemoteOperations;
  /**
   * Who the origin acts as, and until when. A window has no session of its own to differ with
   * (ch. 14): `principal` is pushed for a handler to read mid-render, `status` and `subscribe`
   * are the reading a session screen draws.
   */
  readonly auth: RemoteDevice["session"] & { readonly principal: () => Principal | undefined };
  /** Per-source condition and one overall health, as the device last said (ch. 18). */
  readonly status: RemoteDevice["status"];
  /** The device's media as facts — name, kind, who each reaches — with no control attached. */
  readonly transports: RemoteDevice["transports"];
  /** Who the device can reach, over what (ch. 17). */
  readonly peers: RemoteDevice["peers"];
  /** The requests to move a row the device knows of, live. */
  readonly moves: RemoteDevice["moves"];
  /** Every destination the device knows a way to, and how far (ch. 17). */
  readonly routes: RemoteDevice["routes"];
  /** The device's first reading has landed; what `$ready` waits on beside {@link selfId}. */
  readonly heard: () => Promise<void>;
  /** This origin's peer id; the one fact a window must await before it can build a `rowSyncState`. */
  readonly selfId: () => Promise<PeerId>;
  /**
   * Whether the origin holds a tombstone for that row — what separates *deleted* from *never
   * heard of*, which every query answers identically.
   *
   * The boolean rather than the `Stamp` the origin's `Engine.deletedAt` returns, for the reason
   * the protocol's own `"deleted"` path states: the stamp names the deleting **device** and
   * carries that device's clock, so neither half is something a window may put on screen, and a
   * `Temporal.Instant` does not survive a structured clone as itself in any case.
   */
  readonly deleted: (table: string, key: string) => Promise<boolean>;
  /**
   * Which partitions the server has finished sending the device, under the access it holds now,
   * over a connection that stands; never one that access does not name.
   */
  readonly caught: CaughtUp;
  /** Takes one of the device's last writes back; an `Err` carries the sentence the device gave. */
  readonly revert: (event: EventId) => Promise<ResultType<void, Error>>;
  /**
   * What a tab may read about the **device**, where the host was given an inspector.
   *
   * A door and not a surface: the names that go through it are the inspector's, this file never
   * learns one, and a host built without one refuses every read with `NoInspector`. See
   * `@syncmesh/devtools`' `createRemoteSource`, which is the only intended caller.
   */
  readonly inspect: RemoteInspect;
  /** Whether this tab still reaches the host. Not whether the origin's transports are running. */
  readonly running: () => boolean;
  /**
   * Drops this tab's link. It does **not** stop the mesh: the engine belongs to the origin, and
   * four other tabs are reading from it. A tab closing is a client leaving, never a shutdown.
   */
  readonly stop: () => Promise<void>;
  /**
   * The device's keeper of access, read and steered from this tab. Opened when first asked for,
   * so a tab that never asks holds no feed for it.
   */
  readonly access: () => AccessDesk;
}

/** What {@link followerMesh} is built over: one link to the host, and the manifest. */
export interface FollowerOptions {
  readonly link: MeshLink;
  /**
   * The manifest this tab already bundles — the same value the host was built with.
   *
   * Never fetched across the port, and that is the rule the whole client follows: **static things
   * are local, state crosses.** A manifest carries Drizzle tables, which no `postMessage` can
   * clone, and a tab that asked for one would be asking the host to send it the bundle it is
   * already running.
   */
  readonly schema: ValidatorSchema & MeshSchema;
}

/** The origin's one mesh across one port: everything a window can honestly answer, and no api. */
export function followerMesh(options: FollowerOptions): FollowerMesh {
  const { link, schema } = options;
  let alive = true;
  link.onLost(() => (alive = false));
  return followerMeshOver({
    wire: openWire(link),
    schema,
    role: () => link.role,
    running: () => alive,
  });
}

/** What {@link followerMeshOver} is built over: a wire to the host, and what is known of the link under it. */
export interface FollowerSeat {
  readonly wire: MeshWire;
  readonly schema: FollowerOptions["schema"];
  readonly role: () => MeshLink["role"];
  /** Whether this tab reaches a host now. */
  readonly running: () => boolean;
  /** On a wire that outlives its host: calls back each time one is reached. */
  readonly onLinked?: (listener: () => void) => () => void;
}

/** {@link followerMesh} over a wire that is already open, which may outlive the host it reaches. */
export function followerMeshOver(seat: FollowerSeat): FollowerMesh {
  const { wire, schema } = seat;

  const grantListeners = new Set<() => void>();
  const fire = (listeners: ReadonlySet<() => void>) => (): void => {
    for (const listener of listeners) listener();
  };
  const canAnswers = createAsked<boolean>(fire(grantListeners));

  /**
   * Held for the life of the link rather than per listener, because it is what *invalidates a
   * cached answer* as well as what notifies: a grant landing has to drop `can`'s answers whether
   * or not anything is currently watching for it.
   */
  wire.listen("grant", () => {
    canAnswers.clear();
    fire(grantListeners)();
  });

  /**
   * Who the origin is acting as, cached here so a handler can be handed it synchronously.
   *
   * Asked once at connect and pushed on every change after, because the read has to answer *now*
   * — a handler that had to await this would be a handler that could not read a table. `undefined`
   * until the first answer lands is the honest gap and the same one the device itself has before
   * its first session.
   */
  let acting: Principal | undefined;
  const session = (): Principal | undefined => acting;
  wire.listen("auth", (payload) => {
    // SAFETY: the host sends what its own `auth.principal()` returned, or null for nobody
    acting = (payload ?? undefined) as Principal | undefined;
  });
  const askPrincipal = (): void =>
    void wire
      .ask<Principal | null>({ kind: "call", path: "principal", args: [] })
      .then((answer) => (acting = answer ?? undefined))
      .catch(() => undefined);
  askPrincipal();

  const source: LiveSource = {
    // SAFETY: the host broadcasts the batch its own engine emitted; `Set` and `Map` cross a
    // structured clone whole, so `writeTables` and `writeKeys` arrive as themselves
    onFoldBatch: (listener) => wire.listen("fold", (payload) => listener(payload as FoldBatch)),
    // SAFETY: the host broadcasts the peer id its own engine named
    onAcknowledge: (listener) => wire.listen("ack", (payload) => listener(payload as PeerId)),
  };

  const handles = new Map<string, Handle>();
  let next = 0;
  const on = (instance?: string, opts: OnOptions = {}) =>
    Result.gen(function* () {
      const partition = instance === undefined ? undefined : yield* parsePartitionKey(instance);
      const acting = opts.as;
      // by who the device acts as too: the host's handle judges by its session as it stood when
      // the handle was opened, so a session that changed is a handle opened afresh
      const key = JSON.stringify([instance ?? null, acting ?? session() ?? null]);
      const held = handles.get(key);
      if (held !== undefined) return Result.ok(held);
      const number = (next += 1);
      const body = { kind: "handle" as const, handle: number };
      if (instance !== undefined) Object.assign(body, { instance });
      if (acting !== undefined) Object.assign(body, { as: acting });
      // the declaration's reply goes nowhere on purpose: the port is ordered, so the first
      // statement is behind it, and a refusal reaches the caller as that statement's failure
      void wire.ask(body).catch(() => undefined);
      const deps = { wire, handle: number, schema, source };
      if (partition !== undefined) Object.assign(deps, { partition });
      if (acting !== undefined) Object.assign(deps, { actor: acting });
      const handle = remoteHandle(deps);
      handles.set(key, handle);
      return Result.ok(handle);
    });

  let stopped = false;
  let desk: AccessDesk | undefined;

  // the device's facts, asked once now and pushed on change once something watches
  const device = remoteDevice(wire);

  let reached = 0;
  seat.onLinked?.(() => {
    reached += 1;
    // everything asked of the first host is asked as this is built
    if (reached === 1) return;
    // another host: the wire has told it this tab's handles under the numbers they had, and
    // what it answers for the device is its own reading
    canAnswers.clear();
    fire(grantListeners)();
    askPrincipal();
    device.refresh();
  });

  return {
    get role() {
      return seat.role();
    },
    engine: source,
    schema,
    on,
    operations: remoteLedger(wire),
    auth: { ...device.session, principal: () => acting },
    status: device.status,
    transports: device.transports,
    peers: device.peers,
    moves: device.moves,
    routes: device.routes,
    heard: device.heard,
    /**
     * This origin's peer id, awaited once.
     *
     * A window needs it before it can build a query that selects `rowSyncState`, because the column is
     * SQL correlated on *this device's* author id and the SQL is built here. Asynchronous because
     * a port is, and asked exactly once because a device's name does not change while it runs.
     */
    selfId: () => wire.ask<PeerId>({ kind: "call", path: "self", args: [] }),
    deleted: (table, key) =>
      wire.ask<boolean>({ kind: "call", path: "deleted", args: [table, key] }),
    inspect: remoteInspect(wire),
    can: (what, row, instance) =>
      canAnswers.read(JSON.stringify([what, row ?? null, instance ?? null]), () =>
        wire.ask<boolean>({
          kind: "call",
          path: "can",
          args: [what, row ?? null, instance ?? null],
        }),
      ) ?? false,
    grants: {
      onRegistered: (listener) => {
        grantListeners.add(listener);
        return () => void grantListeners.delete(listener);
      },
    },
    query: (sql: string, params?: readonly SqlValue[]) =>
      wire.ask<readonly SqlRow[]>({ kind: "call", path: "query", args: [sql, params ?? null] }),
    flush: () => wire.ask({ kind: "call", path: "flush", args: [] }),
    ready: () => wire.ask({ kind: "call", path: "ready", args: [] }),
    settled: () => wire.ask({ kind: "call", path: "settled", args: [] }),
    caught: {
      until: (scope) => wire.ask({ kind: "call", path: "caught", args: [scope ?? null] }),
      onLost: (listener) =>
        // SAFETY: the host sends a partition's key, or `null` for what belongs to none
        wire.listen("uncaught", (payload) => listener((payload as string | null) ?? undefined)),
    },
    revert: async (event) =>
      revived(await wire.ask<string | null>({ kind: "call", path: "revert", args: [event] })),
    running: () => !stopped && seat.running(),
    access: () => (desk ??= remoteAccess(wire, seat.onLinked)),
    stop: () => {
      stopped = true;
      handles.clear();
      grantListeners.clear();
      device.close();
      wire.close();
      return Promise.resolve();
    },
  };
}

/** A revert as it crossed the port: nothing for one that was made, or why it was not. */
const revived = (refused: string | null): ResultType<void, Error> =>
  refused === null ? Result.ok(undefined) : Result.err(new Error(refused));
