import { declareRestored } from "@syncmesh/procedures/internal";

import type { Flags } from "./options.js";
import type { CliParts, Command } from "./parts.js";

import { reachServer } from "./look.js";
import { Misused, openDatabase } from "./options.js";
import { readTime } from "./secret.js";

type Steering = "release" | "pause" | "resume";

const SAID = {
  release: "is answered again from now on",
  pause: "is only listened to from now on; `syncmesh resume` ends that",
  resume: "is answered again from now on",
} satisfies Readonly<Record<Steering, string>>;

const steer = async (
  how: Steering,
  organization: string | undefined,
  flags: Flags,
  parts: CliParts,
): Promise<string> => {
  const done = await reachServer(flags, parts).recovery[how](organization);
  if (done.isErr()) throw done.error;
  return `${organization ?? "Every organization"} ${SAID[how]}.`;
};

/** `bunx syncmesh restored`: tells the next start that this database went back to a backup, or ends what followed. */
export async function restored(
  words: readonly string[],
  flags: Flags,
  parts: CliParts,
): Promise<string> {
  if (flags.release === true) return steer("release", words[0], flags, parts);
  const given = flags["backup-time"];
  if (given === undefined)
    throw new Misused("when is the backup from? Pass --backup-time, as in 2026-12-18T02:00Z");
  const time = readTime(given, "backup-time");
  const { driver, close } = await openDatabase(flags);
  try {
    await declareRestored(driver, time);
    return `Noted. Start the server: it writes under a new key, takes back from devices what they were sent after ${time.toString()}, and answers each organization once its devices are back, or a day later.`;
  } finally {
    await close();
  }
}

/** `bunx syncmesh pause`: has the server only listen to an organization, or to every one. */
export const pause: Command<Flags> = ([organization], flags, parts) =>
  steer("pause", organization, flags, parts);

/** `bunx syncmesh resume`: ends a pause. */
export const resume: Command<Flags> = ([organization], flags, parts) =>
  steer("resume", organization, flags, parts);
