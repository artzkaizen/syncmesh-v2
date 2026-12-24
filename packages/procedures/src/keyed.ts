import type { Trust } from "@syncmesh/client";
import type { Logger } from "@syncmesh/engine";
import type { SqlDriver } from "@syncmesh/storage";
import type { Temporal } from "@syncmesh/temporal";
import type { Identity } from "@syncmesh/wire";

import type { Signer } from "./keys/signer.js";

import { openSealedKeys } from "./keys/sealed-keys.js";
import { signingTrust } from "./server-auth.js";

/** A server's mesh options: with the one key it signs with settled, on a server given `auth`. */
export const keyed = async <O extends { readonly identity?: Identity; readonly trust?: Trust }>(
  options: O & { readonly storage?: { readonly driver?: SqlDriver } },
  found: {
    readonly secret: string | Signer | undefined;
    readonly log: Logger;
    readonly now: () => Temporal.Instant;
    /** Absent on a server that signs nothing by itself. */
    readonly auth: object | undefined;
    /** The kinds of partition the server does not read, whose content keys it makes and hands out. */
    readonly schema: { readonly sealedKinds: ReadonlySet<string> };
  },
) => {
  if (found.auth === undefined) return { options, keys: undefined, sealedKeys: undefined };
  const { identity, trust } = options;
  const driver = options.storage?.driver;
  const { keys, sealing, ...signed } = await signingTrust({
    identity,
    trust,
    driver,
    secret: found.secret,
    now: found.now,
    log: found.log,
  });
  const sealedKeys = await openSealedKeys({
    kinds: trust?.partitionKeys === undefined ? found.schema.sealedKinds : new Set(),
    sealing,
    driver,
    self: signed.identity.peerId,
    log: found.log,
  });
  const settled = { ...options, ...signed };
  if (sealedKeys === undefined) return { options: settled, keys, sealedKeys };
  return {
    options: {
      ...settled,
      trust: { ...signed.trust, partitionKeys: sealedKeys, lent: sealedKeys.lent },
    },
    keys,
    sealedKeys,
  };
};
