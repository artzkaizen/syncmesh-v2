import type { SqlRow, SqlValue } from "@syncmesh/storage";

import { TaggedError } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

/**
 * Which process owns the sync data in one Postgres database, and the check every write of that
 * data makes (plan/decisions/D55.md).
 *
 * @module
 */

/**
 * How long Postgres keeps the owner's lock for a session it has heard nothing on, and how long
 * it keeps a write open that has gone quiet: a process that is paused, or whose machine is
 * gone, holds neither for longer.
 */
export const SILENT_AFTER = Temporal.Duration.from({ seconds: 10 });
const SILENT_MS = SILENT_AFTER.total("milliseconds");

/** Another run owns the database now: a write of this one was refused and changed nothing. */
export class RunEnded extends TaggedError("RunEnded")<{ message: string }> {}

export const createRunEnded = () =>
  new RunEnded({
    message: "another process runs sync on this database now, so this one's write was refused",
  });

/** The connection went while a write was being committed: whether Postgres took it is not known. */
export class UnsureCommit extends TaggedError("UnsureCommit")<{
  message: string;
  // oxlint-disable-next-line anti-slop/no-unknown-type-aliases -- a cause is whatever the driver threw
  cause?: unknown;
}> {}

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- the boundary with a client's own error, which is whatever its library throws */
/** A SQLSTATE Postgres answered with. The classes 08 and 57 are the connection's own end. */
const ANSWERED = /^(?!08|57)[0-9A-Z]{5}$/;

/**
 * A failed commit as {@link UnsureCommit}, or nothing where Postgres answered it with an error:
 * what it refused was not taken.
 */
export const unsureCommit = (cause: unknown): UnsureCommit | undefined => {
  const said =
    typeof cause === "object" && cause !== null
      ? ["code" in cause ? cause.code : undefined, "errno" in cause ? cause.errno : undefined]
      : [];
  if (said.some((state) => typeof state === "string" && ANSWERED.test(state))) return undefined;
  return new UnsureCommit({
    message:
      "the connection to the database went while a write was being committed, so whether it was taken is not known",
    cause,
  });
};
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */

/** One run of the owner process: the id its writes are checked by. */
export interface OwnedRun {
  readonly id: string;
  /** Called when a write shows that what this run holds in memory can no longer be trusted. */
  readonly onEnded: (why: RunEnded | UnsureCommit) => void;
}

/** The owner as its row says it: the run, where it is reached, and the key its messages are under. */
export interface OwnerRow {
  readonly run: string;
  /** Where the other processes reach it; absent for one started with no `address`. */
  readonly address?: string;
  /** The key of this run alone, 32 bytes as hex, that every process of the server reads here. */
  readonly key: string;
}

const TABLE = "syncmesh.owner";

/**
 * Finds the run's own row and keeps it as it is to the end of the transaction: a new owner
 * writing its id waits for the write, and a write that comes after it finds no row. A
 * transaction that goes quiet is ended by Postgres, so a paused owner cannot hold a new one off.
 */
export const CHECK_RUN = `SELECT set_config('idle_in_transaction_session_timeout', '${String(SILENT_MS)}', true), set_config('syncmesh.run', run, true) FROM ${TABLE} WHERE run = $1 FOR SHARE`;

const LAYOUT = [
  "CREATE SCHEMA IF NOT EXISTS syncmesh",
  `CREATE TABLE IF NOT EXISTS ${TABLE} ("only" BOOLEAN PRIMARY KEY DEFAULT true CHECK ("only"), run TEXT NOT NULL, address TEXT, key TEXT NOT NULL, since TIMESTAMPTZ NOT NULL DEFAULT now())`,
];
const TAKE = `INSERT INTO ${TABLE} (run, address, key) VALUES ($1, $2, $3) ON CONFLICT ("only") DO UPDATE SET run = EXCLUDED.run, address = EXCLUDED.address, key = EXCLUDED.key, since = now()`;
const READ = `SELECT run, address, key FROM ${TABLE}`;

