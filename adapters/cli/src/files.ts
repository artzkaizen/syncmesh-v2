import type { Flags } from "./options.js";
import type { CliParts } from "./parts.js";

import { reachServer } from "./look.js";
import { Misused } from "./options.js";

const MB = 1024 * 1024;

/**
 * `bunx syncmesh files move`: has the running server move the files it keeps from its database to
 * the store it was given, or back, while it goes on answering.
 */
export async function files(
  [verb, ...more]: readonly string[],
  flags: Flags,
  parts: CliParts,
): Promise<string> {
  const { to = "store" } = flags;
  if (verb !== "move" || more.length > 0) throw new Misused("the command is `files move`");
  if (to !== "store" && to !== "database")
    throw new Misused("files move --to store, or --to database");
  const moved = await reachServer(flags, parts).files.move(to);
  if (moved.isErr()) throw moved.error;
  if (flags.json === true) return JSON.stringify(moved.value, null, 2);
  const { files: count, bytes } = moved.value;
  const where = to === "store" ? "to the store" : "to the database";
  if (count === 0) return `Every file was there already: nothing moved ${where}.`;
  return `${String(count)} files, ${(bytes / MB).toFixed(1)} MB, moved ${where}.${
    to === "database"
      ? " The store still has its copies; remove `fileStore` before you empty it."
      : ""
  }`;
}
