import type { StoreFailure } from "@syncmesh/engine";
import type { PeerId, SeqNum } from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";

import type { SqlDriver } from "./driver.js";

import { logPlacement, logTable } from "./namespace.js";
import { attempt, inTransaction, onConnection } from "./sql.js";

/** One write a seat brought to the server for another author. */
export interface Carried {
  readonly author: PeerId;
  readonly seq: SeqNum;
  /** The seat that brought it. */
  readonly carrier: PeerId;
  /** The room the write is in; `""` for a write in no partition. */
  readonly room: string;
}

/**
 * Which seat brought which write of another author to a one-copy server (plan/api-redesign.md,
 * 15.0 part 3): the server's answer to such a write is owed to the seat that can carry it to its
 * author, whenever that seat is next here, and not only on the socket it was on when the answer
 * was signed. A record goes when its author has been answered directly, and with the history
 * the write stood in.
 */
export interface CarrierLog {
  /** Notes writes brought by a seat that is not their author; one already noted is left. */
  readonly note: (brought: readonly Carried[]) => Promise<Result<void, StoreFailure>>;
  /** The writes one seat brought for others and is still owed the answers of, oldest first. */
  readonly owed: (
    carrier: PeerId,
  ) => Promise<Result<readonly (readonly [PeerId, SeqNum])[], StoreFailure>>;
  /** Forgets who carried one author's writes `seq..through`: the author was answered itself. */
  readonly told: (
    author: PeerId,
    seq: SeqNum,
    through: SeqNum,
  ) => Promise<Result<void, StoreFailure>>;
  /** Forgets one room's records whose write the log no longer holds, event or blank. */
  readonly trim: (room: string) => Promise<Result<void, StoreFailure>>;
}

/** The most writes one seat is remembered as the carrier of; the oldest go first. */
export const MOST_OWED_ANSWERS = 1024;

/** The carrier records of a server over its database, in the log's own schema. */
export async function openCarrierLog(driver: SqlDriver): Promise<Result<CarrierLog, StoreFailure>> {
  const postgres = driver.dialect === "postgres";
  const placement = logPlacement(driver);
  const carriers = logTable("carriers", placement);
  const events = logTable("events", placement);
  const bind = (n: number) => (postgres ? `$${n}` : `?${n}`);
  const int = postgres ? "BIGINT" : "INTEGER";
  const insert = postgres
    ? `INSERT INTO ${carriers} (peer, seq, carrier, room) VALUES ($1, $2, $3, $4)
        ON CONFLICT (peer, seq, carrier) DO NOTHING`
    : `INSERT OR IGNORE INTO ${carriers} (peer, seq, carrier, room) VALUES (?1, ?2, ?3, ?4)`;
  // every row of one carrier past its newest `MOST_OWED_ANSWERS`, by the order they were noted
  const past = postgres ? `OFFSET $2` : `LIMIT -1 OFFSET ?2`;
  const dropPast = `DELETE FROM ${carriers} WHERE carrier = ${bind(1)} AND at IN (
    SELECT at FROM ${carriers} WHERE carrier = ${bind(1)} ORDER BY at DESC ${past})`;
  const dropTold = `DELETE FROM ${carriers}
    WHERE peer = ${bind(1)} AND seq >= ${bind(2)} AND seq <= ${bind(3)}`;
  const dropTrimmed = `DELETE FROM ${carriers} WHERE room = ${bind(1)} AND NOT EXISTS (
    SELECT 1 FROM ${events} AS e WHERE e.peer = ${carriers}.peer AND e.seq = ${carriers}.seq
      AND e.local = 0)`;
  const log: CarrierLog = {
    note: (brought) =>
      attempt("a carrier could not be noted", () =>
        inTransaction(driver, async () => {
          for (const { author, seq, carrier, room } of brought)
            await driver.run(insert, [author, seq, carrier, room]);
          for (const carrier of new Set(brought.map((one) => one.carrier)))
            await driver.run(dropPast, [carrier, MOST_OWED_ANSWERS]);
        }),
      ),
    owed: (carrier) =>
      attempt("the carried writes could not be read", () =>
        onConnection(driver, () =>
          driver.all(`SELECT peer, seq FROM ${carriers} WHERE carrier = ${bind(1)} ORDER BY at`, [
            carrier,
          ]),
        ),
      ).then((rows) =>
        rows.map((found) =>
          // SAFETY: both columns were written from a PeerId and a SeqNum by `note`
          found.map(([peer, seq]) => [String(peer) as PeerId, Number(seq) as SeqNum] as const),
        ),
      ),
    told: (author, seq, through) =>
      attempt("a carrier could not be forgotten", () =>
        onConnection(driver, () => driver.run(dropTold, [author, seq, through])),
      ),
    trim: (room) =>
      attempt("the carriers could not be trimmed", () =>
        onConnection(driver, () => driver.run(dropTrimmed, [room])),
      ),
  };
  const opened = await attempt("the carrier records failed to open", () =>
    onConnection(driver, async () => {
      await driver.run(`CREATE TABLE IF NOT EXISTS ${carriers} (
        at ${postgres ? "BIGINT GENERATED ALWAYS AS IDENTITY" : "INTEGER PRIMARY KEY AUTOINCREMENT"},
        peer TEXT NOT NULL,
        seq ${int} NOT NULL,
        carrier TEXT NOT NULL,
        room TEXT NOT NULL,
        UNIQUE (peer, seq, carrier)
      )`);
    }),
  );
  return opened.map(() => log);
}
