import type { PeerGraph, AuthStatus } from "@syncmesh/client";
import type { LinkEvent } from "@syncmesh/transport";
import type { Route } from "@syncmesh/transport";
import type { Accessor, Component, JSX } from "solid-js";

import { Show, createComponent, createSignal, untrack } from "solid-js";

import type { LinksSource } from "./links.js";
import type { PeersSource } from "./peers.js";
import type { RoutesSource } from "./routes.js";
import type { SessionSource } from "./session.js";
import type { Reading, StatusSource } from "./status.js";

import { createCan } from "./can.js";
import { createLinkEvents } from "./links.js";
import { createLiveQuery } from "./live-query.js";
import { createOperation } from "./operation.js";
import { createPeers } from "./peers.js";
import { createPresence } from "./presence.js";
import { createQuery } from "./query.js";
import { createRoutes } from "./routes.js";
import { createSession } from "./session.js";
import { createStatus } from "./status.js";

/** Where the client is, from the factory's point of view. */
export type Opening<C> =
  | { readonly kind: "opening" }
  | { readonly kind: "ready"; readonly client: C }
  | { readonly kind: "failed"; readonly error: Error };

const OPENING = { kind: "opening" } as const;

const asError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause));

/** What every bound primitive needs of a client: the five `$` surfaces they read. */
export type Diagnosable = StatusSource & PeersSource & LinksSource & SessionSource & RoutesSource;

export interface ProviderProps {
  /** Drawn while a promised client has not answered. Nothing, by default: the tree is withheld. */
  readonly whileOpening?: JSX.Element;
  /** Drawn when the promise rejected — no database, no key, whatever the open refused for. */
  readonly whenUnavailable?: (error: Error) => JSX.Element;
  readonly children?: JSX.Element;
}

export interface SyncmeshSolid<C extends Diagnosable> {
  /** The client. Under {@link Provider} it is always there; above it, before it opened, reading this throws. */
  readonly api: C;
  /** Where the open is — for a gate drawn some other way than {@link Provider}. */
  readonly opened: Accessor<Opening<C>>;
  /** Draws the tree once the client exists, and `whileOpening` until then. */
  readonly Provider: Component<ProviderProps>;
  readonly createStatus: () => Accessor<Reading>;
  readonly createPeers: () => Accessor<PeerGraph>;
  readonly createLinkEvents: (keep?: number) => Accessor<readonly LinkEvent[]>;
  readonly createSession: () => Accessor<AuthStatus>;
  readonly createRoutes: () => Accessor<readonly Route[]>;
  /** The client-free primitives, re-exposed so a screen imports one thing. */
  readonly createLiveQuery: typeof createLiveQuery;
  readonly createQuery: typeof createQuery;
  readonly createCan: typeof createCan;
  readonly createOperation: typeof createOperation;
  readonly createPresence: typeof createPresence;
}

/**
 * `<Show>`'s non-keyed overload, named: `createComponent` resolves an overloaded component to its
 * last overload (the keyed one), and a typed alias picks the one this gate means without a cast.
 */
const Gate: Component<{
  readonly when: boolean;
  readonly fallback?: JSX.Element;
  readonly children: JSX.Element;
}> = Show;

const isOpening = <C>(client: C | Promise<C>): client is Promise<C> => client instanceof Promise;

/**
 * The client, bound once, for every screen in an app — the Solid twin of `syncmeshReact`.
 *
 * ```ts
 * // app/mesh.ts
 * export const mesh = syncmeshSolid(openClient());
 * ```
 * ```tsx
 * <mesh.Provider whileOpening={<Splash />}><App /></mesh.Provider>
 *
 * const pages = mesh.createLiveQuery(() => mesh.api.pages.list({ spaceId: space() }));
 * const status = mesh.createStatus();
 * ```
 *
 * `api` is a property, not a primitive: the client is one object for the life of the tab. What
 * changes (rows, health, who is reached, who is signed in) is behind a `create*`, each bound to
 * this client. The open starts here, not in a component, so it overlaps the first render; there is
 * no Suspense — the Provider draws `whileOpening` and withholds the tree, which is what makes
 * `api` safe to read as a property underneath it.
 */
export function syncmeshSolid<C extends Diagnosable>(client: C | Promise<C>): SyncmeshSolid<C> {
  const [opened, setOpened] = createSignal<Opening<C>>(
    isOpening(client) ? OPENING : { kind: "ready", client },
  );
  if (isOpening(client))
    void client.then(
      (ready) => setOpened({ kind: "ready", client: ready }),
      (cause: unknown) => setOpened({ kind: "failed", error: asError(cause) }),
    );

  const ready = (): C => {
    const current = untrack(opened);
    if (current.kind === "ready") return current.client;
    throw new Error(
      current.kind === "opening"
        ? "the mesh has not opened yet — read `api` under <Provider>, not at module scope"
        : `the mesh could not open: ${current.error.message}`,
    );
  };

  // no JSX, so the package needs no compiler: Solid's own <Show>, created the way JSX would
  const Provider: Component<ProviderProps> = (props) =>
    createComponent(Gate, {
      get when() {
        return opened().kind === "ready";
      },
      get fallback() {
        const current = opened();
        return current.kind === "failed"
          ? props.whenUnavailable?.(current.error)
          : props.whileOpening;
      },
      get children() {
        return props.children;
      },
    });

  return {
    get api() {
      return ready();
    },
    opened,
    Provider,
    createStatus: () => createStatus(ready()),
    createPeers: () => createPeers(ready()),
    createLinkEvents: (keep) => createLinkEvents(ready(), keep),
    createSession: () => createSession(ready()),
    createRoutes: () => createRoutes(ready()),
    createLiveQuery,
    createQuery,
    createCan,
    createOperation,
    createPresence,
  };
}
