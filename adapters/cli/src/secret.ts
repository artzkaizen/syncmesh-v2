import {
  SECRET_VARIABLE,
  environment,
  makeSecret,
  replaceSecret,
} from "@syncmesh/procedures/internal";
import { Temporal } from "@syncmesh/temporal";
import { createInterface } from "node:readline/promises";

import type { Flags } from "./options.js";
import type { Ask, CliParts } from "./parts.js";

import { Misused } from "./options.js";

/** How long what the old key signed is believed beside the new one: one lifetime of access. */
const OVERLAP = Temporal.Duration.from({ hours: 24 * 7 });

const fromTerminal: Ask = async (question) => {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await terminal.question(question);
  } finally {
    terminal.close();
  }
};

const KEEP =
  "Keep it where the server's environment is kept, and nowhere else: whoever has it is the server.";

const made = (): string => {
  const { secret, words } = makeSecret();
  return `${SECRET_VARIABLE}=${secret}

${KEEP}

These 24 words replace the key if it is lost or stolen. They are shown once and kept nowhere:
write them down, and keep them away from the server.

${words}`;
};

/** A time an operator typed, as the instant it is. */
export const readTime = (given: string, flag: string): Temporal.Instant => {
  try {
    return Temporal.Instant.from(given);
  } catch {
    throw new Misused(`--${flag} takes a time as in 2026-12-01T09:00Z, and "${given}" is not one`);
  }
};

const rotate = async (flags: Flags, ask: Ask): Promise<string> => {
  const held = environment()[SECRET_VARIABLE];
  if (held === undefined || held === "")
    throw new Misused(`which secret? Set ${SECRET_VARIABLE} to the one the server runs with`);
  if (flags.since !== undefined && flags.stolen !== true)
    throw new Misused("--since says since when a stolen key was used: pass --stolen with it");
  const words = await ask("The 24 words: ");
  const next = replaceSecret(held, words, {
    stolen: flags.stolen === true,
    since: flags.since === undefined ? undefined : readTime(flags.since, "since"),
    now: Temporal.Now.instant(),
    overlap: OVERLAP,
  });
  if (next.isErr()) throw new Misused(next.error.message);
  const then =
    flags.stolen === true
      ? "Restart every process with it now. What the old key signed is believed no longer by any device that hears."
      : "Restart the server with it when it suits. What the old key signed is believed for seven more days.";
  return `${SECRET_VARIABLE}=${next.value}

${then} The words stay the same.`;
};

/** `bunx syncmesh secret`: makes a server's secret, or replaces the key in one. */
export async function secret(
  words: readonly string[],
  flags: Flags,
  { ask = fromTerminal }: CliParts,
): Promise<string> {
  const [verb = "make"] = words;
  if (verb === "make") return made();
  if (verb === "rotate") return rotate(flags, ask);
  if (verb === "reset")
    return `${made()}

No device can check this key by the one before it. Each one that connects reads "keys-changed",
and takes the new key only when its app calls client.auth.acceptKeys().`;
  throw new Misused(`secret ${verb}: it makes one, or takes rotate or reset`);
}
