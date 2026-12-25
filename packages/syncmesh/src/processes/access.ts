import type { ServerAccess } from "@syncmesh/procedures";

import { Result } from "@syncmesh/result";

import type { Ask } from "./asking.js";
import type { AccessChange } from "./messages.js";

/**
 * `server.access` in any process, and the re-check an auth adapter asks for: made where sync
 * runs, whichever process heard of the change.
 */
export const passedAccess = (ask: Ask) => {
  // doing any of the three twice does what doing it once did
  const change = (asked: AccessChange): Promise<Error | undefined> =>
    ask("access", asked, { safe: true });
  const access = {
    refresh: async (user) => {
      await change({ change: "refresh", user, device: undefined });
    },
    revoke: async (user, only = {}) => {
      const ended = await Result.tryPromise({
        try: () => change({ change: "revoke", user, device: only.device }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      const error = ended.isErr() ? ended.error : ended.value;
      return error === undefined ? Result.ok(undefined) : Result.err(error);
    },
  } satisfies ServerAccess;
  const recheck = async (user: string): Promise<void> => {
    await change({ change: "recheck", user, device: undefined });
  };
  return { access, recheck };
};
