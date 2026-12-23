import type { Trust } from "@syncmesh/client";
import type { Logger } from "@syncmesh/engine";
import type { SqlDriver } from "@syncmesh/storage";
import type { Identity } from "@syncmesh/wire";

import { signingTrust } from "./server-auth.js";

/** A server's mesh options: with the one key it signs with settled, on a server given `auth`. */
export const keyed = async <O extends { readonly identity?: Identity; readonly trust?: Trust }>(
  options: O & { readonly storage?: { readonly driver?: SqlDriver } },
  found: { readonly secret: string | undefined; readonly log: Logger; readonly signs: boolean },
) => {
  if (!found.signs) return options;
  const { identity, trust } = options;
  const driver = options.storage?.driver;
  const signed = await signingTrust({
    identity,
    trust,
    driver,
    secret: found.secret,
    log: found.log,
  });
  return { ...options, ...signed };
};
