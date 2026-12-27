import type { Logger } from "@syncmesh/engine";
import type { SqlDriver } from "@syncmesh/storage";

import { panic } from "@syncmesh/result";

import type { PostgresSessions, Whereabouts } from "../database.js";
import type { OwnerLock } from "./tenure.js";

import { StartRefused } from "./turn.js";

const POOLED =
  "`database` goes through a transaction pooler, on which the lock that says which process runs sync cannot hold: a pooler gives each statement whichever connection is free. Pass `connection`, a direct URL to the same database, for the lock; everything else may go on through the pooler";
const POOLED_CONNECTION =
  "`connection` goes through a transaction pooler, on which the lock that says which process runs sync cannot hold. Give it the database's own address, not the pooler's";
const ONE_CONNECTION =
  "`database` has a pool of one connection, and the lock that says which process runs sync keeps one for itself. Let the pool have two or more, or pass `connection`, a direct URL to the same database, for the lock";
const OLD_POSTGRES =
  "this Postgres is older than version 14 and does not end a connection that has gone quiet: a process that is paused, or whose machine is gone, keeps the lock until the network gives its connection up";
const ELSEWHERE =
  "`connection` names another database than `database`: the lock and the data it guards have to be in one";

export interface LockGiven {
  /** Whether the lock is on a connection the app named with `connection`. */
  readonly connection: boolean;
  /** The server's own connection to its data, to see that the two are one database. */
  readonly data: SqlDriver;
  readonly log: Logger;
}

/**
 * The lock of a server on Postgres: an advisory lock of the database, on a connection held for
 * nothing else, so it goes the moment the process does. Postgres also ends that connection when
 * it hears nothing on it, which is how a paused process loses it.
 */
export async function postgresLock(
  sessions: PostgresSessions,
  given: LockGiven,
): Promise<OwnerLock> {
  const { answersFromPooler, openOwnerSession } = await import("@syncmesh/postgres");
  if (sessions.max === 1) throw new StartRefused({ message: ONE_CONNECTION });
  const held = await sessions.hold();
  if (await answersFromPooler(held.ask, sessions.within)) {
    await held.release();
    throw new StartRefused({ message: given.connection ? POOLED_CONNECTION : POOLED });
  }
  const session = await openOwnerSession(held);
  if (!session.endsSilent) given.log.warn("server.owner", OLD_POSTGRES);
  return {
    ...session,
    take: async (me) => {
      const taken = await session.take(me);
      if (!taken || !given.connection) return taken;
      const seen = await given.data
        .all("SELECT 1 FROM syncmesh.owner WHERE run = $1", [me.run])
        .catch(() => []);
      if (seen.length === 0) throw new StartRefused({ message: ELSEWHERE });
      return taken;
    },
  };
}

const ONE_FILE =
  "another process already runs sync on this SQLite file. A file is one process's: `address` does not change that. Stop the other process, or move to Postgres, where several processes share one database";

/**
 * The lock of a server on SQLite: an exclusive hold on a `.lock` file beside the database, which
 * the operating system lets go when the process ends and never before. So a second process on
 * the file cannot start, and no write needs to ask whose turn it is.
 *
 * A database in memory is nobody else's, and has no lock.
 */
export async function sqliteLock(file: string): Promise<OwnerLock> {
  const nobody = () => Promise.resolve(undefined);
  const free = { read: nobody, holds: () => Promise.resolve(true) };
  if (file === "" || file === ":memory:")
    return { ...free, take: () => Promise.resolve(true), release: () => Promise.resolve() };
  const { lockStore } = await import("@syncmesh/sqlite-bun");
  const lock = lockStore(file);
  if (lock.isErr()) throw new StartRefused({ message: ONE_FILE });
  return {
    ...free,
    take: () => Promise.resolve(true),
    release: () => Promise.resolve(lock.value.release()),
  };
}

/** Opens the lock on a server's database, once per connection it is held on. */
export const createLock = (where: Whereabouts, given: LockGiven) => (): Promise<OwnerLock> =>
  "file" in where ? sqliteLock(where.file) : postgresLock(where.postgres, given);

/** Whether `address` is one another process can be sent to; refused in a sentence when it is not. */
export const parseAddress = (address: string | undefined): string | undefined => {
  if (address === undefined) return undefined;
  if (!/^https?:\/\/[^/\s]+/.test(address))
    panic(
      `\`address\` is where the other server processes can reach this one, as a URL: "http://10.0.0.4:3000". "${address}" is not one`,
    );
  return address.replace(/\/+$/, "");
};
