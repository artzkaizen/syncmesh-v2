import type { Mesh } from "@syncmesh/client";
import type { Transport } from "@syncmesh/transport";

import type { Watched } from "./client.js";

import { createListeners } from "./listeners.js";

/** Which ways of reaching a device around this one to use; one left out is not used. */
export interface NearbyChoice {
  readonly bluetooth?: boolean;
  /** The network both are on. */
  readonly lan?: boolean;
  /** The phone-to-phone Wi-Fi its platform has: AWDL, or Wi-Fi Aware. */
  readonly wifi?: boolean;
}

/** Whether this device is reachable by the ones around it, and why not. */
export interface NearbyStatus {
  readonly state: "on" | "off" | "no-permission" | "no-hardware" | "in-background";
  readonly message: string;
}

/** `client.nearby`. */
export interface Nearby {
  readonly status: Watched<NearbyStatus>;
  /** Asks the phone's owner for permission. The system wants that to come from a tap. */
  readonly request: () => Promise<void>;
}

/** The radios of one runtime, opened for one mesh. */
export interface Radios {
  readonly status: Watched<NearbyStatus>;
  readonly request: () => Promise<void>;
  readonly close: () => void;
}

/**
 * Opens a runtime's radios.
 *
 * @param mesh What every device of the mesh has in common and nobody else is told: a key of its
 *   group or its server. What a radio advertises is derived from it. `undefined` for a device in no
 *   group yet, which asks whoever is in reach to let it in.
 * @param use Hands the mesh one more way to reach a device: at once for a radio that may be used
 *   already, and later for one its owner has yet to allow.
 */
export type OpenRadios = (
  choice: NearbyChoice,
  mesh: string | undefined,
  use: (transport: Transport) => void,
) => Promise<Radios>;

const OFF: NearbyStatus = {
  state: "off",
  message: "This client was not asked to reach devices nearby.",
};
const NO_RADIOS: NearbyStatus = {
  state: "no-hardware",
  message:
    "This runtime has no radio to offer: a browser gives a page none. On a phone, make the client with syncmesh/expo.",
};
const STARTING: NearbyStatus = {
  state: "off",
  message: "The radios start once this device's copy is open.",
};

/** Which ways of reaching a device nearby a client was asked to use; `undefined` for none. */
export const nearbyChoice = (asked: boolean | NearbyChoice): NearbyChoice | undefined => {
  if (asked === false) return undefined;
  return asked === true ? { bluetooth: true, lan: true, wifi: true } : asked;
};

/** Which of the app's own transports a copy uses, and when that copy lets go of it. */
const held = new WeakMap<Transport, Promise<void>>();

/** `client.nearby` over whatever radios there are, and the way they join a mesh once it is open. */
export function openNearby(
  asked: boolean | NearbyChoice,
  open: OpenRadios | undefined,
  transports: readonly Transport[] = [],
) {
  const choice = nearbyChoice(asked);
  const listeners = createListeners();
  let radios: Radios | undefined;
  let closed = false;
  const letGo = Promise.withResolvers<void>();
  const resting = choice === undefined ? OFF : open === undefined ? NO_RADIOS : STARTING;
  return {
    status: {
      get: () => radios?.status.get() ?? resting,
      subscribe: listeners.add,
    } satisfies Watched<NearbyStatus>,
    request: async (): Promise<void> => radios?.request(),
    /** Adds the radios to an open mesh. One with nobody to trust has nobody to reach. */
    join: async (
      mesh: Pick<Mesh, "transports" | "engine">,
      issuer: string | undefined,
    ): Promise<void> => {
      const use = (transport: Transport): void =>
        void mesh.transports.add(transport).then((added) => {
          if (added.isErr())
            mesh.engine.log.warn("mesh.notice", "a radio could not be used", {
              cause: added.error,
            });
        });
      if (issuer === undefined || closed) return;
      for (const transport of transports) {
        // the copy before this one lets go of it first: it is one radio, whoever's copy is open
        await held.get(transport);
        if (closed) return;
        held.set(transport, letGo.promise);
        use(transport);
      }
      if (choice === undefined || open === undefined) return;
      const opened = await open(choice, issuer, use);
      if (closed) return opened.close();
      radios = opened;
      opened.status.subscribe(listeners.tell);
      listeners.tell();
    },
    close: (): void => {
      closed = true;
      radios?.close();
    },
    /** The copy it was used by is closed, and with it every link of its own. */
    released: letGo.resolve,
  };
}