// the lock's two halves, "sync" and "mesh" as text: an advisory lock is per database
const LOCK = "1937337955, 1835365224";
const TRY_LOCK = `SELECT pg_try_advisory_lock(${LOCK})`;
const UNLOCK = `SELECT pg_advisory_unlock(${LOCK})`;
/** The backend that answers, and whether it is the one that holds the lock. */
const HOLDS = `SELECT pg_backend_pid(), EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid() AND classid = 1937337955 AND objid = 1835365224 AND database = (SELECT oid FROM pg_database WHERE datname = current_database()))`;
const QUIET = "idle_session_timeout";
const HAS_QUIET = "SELECT current_setting('server_version_num')::int >= 140000";

/** One statement on one connection. */
export type AskOne = (sql: string, params?: readonly SqlValue[]) => Promise<readonly SqlRow[]>;

/** One connection of a client, held until it is given back. */
export interface HeldConnection {
  readonly ask: AskOne;
  readonly release: () => Promise<void>;
}

/** The lock that says which process runs sync, on a connection held for nothing else. */
export interface OwnerSession {
  /**
   * Takes the lock when it is free, and writes this run beside it. From then on no write of an
   * earlier run can land: one under way is waited for, and one that comes later is refused.
   */
  readonly take: (me: OwnerRow) => Promise<boolean>;
  /** The owner's row, when there has been an owner. */
  readonly read: () => Promise<OwnerRow | undefined>;
  /** Whether this connection still holds the lock. */
  readonly holds: () => Promise<boolean>;
  /** Whether Postgres ends a session it hears nothing on; one before version 14 does not. */
  readonly endsSilent: boolean;
  /** Lets the lock go and gives the connection back. */
  readonly release: () => Promise<void>;
}

const ownerRow = ([run, address, key]: SqlRow): OwnerRow => ({
  run: String(run),
  key: String(key),
  ...(address !== null && address !== undefined && { address: String(address) }),
});

/** Prepares a held connection to take the lock, and to lose it if this process goes silent. */
export async function openOwnerSession(held: HeldConnection): Promise<OwnerSession> {
  const { ask } = held;
  const [version] = await ask(HAS_QUIET);
  const endsSilent = version?.[0] === true;
  if (endsSilent) await ask(`SELECT set_config('${QUIET}', '${String(SILENT_MS)}', false)`);
  let made = false;
  const read = async (): Promise<OwnerRow | undefined> => {
    // a database no server has owned yet has no such table; once there, it stays
    made ||= (await ask(`SELECT to_regclass('${TABLE}') IS NOT NULL`))[0]?.[0] === true;
    if (!made) return undefined;
    const [row] = await ask(READ);
    return row === undefined ? undefined : ownerRow(row);
  };
  return {
    read,
    endsSilent,
    take: async (me) => {
      const [taken] = await ask(TRY_LOCK);
      if (taken?.[0] !== true) return false;
      for (const statement of LAYOUT) await ask(statement);
      await ask(TAKE, [me.run, me.address ?? null, me.key]);
      return true;
    },
    holds: async () => (await ask(HOLDS))[0]?.[1] === true,
    release: async () => {
      await ask(UNLOCK);
      if (endsSilent) await ask(`RESET ${QUIET}`);
      await held.release();
    },
  };
}

/**
 * Whether a connection is one of a transaction pooler's, on which a lock cannot hold: a pooler
 * gives the next statement whichever backend is free. While another connection keeps the
 * backend it was given, this one is asked again which backend answers it.
 *
 * @param held The connection the lock would be on.
 * @param within Runs a body in a transaction on another connection to the same database.
 */
export async function answersFromPooler(
  held: AskOne,
  within: <T>(fn: (tx: AskOne) => Promise<T>) => Promise<T>,
): Promise<boolean> {
  const backend = async (ask: AskOne): Promise<string> =>
    String((await ask("SELECT pg_backend_pid()"))[0]?.[0]);
  for (let round = 0; round < 3; round += 1) {
    const before = await backend(held);
    const moved = await within(async (tx) => {
      const other = await backend(tx);
      return other === before || (await backend(held)) !== before;
    });
    if (moved) return true;
  }
  return false;
}
