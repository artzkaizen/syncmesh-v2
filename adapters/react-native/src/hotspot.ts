import type { Place, RnHotspotManager } from "@syncmesh/transports";

import { hotspotFrom } from "@syncmesh/transports";
import { requireOptionalNativeModule } from "expo";

/** The hotspot half of `RNWifi`. An iPhone's has nothing to open one with. */
interface RnHotspotNative extends Pick<
  RnHotspotManager,
  "send" | "resume" | "closePath" | "addListener"
> {
  readonly hotspotSupports: RnHotspotManager["supports"];
  readonly hotspotHost?: () => Promise<Place>;
  readonly hotspotJoin: (
    ssid: string,
    passphrase: string,
    hosts: readonly string[],
    port: number,
  ) => Promise<string>;
  readonly hotspotStop: () => Promise<void>;
}

const hotspotModule = (): RnHotspotNative | null =>
  // SAFETY: `requireOptionalNativeModule` is declared over `any`, so this is a claim about the
  // module and no check of it; `RNWifiModule` is written against these names in both languages
  requireOptionalNativeModule<RnHotspotNative>("RNWifi");

const watched = (native: RnHotspotNative): RnHotspotManager => ({
  addListener: (event, listener) => native.addListener(event, listener),
  closePath: (path) => native.closePath(path),
  resume: (path) => native.resume(path),
  send: (path, bytes) => native.send(path, bytes),
  supports: () => native.hotspotSupports(),
  host: () =>
    native.hotspotHost?.() ?? Promise.reject(new Error("this phone lets no app open a hotspot")),
  join: ({ ssid, passphrase, hosts, port }) => native.hotspotJoin(ssid, passphrase, hosts, port),
  stop: () => native.hotspotStop(),
});

/** This phone's hotspot, or nothing where the build has no Wi-Fi module. */
export const nativeHotspot = (): ReturnType<typeof hotspotFrom> | undefined => {
  const native = hotspotModule();
  return native === null ? undefined : hotspotFrom(watched(native));
};
