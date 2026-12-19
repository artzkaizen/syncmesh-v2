import type { MeshHealth } from "@syncmesh/client";

/**
 * Whether this device is up to date, and why not: one word and one sentence.
 *
 * `update-needed`, `keys-changed`, `fork` and `group-moved` are in the list of
 * plan/api-redesign.md 15.16 and nothing reports them yet.
 */
export interface ClientStatus {
  readonly state:
    | "opening"
    | "signed-out"
    | "offline"
    | "catching-up"
    | "up-to-date"
    | "blocked"
    | "update-needed"
    | "keys-changed"
    | "fork"
    | "group-moved";
  readonly message: string;
}

const READINGS = {
  opening: { state: "opening", message: "This device's copy is opening." },
  "signed-out": {
    state: "signed-out",
    message: "Nobody is signed in on this device, so it syncs nothing.",
  },
  offline: {
    state: "offline",
    message: "Nothing this device connects over is carrying. Reads and writes go on.",
  },
  "catching-up": {
    state: "catching-up",
    message: "Connected, and still receiving what this device lacks.",
  },
  "up-to-date": {
    state: "up-to-date",
    message: "Connected, and every source has sent what it had.",
  },
  blocked: {
    state: "blocked",
    message: "Something this device received cannot be applied; client.recovery says what.",
  },
} as const satisfies Readonly<Record<string, ClientStatus>>;

const STATES = {
  opening: "opening",
  "blocked-recovery": "blocked",
  offline: "offline",
  "catching-up": "catching-up",
  "local-ready": "up-to-date",
} as const satisfies Readonly<Record<MeshHealth, keyof typeof READINGS>>;

/** What the engine's health and the session say together, in the client's words. */
export const clientStatus = (
  health: MeshHealth | undefined,
  facts: {
    readonly signedIn: boolean;
    readonly expectsServer: boolean;
    readonly refused?: Error | undefined;
  },
): ClientStatus => {
  if (facts.refused !== undefined)
    return {
      state: "blocked",
      message: `This device's copy could not open: ${facts.refused.message}`,
    };
  if (health === undefined || health === "opening") return READINGS.opening;
  if (health === "blocked-recovery") return READINGS.blocked;
  // a server that refuses a device nobody is signed in on is not a dead network
  if (facts.expectsServer && !facts.signedIn) return READINGS["signed-out"];
  return READINGS[STATES[health]];
};
