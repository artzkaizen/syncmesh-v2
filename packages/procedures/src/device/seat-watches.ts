import type { MoveRequest } from "@syncmesh/engine";
import type { PresenceMap } from "@syncmesh/schema";

import type { MovesAsked } from "../moves/pending.js";
import type { Router } from "../procedures.js";
import type { AccessDesk } from "./access.js";
import type { ClientDeps, ReachedDevice, Seat, SeatFacts, Watched } from "./client.js";
import type { ClientStatus } from "./status-reading.js";

import { clientStatus } from "./status-reading.js";

/** A subscription to something the open copy has, attached now or once it is open. */
export type WhenOpen = (
  attach: (facts: SeatFacts, listener: () => void) => () => void,
) => (listener: () => void) => () => void;

const NOBODY: readonly ReachedDevice[] = [];
const NO_MOVES: readonly MoveRequest[] = [];

/** How the client itself stands: its copy, its access and its server, as one state and a sentence. */
export function watchClientStatus<R extends Router, PC extends PresenceMap>(
  deps: Pick<ClientDeps<R, PC>, "seat" | "access" | "expectsServer" | "files">,
  whenOpen: WhenOpen,
  signedIn: () => boolean,
): Watched<ClientStatus> {
  const { seat, access, files } = deps;
  let reading = clientStatus(undefined, { signedIn: false, expectsServer: deps.expectsServer });
  return {
    get: () => {
      const facts = seat.facts();
      const mesh = facts?.status.get();
      const next = clientStatus(mesh?.health, {
        signedIn: signedIn(),
        expectsServer: deps.expectsServer,
        refused: seat.refused(),
        waitingOn: seat.waitingOn?.(),
        access: access?.get(),
        filesOnlyHere: files?.["~onlyHere"].get() ?? 0,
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
      const offFiles = files?.["~onlyHere"].subscribe(listener);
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
        offFiles?.();
        offOpen();
      };
    },
  };
}

/** Which devices are in reach, the same list until one comes or goes. */
export function watchReached(
  seat: Pick<Seat<PresenceMap>, "facts">,
  whenOpen: WhenOpen,
): Watched<readonly ReachedDevice[]> {
  let reached = NOBODY;
  return {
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
}

/** The requests to move a row the open copy knows of. */
export const watchAsked = (
  seat: Pick<Seat<PresenceMap>, "facts">,
  whenOpen: WhenOpen,
): MovesAsked => {
  const all = (): readonly MoveRequest[] => seat.facts()?.moves?.get() ?? NO_MOVES;
  return {
    all,
    get: (write) => all().find(({ id }) => id === write),
    subscribe: whenOpen((facts, listener) => facts.moves?.subscribe(listener) ?? (() => undefined)),
  };
};

/**
 * Resolves once a device's keeper of access has heard who is signed in, or found the server out of
 * reach: what a call that names no partition waits for on a device's first start.
 */
export const accessAnswered = (access: Pick<AccessDesk, "get" | "subscribe">): Promise<void> =>
  new Promise((resolve) => {
    let off = (): void => undefined;
    const look = (): void => {
      if (access.get().state === "unasked") return;
      off();
      resolve();
    };
    off = access.subscribe(look);
    look();
  });
