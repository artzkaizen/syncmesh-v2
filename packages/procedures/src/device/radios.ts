import type { Mesh } from "@syncmesh/client";
import type { Transport } from "@syncmesh/transport";

import type { Watched } from "./client.js";

import { createListeners } from "./listeners.js";

/** The ways to reach another device that syncmesh brings itself. */
export type KnownName = "bluetooth" | "lan" | "awdl" | "wifi-aware" | "hotspot" | "relay";

/** One of them, named: what this runtime has of it is opened, and a runtime without it passes it by. */
export interface KnownTransport {
  readonly uses: KnownName;
  /** Where a relay is. */
  readonly address?: string;
}

/**
 * Bluetooth. It finds other devices, waits for them all day for next to nothing, also in the
 * background, and carries what is small.
 */
export const ble = (): KnownTransport => ({ uses: "bluetooth" });
/** The network both devices are on, with no internet needed. */
export const lan = (): KnownTransport => ({ uses: "lan" });
/** Apple's own Wi-Fi from device to device, as AirDrop uses it: no router, and no Android phone. */
export const awdl = (): KnownTransport => ({ uses: "awdl" });
/** Wi-Fi from phone to phone with no router, between Android phones. */
export const wifiAware = (): KnownTransport => ({ uses: "wifi-aware" });
/**
 * A network one phone opens and the other joins, for a big file between an iPhone and an Android
 * phone. The Android phone opens it, and the iPhone's owner is asked before it joins.
 */
export const hotspot = (): KnownTransport => ({ uses: "hotspot" });
/**
 * A place the devices of a group with no server meet at (`syncmesh/relay`): it forwards and keeps
 * what they signed, and judges none of it.
 *
 * @param address Where it is, as in `"https://relay.example/sync"`.
 */
export const relay = (address: string): KnownTransport => ({ uses: "relay", address });

/** What `transports` takes: one of syncmesh's own by name, or one an app made. */
export type AnyTransport = Transport | KnownTransport;

const isKnown = (each: AnyTransport): each is KnownTransport => "uses" in each;

/** The list an app gave, by who opens what: the runtime its radios, the app its own, and a relay. */
export const divideTransports = (all: readonly AnyTransport[] = []) => {
  const known = all.filter(isKnown);
  const names = known.map(({ uses }) => uses).filter((name) => name !== "relay");
  return {
    own: all.filter((each): each is Transport => !isKnown(each)),
    radios: new Set<RadioName>(names),
    relay: known.find(({ uses }) => uses === "relay")?.address,
  };
};
/** The ones that are a radio of the phone. */
export type RadioName = Exclude<KnownName, "relay">;
export type RadioChoice = ReadonlySet<RadioName>;

/** Whether this device's radios reach anybody, and why not. */
export interface RadioStatus {
  readonly state: "on" | "off" | "no-permission" | "no-hardware" | "in-background";
  readonly message: string;
}

/** `client.transports`. */
export interface ClientTransports {
  readonly status: Watched<RadioStatus>;
  /** Asks the phone's owner for permission. The system wants that to come from a tap. */
  readonly request: () => Promise<void>;
}

/** The radios of one runtime, opened for one mesh. */
export interface Radios {
  readonly status: Watched<RadioStatus>;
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
  choice: RadioChoice,
  mesh: string | undefined,
  use: (transport: Transport) => void,
) => Promise<Radios>;

const OFF: RadioStatus = {
  state: "off",
  message: "This client was given no radio in `transports`.",
};
const NO_RADIOS: RadioStatus = {
  state: "no-hardware",
  message:
    "This runtime has no radio to offer: a browser gives a page none. On a phone, make the client with syncmesh/expo.",
};
const STARTING: RadioStatus = {
  state: "off",
  message: "The radios start once this device's copy is open.",
};

/** Which of the app's own transports a copy uses, and when that copy lets go of it. */
const held = new WeakMap<Transport, Promise<void>>();

/** `client.transports` over whatever radios there are, and the way they join a mesh once it is open. */
export function openTransports(
  asked: readonly AnyTransport[] | undefined,
  open: OpenRadios | undefined,
) {
  const { own, radios: choice } = divideTransports(asked);
  const listeners = createListeners();
  let radios: Radios | undefined;
  let closed = false;
  const letGo = Promise.withResolvers<void>();
  const resting = choice.size === 0 ? OFF : open === undefined ? NO_RADIOS : STARTING;
  return {
    status: {
      get: () => radios?.status.get() ?? resting,
      subscribe: listeners.add,
    } satisfies Watched<RadioStatus>,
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
      for (const transport of own) {
        // the copy before this one lets go of it first: it is one radio, whoever's copy is open
        await held.get(transport);
        if (closed) return;
        held.set(transport, letGo.promise);
        use(transport);
      }
      if (choice.size === 0 || open === undefined) return;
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
