import type { MeshStatus, PeerGraph } from "@syncmesh/client";
import type { Log, Principal } from "@syncmesh/engine";
import type { EventId, PeerId, SeqNum } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { PresenceMap } from "@syncmesh/schema";
import type { OperationRow } from "@syncmesh/storage";
import type { WindowClient } from "@syncmesh/window";

import { createLogger } from "@syncmesh/engine";

import type { ActivePartitions, ActingUser } from "../acting.js";
import type { LazyApiMesh } from "../deferred.js";
import type { AuthorityLink, Router } from "../procedures.js";
import type { AccessDesk } from "./access.js";
import type { Active, ActiveKeep, KeptActive } from "./active.js";
import type { ActiveMode, DeviceApi } from "./api.js";
import type { Files } from "./files.js";
import type { Holding } from "./holding.js";
import type { CaughtUp } from "./settling.js";
import type { ClientStatus } from "./status-reading.js";
import type { DeviceId } from "./status.js";
import type { StatusLedger } from "./write.js";
import type { Writes } from "./writes.js";

import { workedIn } from "../scope.js";
import { createActive, memoryKeep, workingUser } from "./active.js";
import { deviceApi } from "./api.js";
import { writeFiles } from "./files.js";
import { createHolding } from "./holding.js";
import { createListeners } from "./listeners.js";
import { createSettling } from "./settling.js";
import { clientStatus } from "./status-reading.js";
import { createUsable } from "./usable.js";
import { createWrites } from "./writes.js";

/** A value that is read now and watched. */
export interface Watched<T> {
  readonly get: () => T;
  readonly subscribe: (listener: () => void) => () => void;
}

/** One device this one reaches right now, and the connections it reaches it over. */
export interface ReachedDevice {
  readonly device: DeviceId;
  readonly over: readonly string[];
}

/** The members every client has, whichever thread holds this device's copy. */
export interface ClientCore<R extends Router, M extends ActiveMode = "ambient"> extends Holding {
  /** The app's procedures. */
  readonly api: DeviceApi<R, M>;
  /**
   * Which partition of each kind this tab's person is working in: what a call that names no id
   * is about. Kept per tab across a reload, and started from what sign-in says is active.
   */
  readonly active: Active;
  readonly status: Watched<ClientStatus>;
  readonly auth: {
    /** Whoever is acting on this device; `undefined` while nobody is signed in. */
    readonly user: ActingUser | undefined;
    /** Asks the server again who this device is: call it after a sign-in or a sign-out. */
    readonly refresh: () => Promise<void>;
    /** Stops acting as anybody on this device, and syncing, until the next `refresh`. */
    readonly signOut: () => Promise<void>;
  };
  readonly writes: Writes;
  /** Which devices this one reaches right now, and over what. */
  readonly devices: Watched<readonly ReachedDevice[]>;
  readonly close: () => Promise<void>;
}

/** The reads of this device's write ledger that the client's members are built from. */
export type Ledger = StatusLedger & {
  /** Every write no device has said it holds. */
  readonly unsettled: () => Promise<ResultType<readonly OperationRow[], Error>>;
  /** Every write no device has signed for holding. */
  readonly soleCustody: () => Promise<ResultType<readonly OperationRow[], Error>>;
  /** Every write the server refused, until dismissed, where the ledger keeps the server's answers. */
  readonly refused?: () => Promise<ResultType<readonly OperationRow[], Error>>;
  /** Forgets a refused write the app has dismissed, where the ledger keeps refused writes. */
  readonly dismiss?: (peer: PeerId, seq: SeqNum) => Promise<ResultType<void, Error>>;
};

/** What both a device's own mesh and a tab's view of one can say. */
export interface SeatFacts {
  readonly operations?: Ledger | undefined;
  readonly status: Watched<MeshStatus>;
  readonly auth: {
    readonly principal: () => Principal | undefined;
    readonly subscribe: (listener: () => void) => () => void;
  };
  readonly peers: { readonly graph: () => PeerGraph };
  /** Takes one of this device's last writes back, by the event it became. */
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- the engine's own answer to a revert, read by `client.writes.undo`
  readonly revert?: (event: EventId) => Promise<ResultType<unknown, unknown>>;
  readonly transports: { readonly onLinkEvent: (listener: () => void) => () => void };
}

