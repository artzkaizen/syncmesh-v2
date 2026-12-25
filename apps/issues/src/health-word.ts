import type { ClientStatus } from "syncmesh";

export type HealthWord = "Syncing…" | "Offline" | "Update the app" | "Needs attention";

/** The client's status as the one word a header has room for; nothing while there is nothing to say. */
const WORDS = {
  "catching-up": "Syncing…",
  offline: "Offline",
  "update-needed": "Update the app",
  blocked: "Needs attention",
  "keys-changed": "Needs attention",
} satisfies Partial<Record<ClientStatus["state"], HealthWord>>;

const words = new Map<string, HealthWord>(Object.entries(WORDS));

export const healthWord = ({ state }: Pick<ClientStatus, "state">): HealthWord | undefined =>
  words.get(state);
