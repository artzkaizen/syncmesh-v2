import type { Unsubscribe } from "@syncmesh/transport";

import type { HotspotPort, Place } from "./hotspot.js";

import { createNativePaths } from "./native-paths.js";

/** The hotspot half of the native module `RNWifi`, exactly as much of it as is touched here. */
export interface RnHotspotManager {
  readonly supports: () => { readonly host: boolean; readonly join: boolean };
  readonly host: () => Promise<Place>;
  /** Answers the handle of the path that was opened. */
  readonly join: (place: Place) => Promise<string>;
  readonly stop: () => Promise<void>;
  readonly send: (path: string, bytes: Uint8Array) => Promise<void>;
  readonly resume: (path: string) => void;
  readonly closePath: (path: string) => void;
  readonly addListener: (
    event: string,
    listener: (payload: never) => void,
  ) => { readonly remove: () => void };
}

interface OnPath {
  readonly path: string;
}
interface WithBytes extends OnPath {
  readonly bytes: Uint8Array;
}

/** The phone's hotspot over the native module, and how to let go of its events. */
export function hotspotFrom(manager: RnHotspotManager) {
  const paths = createNativePaths(manager);
  const listen = <T>(event: string, listener: (payload: T) => void): Unsubscribe => {
    // SAFETY: the listener is invoked with this event's payload, whose shape the module is
    // written against; this file binds the two together
    const held = manager.addListener(event, listener as (payload: never) => void);
    return () => held.remove();
  };
  const offs = [
    listen<WithBytes>("onHotspotData", ({ path, bytes }) => {
      const held = paths.get(path);
      if (held !== undefined) return held.accept(bytes);
      paths.early(path)?.chunks.push(Uint8Array.from(bytes));
    }),
    listen<OnPath>("onHotspotClosed", ({ path }) => {
      if (paths.has(path)) return paths.forget(path);
      const waiting = paths.early(path);
      if (waiting !== undefined) waiting.closed = true;
    }),
  ];
  const port: HotspotPort = {
    supports: manager.supports,
    host: manager.host,
    join: async (place) => {
      paths.beginDial();
      try {
        return paths.open(await manager.join(place)).stream;
      } finally {
        paths.endDial();
      }
    },
    onConnection: (listener) =>
      listen<OnPath>("onHotspotConnection", ({ path }) => listener(paths.open(path).stream)),
    stop: async () => {
      paths.reset();
      await manager.stop();
    },
  };
  return {
    port,
    dispose: () => {
      for (const off of offs) off();
      paths.reset();
    },
  };
}