/** Where a client sits: this device's copy as it may not be open yet. */
export interface Seat<PC extends PresenceMap = Record<string, never>> {
  readonly lazy: LazyApiMesh<PC>;
  readonly facts: () => SeatFacts | undefined;
  /** Why the copy will never open, once that is known. */
  readonly refused: () => Error | undefined;
  /** What the copy is waiting on while it is not open, where that is known. */
  readonly waitingOn?: () => string | undefined;
  /**
   * Why the copy is not going to open by itself, where that is so: a call made meanwhile is
   * answered at once with it, and one made after it opens runs.
   */
  readonly stalled?: () => string | undefined;
  /** Calls back when whether the copy can be reached has changed, on a seat where that moves. */
  readonly onMoved?: (listener: () => void) => () => void;
  readonly close: () => Promise<void>;
}

export interface ClientDeps<R extends Router, PC extends PresenceMap> {
  readonly seat: Seat<PC>;
  readonly procedures: R;
  readonly link?: AuthorityLink | undefined;
  readonly windows?: WindowClient | undefined;
  /** The server's own device, once known: what `accepted` is read from. */
  readonly server: () => DeviceId | undefined;
  /** Whether this client was given a server to sync with. */
  readonly expectsServer: boolean;
  /** The device's keeper of access, on a client that enrols by itself. */
  readonly access?: AccessDesk | undefined;
  /** Where this tab's active partitions are kept; memory when absent. */
  readonly keep?: ActiveKeep | undefined;
  /** What a device with no tab kept before it restarted. */
  readonly restored?: Promise<KeptActive | undefined> | undefined;
  /** `active: "explicit"`: no call takes its partition from {@link ClientCore.active}. */
  readonly explicit?: boolean | undefined;
  /** Ends the session on a device whose session is still handed to it. */
  readonly signOut?: (() => Promise<void>) | undefined;
  /** The client's own `log`: where a body that throws what it never declared is said. */
  readonly log?: Log | undefined;
  /**
   * Which partitions the server has finished sending, under the access this device holds now.
   * Absent, on a client with no server: every source there is has then answered.
   */
  readonly caught?: CaughtUp | undefined;
  /** The client's files, for what a write's status says of the ones it names. */
  readonly files?: Files | undefined;
}

/** What a call reads in place of the active partitions when every call must name its own. */
const noActive = () => ({
  get: (): ActivePartitions => ({}),
  subscribe: () => (): void => undefined,
});

const NOBODY: readonly ReachedDevice[] = [];

/** The client's members over one seat (plan/api-redesign.md, 5.5). */
export function assembleClient<
  R extends Router,
  PC extends PresenceMap,
  M extends ActiveMode = "ambient",
