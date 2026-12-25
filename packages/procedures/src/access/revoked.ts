import type { PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { SqlDriver } from "@syncmesh/storage";
import type { Temporal } from "@syncmesh/temporal";

import { keepDeviceValue, readDeviceValue } from "@syncmesh/client";
import { Result, TaggedError } from "@syncmesh/result";

const REVOKED = "access.revoked";

/**
 * The server's record of what it revoked could not be read, so nobody is taken for not revoked:
 * nothing is signed, no route is answered as a user and no connection is opened until it can.
 */
export class RevocationsUnread extends TaggedError("RevocationsUnread")<{
  message: string;
  // oxlint-disable-next-line anti-slop/no-unknown-type-aliases -- a cause is whatever the driver threw
  cause?: unknown;
}> {}

/**
 * A revocation was not written where the server keeps them. Access was ended for as long as
 * this process runs; a restart would sign that user, or that device, again.
 */
export class RevocationUnkept extends TaggedError("RevocationUnkept")<{
  message: string;
  // oxlint-disable-next-line anti-slop/no-unknown-type-aliases -- a cause is whatever the driver threw
  cause?: unknown;
}> {}

/** Where a server's revocations are kept across restarts: one text, read and written whole. */
export interface RevocationKeep {
  readonly read: () => Promise<ResultType<string | undefined, Error>>;
  readonly keep: (text: string) => Promise<ResultType<void, Error>>;
}

const NOWHERE =
  "this server's storage has no database, so it keeps no access across a restart and cannot keep a revocation either: give it `storage: sqlite({ driver })` or `postgres({ driver })`";

/**
 * Where revocations are kept: the database the server's grants are kept in. A server whose
 * storage has none remembers them only while it runs, and every `revoke` says so.
 */
export const openRevocationKeep = (driver: SqlDriver | undefined): RevocationKeep => {
  if (driver !== undefined)
    return {
      read: () => readDeviceValue(driver, REVOKED),
      keep: (text) => keepDeviceValue(driver, REVOKED, text),
    };
  return {
    read: () => Promise.resolve(Result.ok(undefined)),
    keep: () => Promise.resolve(Result.err(new Error(NOWHERE))),
  };
};

/* oxlint-disable anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- what the server kept is text it wrote itself, read back as untyped JSON and narrowed here */
const NOT_A_RECORD = "what is kept under it is not a record of revocations";

/** `<device>:<user>` or `:<user>` to when, as it was kept. Text that is not that is not a record. */
const parseRevoked = (text: string | undefined): ResultType<Map<string, string>, Error> =>
  Result.try({
    try: (): unknown => JSON.parse(text ?? "{}"),
    catch: (cause) => new Error(NOT_A_RECORD, { cause }),
  }).andThen((kept) => {
    if (typeof kept !== "object" || kept === null || Array.isArray(kept))
      return Result.err(new Error(NOT_A_RECORD));
    const entries = Object.entries(kept as Record<string, unknown>);
    return entries.every((entry): entry is [string, string] => typeof entry[1] === "string")
      ? Result.ok(new Map(entries))
      : Result.err(new Error(NOT_A_RECORD));
  });
/* oxlint-enable anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */

/**
 * What the app revoked (`server.access.revoke`): a user on every device, or one device for one
 * user. Kept apart from a membership that ended, and beside the server's grants: a re-issue lets
 * a device back in where a membership ended and came back, and never where it was revoked.
 *
 * A record that cannot be read answers an error, never "not revoked".
 */
export function rememberRevoked(keep: RevocationKeep) {
  // a device id is hex, so the first colon ends it whatever a user's id holds; no device at all
  // is the whole user
  const named = (device: PeerId | undefined, user: string): string => `${device ?? ""}:${user}`;
  let held: Map<string, string> | undefined;
  /** Revoked in this run and not yet read into `held`: never lost to a read that comes later. */
  const fresh = new Map<string, string>();

  /** The record, read once it can be: a read that failed is tried again by the next question. */
  const load = async (): Promise<ResultType<Map<string, string>, RevocationsUnread>> => {
    if (held !== undefined) return Result.ok(held);
    const read = await keep.read();
    const parsed = read.andThen(parseRevoked);
    if (parsed.isErr())
      return Result.err(
        new RevocationsUnread({
          message: `the server's record of what it revoked cannot be read: ${parsed.error.message}`,
          cause: parsed.error,
        }),
      );
    held = new Map([...parsed.value, ...fresh]);
    return Result.ok(held);
  };

  return {
    /** Whether this user was revoked on every device. */
    hasUser: async (user: string): Promise<ResultType<boolean, RevocationsUnread>> => {
      if (fresh.has(named(undefined, user))) return Result.ok(true);
      return (await load()).map((record) => record.has(named(undefined, user)));
    },
    /** Whether this device was revoked for this user, by name or with every device of theirs. */
    has: async (device: PeerId, user: string): Promise<ResultType<boolean, RevocationsUnread>> => {
      const keys = [named(device, user), named(undefined, user)];
      if (keys.some((key) => fresh.has(key))) return Result.ok(true);
      return (await load()).map((record) => keys.some((key) => record.has(key)));
    },
    /**
     * Records a revocation: of one device for a user, or with no device, of the user everywhere.
     * It holds in this run whatever comes back; an error says it was not kept for the next.
     */
    add: async (
      device: PeerId | undefined,
      user: string,
      at: Temporal.Instant,
    ): Promise<ResultType<void, RevocationsUnread | RevocationUnkept>> => {
      fresh.set(named(device, user), at.toString());
      const record = await load();
      if (record.isErr()) return Result.err(record.error);
      record.value.set(named(device, user), at.toString());
      const kept = await keep.keep(JSON.stringify(Object.fromEntries(record.value)));
      return kept.mapError(
        (cause) =>
          new RevocationUnkept({
            message: `the revocation could not be kept, and holds only while this server runs: ${cause.message}`,
            cause,
          }),
      );
    },
  };
}

export type Revoked = ReturnType<typeof rememberRevoked>;
