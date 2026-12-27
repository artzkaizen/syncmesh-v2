import type { StoreFailure } from "@syncmesh/engine";
import type { Result } from "@syncmesh/result";
import type { Answer } from "@syncmesh/wire";

import { Temporal, durationMs } from "@syncmesh/temporal";

import type { AnswerStoreOptions } from "./answer-store.js";
import type { SqlDriver } from "./driver.js";

import { logPlacement, logTable, namespaceDdl } from "./namespace.js";
import { attempt, onConnection, turnTakingDriver } from "./sql.js";

/**
 * The key holder's signed answers to other devices' writes, as a device carries them
 * (plan/api-redesign.md, 15.0 part 3): kept in the log's file, so a carrier that restarts still
 * holds what it was told for an author with no path to the key holder.
 */
export interface CarriedAnswerStore {
  /**
   * Keeps one answer as it was signed, for the run it covers, unless a newer one is kept for the
   * same run. The oldest are dropped past the bound, and with the history they answer for.
   */
  readonly keep: (answer: Answer, wire: Uint8Array) => Promise<Result<void, StoreFailure>>;
  /** Every answer carried, as signed, oldest first. */
  readonly all: () => Promise<Result<readonly Uint8Array[], StoreFailure>>;
}

/** How a device's carried answers are bounded. */
export interface CarriedAnswerOptions extends AnswerStoreOptions {
  /** The most answers carried for other devices. Default 1,024; the oldest goes first. */
  readonly most?: number;
  /**
   * How long an answer is carried, counted back from the newest one kept: the history a key
   * holder keeps, past which the write an answer is about is nobody's to ask after. Default 30 days.
   */
  readonly keepFor?: Temporal.Duration;
}

/** The most answers a device carries for others when it is told nothing. */
export const MOST_CARRIED_ANSWERS = 1024;

const KEEP_FOR = Temporal.Duration.from({ hours: 30 * 24 });

/**
 * Opens (and creates, idempotently) a device's carried answers on this connection, beside the
 * answers to its own writes.
 */
export function carriedAnswerStore(
  driver: SqlDriver,
  options: CarriedAnswerOptions = {},
): Promise<Result<CarriedAnswerStore, StoreFailure>> {
  const carried = logTable("carried_answers", logPlacement(driver));
  const postgres = driver.dialect === "postgres";
  const [int, blob] = postgres ? ["BIGINT", "BYTEA"] : ["INTEGER", "BLOB"];
  const bind = (n: number) => (postgres ? `$${n}` : `?${n}`);
  const most = options.most ?? MOST_CARRIED_ANSWERS;
  const keepMs = durationMs(options.keepFor ?? KEEP_FOR);
  // every row past the newest `most`: SQLite wants a limit before an offset, Postgres none
  const past = postgres ? `OFFSET ${bind(1)}` : `LIMIT -1 OFFSET ${bind(1)}`;
  const upsert = `INSERT INTO ${carried} (peer, seq, through, wire, issued_ms)
    VALUES (${bind(1)}, ${bind(2)}, ${bind(3)}, ${bind(4)}, ${bind(5)})
    ON CONFLICT (peer, seq, through) DO UPDATE SET wire = excluded.wire,
      issued_ms = excluded.issued_ms WHERE excluded.issued_ms > ${carried}.issued_ms`;
  const dropOld = `DELETE FROM ${carried} WHERE issued_ms < ${bind(1)}`;
  const dropPast = `DELETE FROM ${carried} WHERE (issued_ms, peer, seq, through) IN (
    SELECT issued_ms, peer, seq, through FROM ${carried}
      ORDER BY issued_ms DESC, peer, seq, through ${past})`;
  const own = turnTakingDriver(driver);
  const store: CarriedAnswerStore = {
    keep: (answer, wire) =>
      attempt("a carried answer could not be kept", async () => {
        await options.beforeWrite?.();
        const { author, seq, through, issuedAt } = answer;
        const issued = issuedAt.epochMilliseconds;
        await onConnection(driver, async () => {
          await driver.run(upsert, [author, seq, through, wire, issued]);
          // with the history it answers for, and then by count: the oldest goes first
          await driver.run(dropOld, [issued - keepMs]);
          await driver.run(dropPast, [most]);
        });
      }),
    all: () =>
      attempt("the carried answers could not be read", () =>
        own.all(`SELECT wire FROM ${carried} ORDER BY issued_ms, peer, seq, through`),
      ).then((rows) =>
        rows.map((found) => found.flatMap(([wire]) => (wire instanceof Uint8Array ? [wire] : []))),
      ),
  };
  return attempt("the carried answers failed to open", async () => {
    for (const statement of namespaceDdl(driver.dialect ?? "sqlite")) await driver.run(statement);
    await driver.run(`CREATE TABLE IF NOT EXISTS ${carried} (
      peer TEXT NOT NULL,
      seq ${int} NOT NULL,
      through ${int} NOT NULL,
      wire ${blob} NOT NULL,
      issued_ms ${int} NOT NULL,
      PRIMARY KEY (peer, seq, through)
    )`);
    return store;
  });
}