>(deps: ClientDeps<R, PC>): ClientCore<R, M> {
  const { seat } = deps;
  const opened = createListeners();
  void seat.lazy.ready.then(opened.tell, opened.tell);
  /** A subscription to something the open copy has, attached now or once it is open. */
  const whenOpen =
    (attach: (facts: SeatFacts, listener: () => void) => () => void) =>
    (listener: () => void): (() => void) => {
      const facts = seat.facts();
      if (facts !== undefined) return attach(facts, listener);
      let off = (): void => undefined;
      const offOpened = opened.add(() => {
        const now = seat.facts();
        if (now !== undefined) off = attach(now, listener);
        // opening has ended, one way or the other: whatever was read before is stale
        listener();
      });
      return () => {
        offOpened();
        off();
      };
    };

  const { access } = deps;
  const active = createActive(deps.keep ?? memoryKeep(), access, deps.restored);

  /** Whoever the device acts as; an empty account is how a device says nobody. */
  const acting = () => {
    const principal = seat.facts()?.auth.principal();
    return principal === undefined || principal.account === "" ? undefined : principal;
  };

  let reading = clientStatus(undefined, { signedIn: false, expectsServer: deps.expectsServer });
  const status: Watched<ClientStatus> = {
    get: () => {
      const facts = seat.facts();
      const mesh = facts?.status.get();
      const next = clientStatus(mesh?.health, {
        signedIn: acting() !== undefined,
        expectsServer: deps.expectsServer,
        refused: seat.refused(),
        waitingOn: seat.waitingOn?.(),
        access: access?.get(),
        outdated: [...(mesh?.sources.values() ?? [])].some(
          (source) => source.condition === "update-needed",
        ),
      });
      if (next.state !== reading.state || next.message !== reading.message) reading = next;
      return reading;
    },
    subscribe: (listener) => {
      const offAccess = access?.subscribe(listener);
      const offMoved = seat.onMoved?.(listener);
      const offOpen = whenOpen((facts, changed) => {
        const offStatus = facts.status.subscribe(changed);
        const offSession = facts.auth.subscribe(changed);
        // a connection added after this began watching says so here, and nowhere else
        const offLinks = facts.transports.onLinkEvent(changed);
        return () => {
          offStatus();
          offSession();
          offLinks();
        };
      })(listener);
      return () => {
        offAccess?.();
        offMoved?.();
        offOpen();
      };
    },
  };

  const ledger = () => seat.facts()?.operations;
  const files = writeFiles(deps.files, seat.lazy.schema.entries);
  const source = { ledger, server: () => deps.server() ?? access?.get().server, files };
  const everySource = async (): Promise<void> => {
    await seat.lazy.ready;
    await seat.lazy.current()?.settled();
  };
  const opens = createUsable({
    ready: seat.lazy.ready,
    why: () => seat.refused()?.message ?? seat.stalled?.(),
    watch: (listener) => {
      const offAccess = access?.subscribe(listener);
      const offMoved = seat.onMoved?.(listener);
      return () => {
        offAccess?.();
        offMoved?.();
      };
    },
  });
  const { usable, ...holding } = createHolding(access, opens);
  const api = deviceApi<R, PC, M>(seat.lazy, deps.procedures, {
    ...source,
    link: deps.link,
    windows: deps.windows,
    active: deps.explicit === true ? noActive() : active,
    usable,
    log: createLogger(deps.log),
    settling: createSettling({
      // on a client with no server, everything has been answered once every source there is
      // has finished its first pass: there is nobody else to agree
      caughtUp: (scope) => deps.caught?.until(scope) ?? everySource(),
      onChanged: (listener) => access?.subscribe(listener) ?? (() => undefined),
      onLost: (listener) => deps.caught?.onLost(listener) ?? (() => undefined),
      blocked: () => status.get().state === "blocked",
    }),
  });

  let reached = NOBODY;
  const devices: Watched<readonly ReachedDevice[]> = {
    get: () => {
      const edges = seat.facts()?.peers.graph().edges ?? [];
      const same =
        edges.length === reached.length &&
        edges.every(
          (edge, at) =>
            edge.peer === reached[at]?.device && edge.over.join() === reached[at]?.over.join(),
        );
      if (!same) reached = edges.map((edge) => ({ device: edge.peer, over: edge.over }));
      return reached;
    },
    subscribe: whenOpen((facts, listener) => {
      const offLinks = facts.transports.onLinkEvent(listener);
      // a connection going down takes what it reached with it, and says so as a status
      const offStatus = facts.status.subscribe(listener);
      return () => {
        offLinks();
        offStatus();
      };
    }),
  };

  const writes = createWrites({
    ...source,
    usable: () => usable(undefined),
    facts: seat.facts,
    whenOpen,
  });

  return {
    api,
    active,
    status,
    auth: {
      get user() {
        const principal = acting();
        return principal && workingUser(principal, active.get(), workedIn(seat.lazy.schema));
      },
      refresh: () => access?.refresh() ?? Promise.resolve(),
      signOut: () => access?.signOut() ?? deps.signOut?.() ?? Promise.resolve(),
    },
    writes,
    ...holding,
    devices,
    close: seat.close,
  };
}
