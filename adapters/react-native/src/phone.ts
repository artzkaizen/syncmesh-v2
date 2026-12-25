import type { Phone } from "@syncmesh/client";

import { requireOptionalNativeModule } from "expo";
import { AppState } from "react-native";

/** What `RNPhone` answers, exactly as much of it as is touched here. */
interface PhoneModule {
  readonly state: () => { readonly charging: boolean; readonly saver: boolean };
  readonly gauge: () => BatteryGauge;
  readonly serviceStart: (title: string | null, text: string | null) => boolean;
  readonly serviceStop: () => void;
  readonly addListener: (event: "onPhoneState", listener: () => void) => { remove: () => void };
}

/** The phone's own battery gauge. A phone leaves out what it does not measure. */
export interface BatteryGauge {
  /** What is left in it, and what flows out of it now, as a negative number on most phones. */
  readonly microampHours?: number | null;
  readonly microamps?: number | null;
  readonly millivolts?: number | null;
  /** How full it is, from 0 to 1. */
  readonly level?: number | null;
  readonly charging: boolean;
}

const phoneModule = (): PhoneModule | null =>
  // SAFETY: `requireOptionalNativeModule` is declared over `any`, so this is a claim about the
  // module and no check of it; `RNPhoneModule` is written against these names in both languages
  requireOptionalNativeModule<PhoneModule>("RNPhone");

/** What this phone says of its battery and of the app; nothing in a build without the module. */
export const nativePhone = (): Phone | undefined => {
  const native = phoneModule();
  if (native === null) return undefined;
  return {
    get: () => ({ ...native.state(), inFront: AppState.currentState !== "background" }),
    subscribe: (listener) => {
      const power = native.addListener("onPhoneState", listener);
      const app = AppState.addEventListener("change", listener);
      return () => {
        power.remove();
        app.remove();
      };
    },
  };
};

/** Reads the battery's gauge, which is what the bench goes by. */
export const batteryGauge = (): BatteryGauge | undefined => phoneModule()?.gauge();

/** What the notification says that an Android app shows while it works behind others. */
export interface AtWork {
  readonly title?: string;
  readonly text?: string;
}

/**
 * Keeps an Android app's process while it is behind others, so its Bluetooth links stay. Begun
 * while the app is in front, because the system allows it only then. An iPhone wakes the app for
 * its Bluetooth by itself, and an app that was built without it goes on without: both do nothing.
 *
 * @returns how to end it.
 */
export const stayAtWork = ({ title, text }: AtWork = {}): (() => void) => {
  const native = phoneModule();
  if (native?.serviceStart(title ?? null, text ?? null) !== true) return () => undefined;
  return () => native.serviceStop();
};
