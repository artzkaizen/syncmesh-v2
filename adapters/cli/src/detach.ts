import { SECRET_VARIABLE, detachDatabase } from "@syncmesh/procedures/internal";

import type { Flags } from "./options.js";

import { Misused, openDatabase } from "./options.js";

/**
 * `bunx syncmesh detach`: makes a copy of a server's database another server's, for staging or for
 * a look at production's data. Its rows stay, and everything of the mesh it was copied from goes.
 */
export async function detach(_words: readonly string[], flags: Flags): Promise<string> {
  if (flags.yes !== true)
    throw new Misused(
      "This forgets every device, all access and all history in this database, and keeps the app's rows. Run it on a copy, with no server on it, and pass --yes",
    );
  const { driver, close } = await openDatabase(flags);
  try {
    const { secret, words, events, restrictions } = await detachDatabase(driver);
    const kept = restrictions === 0 ? "" : ` ${String(restrictions)} restriction(s) stay in force.`;
    return `This database is its own now: ${String(events)} writes of the mesh it was copied from are forgotten, and its rows are taken in again when the server starts.${kept}

${SECRET_VARIABLE}=${secret}

It starts with this secret and no other. These 24 words replace its key if that is lost or stolen:

${words}

Give it a fileStore of its own. In a bucket it shared with the server it was copied from, erasing a
file here would erase it there. What was in sealed partitions is not in the copy: no server reads it.`;
  } finally {
    await close();
  }
}
