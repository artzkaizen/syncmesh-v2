import type { PeerId } from "@syncmesh/kernel";
import type { Temporal } from "@syncmesh/temporal";

import { Result } from "@syncmesh/result";

import type { DeviceMemory } from "../install-memory.js";

const REVOKED = "access.revoked";

/* oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- what the server kept is text it wrote itself, read back as untyped JSON and narrowed here */
/** `<device>:<user>` to when, as it was kept; nothing for anything that is not that. */
const parseRevoked = (text: string | undefined): Map<string, string> =>
  Result.try({
    try: () =>
      new Map(
        Object.entries(JSON.parse(text ?? "{}") as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      ),
    catch: () => new Map<string, string>(),
  }).unwrapOr(new Map<string, string>());
/* oxlint-enable anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */

/**
 * The devices the app revoked (`server.access.revoke`), each with the user it was revoked for.
 * Kept apart from a membership that ended, and beside the server's key: a re-issue lets a device
 * back in where a membership ended and came back, and never where it was revoked.
 */
export function rememberRevoked(memory: DeviceMemory) {
  // a device id is hex, so the first colon ends it whatever a user's id holds
  const named = (device: PeerId, user: string): string => `${device}:${user}`;
  let held = new Map<string, string>();
  const loaded = memory.read(REVOKED).then((text) => {
    held = new Map([...parseRevoked(text), ...held]);
  });
  return {
    /** Whether this device was revoked for this user. */
    has: async (device: PeerId, user: string): Promise<boolean> => {
      await loaded;
      return held.has(named(device, user));
    },
    add: async (device: PeerId, user: string, at: Temporal.Instant): Promise<void> => {
      await loaded;
      held.set(named(device, user), at.toString());
      await memory.keep(REVOKED, JSON.stringify(Object.fromEntries(held)));
    },
  };
}
