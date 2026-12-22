import type { PostgresDriver, SqlRow, SqlValue } from "@syncmesh/storage";

import type { OwnedRun, RunEnded } from "./owner.js";

import { CHECK_RUN, createRunEnded, unsureCommit } from "./owner.js";

/** How one client runs a statement on a connection of its pool, and opens a transaction on one. */
export interface PooledClient<Q> {
  /** Runs a statement on the pool, or on the connection a transaction holds. */
  readonly query: (on: Q, sql: string, params: readonly SqlValue[]) => Promise<readonly SqlRow[]>;
  /** Runs `fn` on one connection inside BEGIN/COMMIT. */
  readonly begin: <T>(fn: (tx: Q) => Promise<T>) => Promise<T>;
  readonly close: () => Promise<void>;
}

const READS = /^\s*(?:select|show|explain)\b/i;
const READS_WITH = /^\s*with\b(?![\s\S]*\b(?:insert|update|delete|merge|truncate)\b)/i;

/** Whether a statement only reads. One this cannot tell is taken for a write. */
const readsOnly = (sql: string): boolean => READS.test(sql) || READS_WITH.test(sql);

const SETS_UP = /^\s*set\s+transaction\b/i;

/** One open transaction, and the check its run made before its first write. */
interface Open<Q> {
  readonly tx: Q;
  checked: Promise<void> | undefined;
}

/**
 * A `SqlDriver` over a client with a pool. `transaction` runs its body on one connection, and a
 * `run` or `all` issued while one is open joins it.
 *
 * Given `run`, a transaction asks before its first write whether that run still owns the
 * database, and holds the answer to its end; a write made outside a transaction gets one of its
 * own to ask in. A write of a run that ended fails with `RunEnded` and changes nothing.
 */
export function pooledDriver<Q>(
  pool: Q,
  client: PooledClient<Q>,
  run: OwnedRun | undefined,
): PostgresDriver {
  let current: Open<Q> | undefined;
  let ended: RunEnded | undefined;
  const check = async (tx: Q, owned: OwnedRun): Promise<void> => {
    // a run that ended never begins again, so what is still queued behind it asks nothing more
    if (ended === undefined) {
      const [mine] = await client.query(tx, CHECK_RUN, [owned.id]);
      if (mine !== undefined) return;
      ended = createRunEnded();
      owned.onEnded(ended);
    }
    throw ended;
  };
  /** Whether a statement has to be made by a run that still owns the database. */
  const checks = (sql: string): boolean =>
    run !== undefined && !readsOnly(sql) && !SETS_UP.test(sql);
  /** Runs `fn` in one transaction, and says when a write's commit had no answer. */
  const transact = async <T>(fn: (open: Open<Q>) => Promise<T>): Promise<T> => {
    let ran: Open<Q> | undefined;
    try {
      return await client.begin(async (tx) => {
        const open = { tx, checked: undefined };
        const answer = await fn(open);
        ran = open;
        return answer;
      });
    } catch (cause) {
      // the body ran to its end, so what failed is the commit: it may have been taken
      const unsure = ran?.checked !== undefined ? unsureCommit(cause) : undefined;
      if (unsure !== undefined) run?.onEnded(unsure);
      throw cause;
    }
  };
  /** One statement on a connection of its own, so `current` is never moved under another's transaction. */
  const alone = (sql: string, params: readonly SqlValue[]): Promise<readonly SqlRow[]> => {
    if (run === undefined || !checks(sql)) return client.query(pool, sql, params);
    if (ended !== undefined) return Promise.reject(ended);
    return transact(async (open) => {
      await (open.checked ??= check(open.tx, run));
      return client.query(open.tx, sql, params);
    });
  };
  const ask = async (sql: string, params: readonly SqlValue[] = []): Promise<readonly SqlRow[]> => {
    const open = current;
    if (open === undefined) return alone(sql, params);
    // one check for the whole transaction, before its first write
    if (run !== undefined && checks(sql)) open.checked ??= check(open.tx, run);
    if (open.checked !== undefined) {
      // everything after it waits for the answer, reads too, so statements run in the order they
      // were made in
      await open.checked;
      // a statement nobody in the transaction waits for joined it by being made meanwhile: it
      // may have ended while this one was waiting, and then this is a statement of its own
      if (current !== open) return alone(sql, params);
    }
    return client.query(open.tx, sql, params);
  };
  return {
    dialect: "postgres",
    run: async (sql, params) => {
      await ask(sql, params);
    },
    all: ask,
    transaction: (fn) =>
      transact(async (open) => {
        current = open;
        try {
          return await fn();
        } finally {
          current = undefined;
        }
      }),
    close: client.close,
  };
}
