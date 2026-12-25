import type { MeshHealth } from "@syncmesh/client";

import type { AccessReading } from "./access.js";

/**
 * Whether this device is up to date, and why not: one word and one sentence.
 *
 * `fork` is in the list of plan/api-redesign.md 15.16 and nothing reports it yet. `client.auth.acceptKeys()` is what `keys-changed` waits for. `update-needed` is read when the server refuses this build's protocol version and speaks only newer ones.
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
  /** How many files put on this device no other one has yet, though a row names them. */
  readonly filesOnlyHere: number;
}

/** A state and its sentence, before anything is said of files. */
type Said = Pick<ClientStatus, "state" | "message">;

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
  "update-needed": {
    state: "update-needed",
    message:
      "The server speaks a newer version of the sync protocol than this build. Reads and writes go on here; update the app to sync them.",
  },
} as const satisfies Readonly<Record<string, Said>>;

/** What the server's answer about this device says, where it says more than the connection does. */
const ACCESS = {
  "signed-out": READINGS["signed-out"],
  withdrawn: {
    state: "signed-out",
    message: "The server ended this device's access, so it syncs nothing.",
  },
  "keys-changed": {
    state: "keys-changed",
    message:
      "The server signs with another key than the one this device recorded, and nobody this device trusts has vouched for the new one, so it takes nothing from it. If you know the server's key was replaced, `client.auth.acceptKeys()` believes the new one.",
  },
} as const satisfies Partial<Record<AccessReading["state"], Said>>;

/**
 * Somebody is signed in, and this copy is not theirs. A device that keeps a copy per person opens
 * theirs next; one that keeps a single copy stays here.
 */
const SOMEBODY_ELSE = {
  state: "signed-out",
  message:
    "Somebody is signed in whose copy this is not. A copy and its key are one person's, so nothing in this one is signed or synced as them.",
} as const satisfies Said;

/** The copy is open, and the server has not yet said who this device is. */
const ASKING = {
  state: "opening",
  message: "This device's copy is open; it is asking the server who is signed in.",
} as const satisfies Said;

/** The keys this device believes were replaced, as it was told by a word it can check: its copy opens again under them. */
const REOPENING = {
  state: "opening",
  message:
    "The keys this device believes were replaced, and its copy is opening again under the new ones.",
} as const satisfies Said;

/** Signed in, and a member of nothing yet: there is no connection to be behind on. */
const NOTHING_TO_SYNC = {
  state: "up-to-date",
  message: "Signed in, with access to nothing that syncs yet.",
} as const satisfies Said;

const STATES = {
  opening: "opening",
  "blocked-recovery": "blocked",
  offline: "offline",
  "catching-up": "catching-up",
  "local-ready": "up-to-date",
} as const satisfies Readonly<Record<MeshHealth, keyof typeof READINGS>>;

/** What the keeper of access says of an open copy, where it says more than the connection does. */
const accessStatus = (access: AccessReading): Said | undefined => {
  if (access.reopen === true) return REOPENING;
  if (access.said !== undefined) return access.said;
  // the copy is open and the server has not been heard yet: not signed out, and not offline
  if (access.state === "unasked") return ASKING;
  if (access.state === "signed-out" && access.user !== undefined) return SOMEBODY_ELSE;
  if (access.state === "signed-out" || access.state === "withdrawn") return ACCESS[access.state];
  if (access.state === "keys-changed") return ACCESS["keys-changed"];
  if (access.state === "signed-in" && access.partitions === 0) return NOTHING_TO_SYNC;
  return undefined;
};

/** A copy that is not open yet: with what it waits on, where that is known. */
const unopened = (waitingOn: string | undefined): Said =>
  waitingOn === undefined ? READINGS.opening : { state: "opening", message: waitingOn };

/** Said beside a connection that carries, where it is not the usual one. */
const OVER_HTTP =
  "It runs over an HTTP stream, because a WebSocket could not be opened from here; that is slower.";

/** What the engine's health and the session say together, in the client's words. */
const connectionStatus = (...said: Parameters<typeof readStatus>): Said => {
  const status = readStatus(...said);
  const carries = status.state === "catching-up" || status.state === "up-to-date";
  if (!carries || said[1].access?.over !== "stream" || status === NOTHING_TO_SYNC) return status;
  return { state: status.state, message: `${status.message} ${OVER_HTTP}` };
};

/** A warning before a sign-out, or before the browser's data is cleared. */
const onlyHere = (count: number): string =>
  count === 0
    ? ""
    : ` ${count === 1 ? "One file" : `${count} files`} put here ${count === 1 ? "is" : "are"} on no other device yet.`;

/** How the client stands, with the files that would be lost with it. */
export const clientStatus = (
  health: MeshHealth | undefined,
  facts: Parameters<typeof readStatus>[1] & { readonly filesOnlyHere?: number },
): ClientStatus => {
  const { state, message } = connectionStatus(health, facts);
  const { filesOnlyHere = 0 } = facts;
  return { state, message: `${message}${onlyHere(filesOnlyHere)}`, filesOnlyHere };
};

const readStatus = (
  health: MeshHealth | undefined,
  facts: {
    readonly signedIn: boolean;
    readonly expectsServer: boolean;
    readonly refused?: Error | undefined;
    /** What the copy is waiting on while it is not open, where that is known. */
    readonly waitingOn?: string | undefined;
    /** What the device's own keeper of access says, on a client that keeps its access itself. */
    readonly access?: AccessReading | undefined;
    /** A connection was refused for this build's protocol version by a server that speaks newer ones. */
    readonly outdated?: boolean | undefined;
  },
): Said => {
  if (facts.refused !== undefined)
    return {
      state: "blocked",
      message: `This device's copy could not open: ${facts.refused.message}`,
    };
  if (health === undefined || health === "opening") return unopened(facts.waitingOn);
  // no connection will carry until the build changes: said before anything a connection says
  if (facts.outdated === true) return READINGS["update-needed"];
  if (health === "blocked-recovery") return READINGS.blocked;
  const { access } = facts;
  if (access !== undefined && access.state !== "absent")
    return accessStatus(access) ?? READINGS[STATES[health]];
  // a server that refuses a device nobody is signed in on is not a dead network
  if (facts.expectsServer && !facts.signedIn) return READINGS["signed-out"];
  return READINGS[STATES[health]];
};
