import type { SqlRow, SqlValue, SqliteDriver } from "@syncmesh/storage";

/**
 * A value the Durable Object's SQLite takes and hands back. Narrower than {@link SqlValue} in
 * three ways that each need converting: no boolean, no `Date`, and bytes are an `ArrayBuffer`
 * rather than a `Uint8Array`.
 */
export type DurableSqlValue = ArrayBuffer | string | number | null;

/**
 * The slice of `ctx.storage.sql` a room needs. Structural on purpose: naming
 * `@cloudflare/workers-types` in a runtime import would make this package unloadable — and so
 * untestable — anywhere but the platform, which is the one place `wrangler` is required to run it.
 */
export interface DurableSqlStorage {
  readonly exec: (
    query: string,
    ...bindings: DurableSqlValue[]
  ) => { readonly raw: () => IterableIterator<DurableSqlValue[]> };
}

/** Copied rather than handed over: `bytes.buffer` is often a window into a larger, shared one. */
export const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
};

const toDurable = (value: SqlValue): DurableSqlValue => {
  if (value instanceof Uint8Array) return toArrayBuffer(value);
  if (value instanceof Date) return value.getTime();
  /* oxlint-disable anti-slop/no-runtime-typeof -- the host's own SQL boundary: these arrive untyped from the platform */
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value !== "bigint") return value;
  /* oxlint-enable anti-slop/no-runtime-typeof */
  const asNumber = Number(value);
  // the store binds branded numbers today; a bigint past 2^53 would arrive in the row as a
  // different integer, so it stops here rather than in a signature that no longer verifies
  if (!Number.isSafeInteger(asNumber)) throw new RangeError(`${value} does not fit a DO SQL bind`);
  return asNumber;
};

/** A blob comes back as an `ArrayBuffer`; every store above this checks `instanceof Uint8Array`. */
const fromDurable = (value: DurableSqlValue): SqlValue =>
  value instanceof ArrayBuffer ? new Uint8Array(value) : value;

/**
 * Every row of one statement, read inside the turn that opened the cursor: a cursor's snapshot
 * is only guaranteed before the next await, and a statement whose cursor is never stepped is a
 * statement that may not have run.
 */
const queryRows = (
  sql: DurableSqlStorage,
  statement: string,
  params: readonly SqlValue[],
): SqlRow[] => {
  const rows: SqlRow[] = [];
  for (const row of sql.exec(statement, ...params.map(toDurable)).raw())
    rows.push(row.map(fromDurable));
  return rows;
};

/** The platform's limit on bound parameters per query: past it, `exec` throws "too many SQL variables". */
export const MOST_BINDS = 100;

/**
 * `ctx.storage.sql` as the driver `@syncmesh/storage` runs its statements through, so a Durable
 * Object's room log is the same SQLite event store every other peer keeps (RFC-0004).
 *
 * No `transaction`: `sql.exec` refuses `BEGIN`, and the only transaction the platform offers —
 * `ctx.storage.transactionSync` — must finish before it returns, which an async port cannot
 * promise. What is left is the object's own turn: every write between two real awaits commits
 * together, and a turn that throws commits none of it. Because `exec` is synchronous here, a
 * batch the store awaits statement by statement still lands in one turn, which is the atomicity
 * `appendBatch` asks for. What it does **not** cover is a failure the store catches and returns
 * as an `Err`: the turn survives, so the statements before the failure survive with it.
 *
 * No `close` either: the storage outlives every object that opens it.
 *
 * **`log: "inline"`.** A Durable Object's SQL surface permits no `ATTACH`, so the second file the
 * log lives in on a device is not available here, and `syncmesh.events` would resolve to nothing.
 * The namespace survives as a prefix instead — `syncmesh_events` beside `syncmesh_state_rows`,
 * one database — which is the same arrangement Postgres has by way of a schema. The line between
 * the durable half and the derived one is unaffected: it says which tables a backup must include,
 * not which file they sit in (RFC-0022).
 *
 * The migration ladder moves with it. `PRAGMA user_version` is refused here (workerd allows
 * `quick_check` and little else, D39), so the position is a row in `syncmesh_meta`.
 *
 * @example
 * const store = (await sqliteEventStore(doSqliteDriver(ctx.storage.sql))).unwrap();
 */
export function doSqliteDriver(sql: DurableSqlStorage): SqliteDriver {
  return {
    dialect: "sqlite",
    log: "inline",
    maxBinds: MOST_BINDS,
    // async so a binding this driver refuses arrives as a rejection, which is the port's one
    // failure channel — a synchronous throw would escape the store's `attempt` wrapper
    run: async (statement, params = []) => {
      queryRows(sql, statement, params);
    },
    all: async (query, params = []) => queryRows(sql, query, params),
  };
}
