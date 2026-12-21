import type { MeshStatus, PeerGraph } from "@syncmesh/client";
import type { Principal } from "@syncmesh/engine";
import type { Result as ResultType } from "@syncmesh/result";
import type { PresenceMap } from "@syncmesh/schema";
import type { OperationRow } from "@syncmesh/storage";
import type { WindowClient } from "@syncmesh/window";

import type { ActivePartitions, ActingUser } from "../acting.js";
import type { LazyApiMesh } from "../deferred.js";
import type { AuthorityLink, Router } from "../procedures.js";
import type { DeviceApi } from "./api.js";
import type { ClientStatus } from "./status-reading.js";
import type { DeviceId } from "./status.js";
import type { StatusLedger } from "./write.js";
import type { Writes } from "./writes.js";

import { deviceApi } from "./api.js";
import { clientStatus } from "./status-reading.js";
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
export interface ClientCore<R extends Router> {
  /** The app's procedures. */
  readonly api: DeviceApi<R>;
  /** Which partition of each kind this person is working in: what a call that names no id is about. */
  readonly active: Watched<ActivePartitions> & { readonly set: (next: ActivePartitions) => void };
  readonly status: Watched<ClientStatus>;
  readonly auth: {
    /** Whoever is acting on this device; `undefined` while nobody is signed in. */
    readonly user: ActingUser | undefined;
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
  readonly transports: { readonly onLinkEvent: (listener: () => void) => () => void };
}

/** Where a client sits: this device's copy as it may not be open yet. */
export interface Seat<PC extends PresenceMap = Record<string, never>> {
  readonly lazy: LazyApiMesh<PC>;
  readonly facts: () => SeatFacts | undefined;
  /** Why the copy will never open, once that is known. */
  readonly refused: () => Error | undefined;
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
}

const NOBODY: readonly ReachedDevice[] = [];

/** A set of listeners, and the call that tells them all. */
const createListeners = () => {
  const held = new Set<() => void>();
  return {
    add: (listener: () => void): (() => void) => {
      held.add(listener);
      return () => void held.delete(listener);
    },
    tell: (): void => {
      for (const listener of held) listener();
    },
  };
};

/** The client's members over one seat (plan/api-redesign.md, 5.5). */
export function assembleClient<R extends Router, PC extends PresenceMap>(
  deps: ClientDeps<R, PC>,
): ClientCore<R> {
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

  let chosen: ActivePartitions = {};
  const switched = createListeners();
  const active = {
    get: () => chosen,
    set: (next: ActivePartitions) => {
      chosen = next;
      switched.tell();
    },
    subscribe: switched.add,
  };

  const ledger = () => seat.facts()?.operations;
  const source = { ledger, server: deps.server };
  const api = deviceApi<R, PC>(seat.lazy, deps.procedures, {
    ...source,
    link: deps.link,
    windows: deps.windows,
    active,
  });

  let reading = clientStatus(undefined, { signedIn: false, expectsServer: deps.expectsServer });
  const status: Watched<ClientStatus> = {
    get: () => {
      const facts = seat.facts();
      const next = clientStatus(facts?.status.get().health, {
        signedIn: facts?.auth.principal() !== undefined,
        expectsServer: deps.expectsServer,
        refused: seat.refused(),
      });
      if (next.state !== reading.state || next.message !== reading.message) reading = next;
      return reading;
    },
    subscribe: whenOpen((facts, listener) => {
      const offStatus = facts.status.subscribe(listener);
      const offSession = facts.auth.subscribe(listener);
      return () => {
        offStatus();
        offSession();
      };
    }),
  };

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

  const writes = createWrites({ ...source, ready: seat.lazy.ready, whenOpen });

  return {
    api,
    active,
    status,
    auth: {
      get user() {
        const principal = seat.facts()?.auth.principal();
        if (principal === undefined || principal.account === "") return undefined;
        return { ...principal.claims, id: principal.account, role: principal.role };
      },
    },
    writes,
    devices,
    close: seat.close,
  };
}
