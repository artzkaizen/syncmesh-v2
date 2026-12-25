import type { Unsubscribe } from "@syncmesh/engine";

import { createHub } from "@syncmesh/engine";

/** What matters more to whoever uses the app: that things are quick, or that the battery lasts. */
export type Battery = "save" | "balanced" | "fast";

/** What the phone says of itself. */
export interface PhoneState {
  readonly charging: boolean;
  /** The owner switched the phone's own battery saver on. */
  readonly saver: boolean;
  /** The app is open in front of its user. */
  readonly inFront: boolean;
}
export interface Phone {
  readonly get: () => PhoneState;
  readonly subscribe: (listener: () => void) => Unsubscribe;
}

/** Of a device that says nothing of its battery: a computer, or a browser. */
export const PLUGGED_IN: PhoneState = { charging: true, saver: false, inFront: true };

/** `client.battery`: what the app, or its user, would rather have. */
export interface BatterySetting {
  readonly get: () => Battery;
  readonly set: (to: Battery) => void;
  readonly subscribe: (listener: () => void) => Unsubscribe;
}
export const createBattery = (first: Battery = "balanced"): BatterySetting => {
  const changed = createHub<void>();
  let now = first;
  return {
    get: () => now,
    set: (to) => {
      now = to;
      changed.emit();
    },
    subscribe: changed.subscribe,
  };
};

export interface Taste {
  /** How long a search goes on that has a reason. */
  readonly lookMs: number;
  /** A radio is switched on where waiting without it takes this many times what that takes. */
  readonly worth: number;
  /** How long it stays on after the last of what it was switched on for. */
  readonly holdMs: number;
}
export const TASTE = {
  save: { lookMs: 5000, worth: 6, holdMs: 3000 },
  balanced: { lookMs: 10_000, worth: 2, holdMs: 10_000 },
  fast: { lookMs: 20_000, worth: 1, holdMs: 60_000 },
} satisfies Record<Battery, Taste>;
