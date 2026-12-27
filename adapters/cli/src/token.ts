import { Temporal } from "@syncmesh/temporal";

import type { Flags } from "./options.js";
import type { CliParts } from "./parts.js";

import { Misused, openDatabase } from "./options.js";

const chosen = (known: readonly string[], given: readonly string[]): readonly string[] => {
  const odd = given.find((each) => !known.includes(each));
  if (given.length === 0 || odd !== undefined)
    throw new Misused(
      `what is the token for? Pass --allow with one or more of: ${known.join(", ")}`,
    );
  return known.filter((purpose) => given.includes(purpose));
};

/** `bunx syncmesh token`: makes one for a script, lists them, or takes one back. */
export async function token(
  words: readonly string[],
  flags: Flags,
  { openTokens, purposes }: CliParts,
): Promise<string> {
  const [verb = "make", id] = words;
  const { driver, close } = await openDatabase(flags);
  try {
    const tokens = openTokens(driver);
    if (verb === "list") {
      const held = await tokens.list();
      if (flags.json === true) return JSON.stringify(held, null, 2);
      return held.length === 0
        ? "No tokens."
        : held.map((t) => `${t.id}  ${t.name}  ${t.allows.join(",")}  ${t.createdAt}`).join("\n");
    }
    if (verb === "revoke") {
      if (id === undefined) throw new Misused("which one? Pass the id `syncmesh token list` shows");
      return (await tokens.revoke(id)) ? `Token ${id} is taken back.` : `There is no token ${id}.`;
    }
    if (verb !== "make") throw new Misused(`token ${verb}: it makes one, or takes list or revoke`);
    const allows = chosen(purposes, flags.allow ?? []);
    const made = await tokens.make(
      flags.name ?? "script",
      allows,
      Temporal.Now.instant().toString(),
    );
    if (flags.json === true) return JSON.stringify(made);
    return `SYNCMESH_TOKEN=${made.token}\n\nIt may ask for: ${allows.join(", ")}. It is shown once and kept only as a hash.\nTake it back with: bunx syncmesh token revoke ${made.id}`;
  } finally {
    await close();
  }
}
