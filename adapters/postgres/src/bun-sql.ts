import type { PostgresDriver, SqlRow, SqlValue } from "@syncmesh/storage";

import { Temporal } from "@syncmesh/temporal";

import type { HeldConnection, OwnedRun } from "./owner.js";

import { pooledDriver } from "./pooled.js";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof -- the driver's boundary with a client it does not name: a query answers whatever Bun's parser made of the rows, and `rows` below is the parse */

/**
 * What this driver needs of Bun's built-in Postgres client, `new SQL(url)` from `"bun"`.
 * Structural on purpose: the package names no Bun type and runs its other drivers on Node.
 */
export interface BunSqlQuerier {
  unsafe(
    query: string,
    params?: unknown[],
  ): PromiseLike<unknown> & { values(): PromiseLike<unknown> };
}

export interface BunSqlClient extends BunSqlQuerier {
  /** Runs `fn` on one connection inside BEGIN/COMMIT. */
  begin<T>(fn: (tx: BunSqlQuerier) => Promise<T>): Promise<unknown>;
  close(): Promise<void>;
  /** Holds one connection of the pool until it is released. */
  reserve?(): Promise<BunSqlQuerier & { release(): void | Promise<void> }>;
}

/** A time bound as its ISO text, which is what the storage layer's other clients send. */
const bind = (params: readonly SqlValue[]): unknown[] =>
  params.map((p) =>
    p instanceof Date ? Temporal.Instant.fromEpochMilliseconds(p.getTime()).toString() : p,
  );

/**
 * One cell as the storage layer reads it. Bun answers an `int8` as a `bigint` where postgres.js
 * answers its decimal text, and `bytea` as a `Buffer`; both are given the form the other clients
 * give. Everything else is already the same value: text, numbers, booleans, a `timestamptz` as a
 * `Date`, and a `json` column parsed.
 */
const cell = (value: unknown): unknown => {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array)
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return value;
};

// SAFETY: a Postgres row is text, integers (number, or a decimal string for bigint), doubles, booleans, timestamps as Date, bytea as bytes, parsed json and NULL — every one a SqlValue as postgres.js answers it too
const rows = (answered: unknown): readonly SqlRow[] =>
  (Array.isArray(answered)
    ? answered.map((row: unknown) => (Array.isArray(row) ? row.map(cell) : []))
    : []) as readonly SqlRow[];
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-known-value-widening, anti-slop/no-runtime-typeof */

/**
 * A `SqlDriver` over Bun's built-in Postgres client, for a server that already runs on Bun and
 * wants no second Postgres library. The same contract as {@link postgresDriver}: `transaction`
 * runs its body on one connection through `sql.begin`, and a `run`/`all` issued while one is
 * open joins it.
 *
 * @param run The run of the owner process these writes belong to, checked in every transaction;
 *   absent, nothing is checked.
 *
 * @example
 * import { SQL } from "bun";
 *
 * const sql = new SQL(process.env.DATABASE_URL!);
 * createServer({ storage: postgres({ driver: bunSqlDriver(sql) }) });
 */
export function bunSqlDriver(sql: BunSqlClient, run?: OwnedRun): PostgresDriver {
  return pooledDriver<BunSqlQuerier>(
    sql,
    {
      query: async (on, query, params) => rows(await on.unsafe(query, bind(params)).values()),
      begin: async (fn) => {
        let answer: Awaited<ReturnType<typeof fn>> | undefined;
        await sql.begin(async (tx) => {
          answer = await fn(tx);
        });
        // SAFETY: `begin` resolved, so its callback ran to the end and `answer` holds what `fn` returned
        return answer as Awaited<ReturnType<typeof fn>>;
      },
      close: () => sql.close(),
    },
    run,
  );
}

/** One connection of a Bun client's pool, held for a lock. */
export async function holdBunSqlConnection(sql: BunSqlClient): Promise<HeldConnection> {
  if (sql.reserve === undefined)
    throw new Error("this client cannot hold one connection: it has no `reserve`");
  const held = await sql.reserve();
  return {
    ask: async (query, params = []) => rows(await held.unsafe(query, bind(params)).values()),
    release: async () => {
      await held.release();
    },
  };
}
