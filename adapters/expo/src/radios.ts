import type { OpenRadios, RadioChoice, Radios, RadioStatus } from "@syncmesh/procedures/device";
import type { Transport } from "@syncmesh/transport";

import { nativeRadio, onRadioState, radioState } from "@syncmesh/react-native/ble";
import { nativeHotspot } from "@syncmesh/react-native/hotspot";
import { nativeLan } from "@syncmesh/react-native/lan";
import { nativeFabric } from "@syncmesh/react-native/p2p";
import { stayAtWork } from "@syncmesh/react-native/phone";
import { awdl, ble, hotspot, lan, wifiAware } from "@syncmesh/transports";
import { Storage } from "expo-sqlite/kv-store";
import { AppState, Platform } from "react-native";

import { digest } from "./digest.js";
import { askPermission, holdsPermission } from "./permission.js";

/** The Bluetooth service every syncmesh device answers under; which mesh it is of is beside it. */
const SERVICE = "7d1a3c80-5a0e-4f6b-9c55-1f2f6c0b9e01";
const CHARACTERISTIC = "7d1a3c81-5a0e-4f6b-9c55-1f2f6c0b9e01";

/** What one phone's radio sustains before every link gets worse. */
const MAX_LINKS = 4;

/** Set once the phone's owner was asked: until then a radio stays shut, because opening it asks. */
const ASKED = "syncmesh:nearby-asked";

/** The name a mesh's devices look for each other under: it says nothing about whose mesh it is. */
export const meshName = (mesh: string): string => digest(`syncmesh nearby ${mesh}`, 16);

/** One radio of this phone: how it joins a mesh, and how it is let go. */
interface Opened {
  readonly transport: Transport;
  readonly release?: () => void;
}

const bluetooth = (room: string | undefined): readonly Opened[] => {
  const radio = nativeRadio();
  if (radio === undefined) return [];
  const transport = ble({
    characteristicUuid: CHARACTERISTIC,
    ...(room !== undefined && { group: room }),
    maxLinks: MAX_LINKS,
    name: "bluetooth",
    radio,
    serviceUuid: SERVICE,
  });
  return [{ transport }];
};

const localNetwork = (room: string): readonly Opened[] => {
  const bound = nativeLan();
  if (bound === undefined) return [];
  return [
    { transport: lan({ id: room, name: "lan", network: bound.network }), release: bound.dispose },
  ];
};

/** A network one phone opens for another, for something big and only then. */
const opened = (): readonly Opened[] => {
  const bound = nativeHotspot();
  return bound === undefined ? [] : [{ transport: hotspot(bound.port), release: bound.dispose }];
};

/** Two radios that never hear each other: Apple's own, and the one other phones have. */
const phoneToPhone = (room: string, choice: RadioChoice): readonly Opened[] =>
  (
    [
      ["awdl", awdl],
      ["wifi-aware", wifiAware],
    ] as const
  ).flatMap(([protocol, build]) => {
    if (!choice.has(protocol)) return [];
    const bound = nativeFabric(protocol);
    if (bound === undefined) return [];
    const transport = build({
      fabric: bound.fabric,
      id: room,
      maxLinks: MAX_LINKS,
      name: protocol,
    });
    return [{ transport, release: bound.dispose }];
  });

/** One of each, so that asking twice gives the same answer and a screen that shows it can compare. */
const said = {
  on: { state: "on", message: "Devices of the same mesh around this one can reach it." },
  "in-background": {
    state: "in-background",
    message:
      "The app is in the background: Bluetooth may go on, and the network and Wi-Fi links wait until it is open again.",
  },
  "no-hardware": {
    state: "no-hardware",
    message:
      'No radio is in this build: add "syncmesh/expo" to the plugins of the app\'s config and build it again. A simulator has none.',
  },
  "no-permission": {
    state: "no-permission",
    message:
      "This phone's owner has not allowed the app to reach devices nearby. Call client.transports.request() from a button; where they refused, it is in the phone's settings.",
  },
  off: {
    state: "off",
    message:
      "Bluetooth is switched off on this phone, and no other way to a device nearby is open.",
  },
} satisfies { readonly [State in RadioStatus["state"]]: RadioStatus & { readonly state: State } };

/** What the radios amount to: what stands in the way first, then whether anything is open. */
const judged = (choice: RadioChoice, allowed: boolean, open: readonly Opened[]): RadioStatus => {
  if (!allowed) return said["no-permission"];
  const adapter = choice.has("bluetooth") ? radioState() : undefined;
  if (adapter === "unauthorized") return said["no-permission"];
  const useful = open.filter(
    // a hotspot finds nobody by itself: it is opened for a device reached already
    ({ transport: { name } }) =>
      name !== "hotspot" &&
      (name !== "bluetooth" || (adapter !== "poweredOff" && adapter !== "unsupported")),
  );
  if (useful.length === 0) return said[adapter === "poweredOff" ? "off" : "no-hardware"];
  return said[AppState.currentState === "background" ? "in-background" : "on"];
};

/**
 * The order in which the copies of one phone use its radios. A phone has one of each, so a copy
 * waits until the one before it has let go.
 */
export const createRadioTurns = () => {
  let last: Promise<void> = Promise.resolve();
  return {
    next: () => {
      const come = last;
      let done = (): void => undefined;
      last = new Promise((resolve) => {
        done = resolve;
      });
      return { come, done };
    },
  };
};

/**
 * This phone's radios, opened for one mesh: Bluetooth, the local network, and the phone-to-phone
 * Wi-Fi its platform has. Nothing is opened before its owner was asked, because opening a radio is
 * what makes the system ask, and the app decides which tap that belongs to.
 */
export const openPhoneRadios: OpenRadios = async (choice, mesh, use) => {
  // a device in no partition yet hears every one: only Bluetooth meets a device without a name in common
  const room = mesh === undefined ? undefined : meshName(mesh);
  const listeners = new Set<() => void>();
  const tell = (): void => {
    for (const listener of listeners) listener();
  };
  // Android says whether the owner allowed it; an iPhone says so only to an app that opens a radio
  const asked = Platform.OS === "android" || Storage.getItemSync(ASKED) !== null;
  let allowed = asked && (await holdsPermission(choice));
  let open: readonly Opened[] = [];
  let stopWork = (): void => undefined;
  const start = (): void => {
    if (open.length > 0) return;
    open = [
      ...(choice.has("bluetooth") ? bluetooth(room) : []),
      ...(choice.has("lan") && room !== undefined ? localNetwork(room) : []),
      ...(room !== undefined ? phoneToPhone(room, choice) : []),
      ...(choice.has("hotspot") && room !== undefined ? opened() : []),
    ];
    for (const { transport } of open) use(transport);
    // behind other apps only Bluetooth goes on, and Android keeps it for one that shows it is at work
    if (choice.has("bluetooth") && open.length > 0) stopWork = stayAtWork();
  };
  if (allowed) start();
  const stopRadio = onRadioState(tell);
  const stopApp = AppState.addEventListener("change", tell);
  return {
    status: {
      get: () => judged(choice, allowed, open),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    },
    request: async () => {
      allowed = await askPermission(choice);
      Storage.setItemSync(ASKED, "yes");
      if (allowed) start();
      tell();
    },
    close: () => {
      stopWork();
      stopRadio();
      stopApp.remove();
      for (const { release } of open) release?.();
      listeners.clear();
    },
  } satisfies Radios;
};
