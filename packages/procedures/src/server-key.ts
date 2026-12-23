import type { Logger } from "@syncmesh/engine";
import type { SqlDriver } from "@syncmesh/storage";
import type { Identity } from "@syncmesh/wire";

import { createPlaintextVault, deviceIdentity } from "@syncmesh/client";
import { panic } from "@syncmesh/result";

import type { ServerSecret } from "./keys/secret.js";

import { readSecret } from "./keys/secret.js";

/** The environment variable a server reads its signing key from when `secret` is not passed. */
export const SECRET_VARIABLE = "SYNCMESH_SECRET";

/**
 * What the process was started with, on a runtime that has such a thing. Read through
 * `globalThis` because this package runs where there is no `process` at all.
 */
export const environment = (): Readonly<Record<string, string | undefined>> => {
  // SAFETY: `process.env` where the runtime has one, which is a record of strings; nothing where it has none
  const runtime = globalThis as {
    readonly process?: { readonly env?: Readonly<Record<string, string | undefined>> };
  };
  return runtime.process?.env ?? {};
};

/** Whether this process says it is a production one. */
export const inProduction = (): boolean => environment()["NODE_ENV"] === "production";

export interface ServerKeyOptions {
  /** `createServer`'s `secret`: what `bunx syncmesh secret` prints, or 32 bytes as hex. Absent, {@link SECRET_VARIABLE} is read. */
  readonly secret?: string | undefined;
  /** The server's database, where a development key is made and kept. */
  readonly driver?: SqlDriver | undefined;
  readonly log: Logger;
}

/**
 * The signing key an operator gave, from `secret` or from `SYNCMESH_SECRET`; `undefined` where
 * neither says one.
 *
 * @throws Where what was given is not 32 bytes as hex.
 */
export const configuredSecret = (given: string | undefined): ServerSecret | undefined => {
  // as an operator pastes it: either case, and whatever white space a file or a shell left around it
  const secret = (given ?? environment()[SECRET_VARIABLE])?.trim();
  if (secret === undefined || secret === "") return undefined;
  // the sentence carries the length alone, and no cause: a cause is printed, and this one is about a key
  return (
    readSecret(secret) ??
    panic(
      `${SECRET_VARIABLE} must be what \`bunx syncmesh secret\` prints, or 32 bytes as 64 hexadecimal characters, and what was given is ${secret.length} characters that are neither`,
    )
  );
};

/** The key alone, for what signs with the same one and has no database to keep the rest in. */
export const configuredKey = (given: string | undefined): Identity | undefined =>
  configuredSecret(given)?.signing;

/**
 * The key a server signs access and its own writes with.
 *
 * From `secret`, or from `SYNCMESH_SECRET`. With neither, a development server makes one at its
 * first start and keeps it in its database; a production server refuses to start, because a
 * copy of that database would carry the key.
 */
export async function resolveServerKey(options: ServerKeyOptions): Promise<Identity> {
  const given = configuredKey(options.secret);
  if (given !== undefined) return given;
  if (inProduction())
    panic(
      `this server has no signing key: set ${SECRET_VARIABLE} (32 bytes as hex). In production the key comes from outside the database, so a copy of the database is not a copy of the key`,
    );
  const { driver } = options;
  if (driver === undefined)
    return panic(
      `this server has no signing key and no database to keep one in: set ${SECRET_VARIABLE}, or pass \`secret\``,
    );
  const minted = await deviceIdentity(driver, {
    vault: createPlaintextVault(),
    onNotice: (message) => options.log.warn("mesh.notice", message),
  });
  if (minted.isErr()) panic(minted.error.message, minted.error);
  options.log.warn(
    "auth.key",
    `this server keeps its signing key in its own database, which is for development: set ${SECRET_VARIABLE} before it serves anybody`,
  );
  return minted.value;
}
