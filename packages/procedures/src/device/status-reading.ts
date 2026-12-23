import type { MeshHealth } from "@syncmesh/client";

import type { AccessReading } from "./access.js";

/**
 * Whether this device is up to date, and why not: one word and one sentence.
 *
 * `fork` and `group-moved` are in the list of plan/api-redesign.md 15.16 and nothing reports
 * them yet. `keys-changed` is reported, and nothing accepts the new keys yet. `update-needed` is
 * read when the server refuses this build's protocol version and speaks only newer ones.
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
  "update-needed": {
    state: "update-needed",
    message:
      "The server speaks a newer version of the sync protocol than this build. Reads and writes go on here; update the app to sync them.",
  },
} as const satisfies Readonly<Record<string, ClientStatus>>;

/** What the server's answer about this device says, where it says more than the connection does. */
const ACCESS = {
  "signed-out": READINGS["signed-out"],
  withdrawn: {
    state: "signed-out",
    message: "The server ended this device's access, so it syncs nothing.",
  },
  "keys-changed": {
    state: "keys-changed",
    // nothing accepts a new key yet. A development server whose database was reset makes itself
    // one, and for that case alone there is a way out, so the sentence says exactly what it is
    message:
      "The server signs with another key than the one this device recorded, so it takes nothing from it. If this is a development server whose database was reset, that is the new key it made itself: clear this site's data in the browser, or delete the file this device's copy is kept in, and reload. Otherwise nothing here can take a new key yet.",
  },
} as const satisfies Partial<Record<AccessReading["state"], ClientStatus>>;

/**
 * Somebody is signed in, and this copy is not theirs. A device that keeps a copy per person opens
 * theirs next; one that keeps a single copy stays here.
 */
const SOMEBODY_ELSE = {
  state: "signed-out",
  message:
    "Somebody is signed in whose copy this is not. A copy and its key are one person's, so nothing in this one is signed or synced as them.",
} as const satisfies ClientStatus;

/** The copy is open, and the server has not yet said who this device is. */
const ASKING = {
  state: "opening",
  message: "This device's copy is open; it is asking the server who is signed in.",
} as const satisfies ClientStatus;

/** Signed in, and a member of nothing yet: there is no connection to be behind on. */
const NOTHING_TO_SYNC = {
  state: "up-to-date",
  message: "Signed in, with access to nothing that syncs yet.",
} as const satisfies ClientStatus;

const STATES = {
  opening: "opening",
  "blocked-recovery": "blocked",
  offline: "offline",
  "catching-up": "catching-up",
  "local-ready": "up-to-date",
} as const satisfies Readonly<Record<MeshHealth, keyof typeof READINGS>>;

/** What the keeper of access says of an open copy, where it says more than the connection does. */
const accessStatus = (access: AccessReading): ClientStatus | undefined => {
  // the copy is open and the server has not been heard yet: not signed out, and not offline
  if (access.state === "unasked") return ASKING;
  if (access.state === "signed-out" && access.user !== undefined) return SOMEBODY_ELSE;
  if (access.state === "signed-out" || access.state === "withdrawn") return ACCESS[access.state];
  if (access.state === "keys-changed") return ACCESS["keys-changed"];
  if (access.state === "signed-in" && access.partitions === 0) return NOTHING_TO_SYNC;
  return undefined;
};

/** A copy that is not open yet: with what it waits on, where that is known. */
const unopened = (waitingOn: string | undefined): ClientStatus =>
  waitingOn === undefined ? READINGS.opening : { state: "opening", message: waitingOn };

/** Said beside a connection that carries, where it is not the usual one. */
const OVER_HTTP =
  "It runs over an HTTP stream, because a WebSocket could not be opened from here; that is slower.";

/** What the engine's health and the session say together, in the client's words. */
export const clientStatus = (...said: Parameters<typeof readStatus>): ClientStatus => {
  const status = readStatus(...said);
  const carries = status.state === "catching-up" || status.state === "up-to-date";
  if (!carries || said[1].access?.over !== "stream" || status === NOTHING_TO_SYNC) return status;
  return { state: status.state, message: `${status.message} ${OVER_HTTP}` };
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
): ClientStatus => {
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
