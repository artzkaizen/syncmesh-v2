import type { StoreFailure } from "@syncmesh/engine";
import type { PeerId, SeqNum } from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";
import type { Temporal } from "@syncmesh/temporal";
import type { Answer, AnswerVerdict } from "@syncmesh/wire";

import type { CarriedAnswerStore } from "./carried-answers.js";
import type { SqlDriver, SqlRow } from "./driver.js";

import { answerTables } from "./answer-tables.js";
import { carriedAnswerStore } from "./carried-answers.js";
import { keptInputs } from "./kept-inputs.js";
import { logPlacement, logTable, namespaceDdl } from "./namespace.js";
import { attempt, inTransaction, onConnection, turnTakingDriver } from "./sql.js";

/** The key holder's answer to one write, as a device keeps it (plan/api-redesign.md, 15.1 part 4). */
export interface AnswerRow {
  readonly verdict: AnswerVerdict;
  /** With `refused`, the verdict's tag; with `waiting`, what the write waits for. */
  readonly tag?: string;
  readonly issuedMs: number;
}

/** A device's record of what the key holder answered to its writes, and of the writes it refused. */
export interface AnswerStore {
  /**
   * Keeps one answer for the run it covers, unless a newer one is kept for the same run. Answers
   * whether it was kept.
   */
  readonly keep: (answer: Answer) => Promise<Result<boolean, StoreFailure>>;
  /** The newest answer that covers one write; at the same instant a refusal is the last word. */
  readonly get: (
    author: PeerId,
    seq: SeqNum,
  ) => Promise<Result<AnswerRow | undefined, StoreFailure>>;
  /** The runs of one author's writes an answer for good covers, `accepted` or `refused`, each `[from, through]`. */
  readonly settledRuns: (
    author: PeerId,
  ) => Promise<Result<readonly (readonly [number, number])[], StoreFailure>>;
  /** First synced write still in this device's log without a final answer from its holder. */
  readonly firstUnanswered: (
    author: PeerId,
    signer: PeerId,
    through: SeqNum,
  ) => Promise<Result<SeqNum | undefined, StoreFailure>>;
  /** Whether any answer signed by `signer` is kept: that key holder answers writes. */
  readonly answers: (signer: PeerId) => Promise<Result<boolean, StoreFailure>>;
  /** Keeps a refused write as its author signed it, for the list of refused writes. */
  readonly keepRefused: (
    author: PeerId,
    seq: SeqNum,
    core: Uint8Array,
  ) => Promise<Result<void, StoreFailure>>;
  /** The refused write kept under one id, as its core bytes. */
  readonly refused: (
    author: PeerId,
    seq: SeqNum,
  ) => Promise<Result<Uint8Array | undefined, StoreFailure>>;
  /** The input a write was made with, while it is kept: until the write is accepted or dismissed. */
  readonly input: (
    author: PeerId,
    seq: SeqNum,
  ) => Promise<Result<string | undefined, StoreFailure>>;
  /** Every write kept with a refusal for its answer, oldest first, by author and sequence. */
  readonly allRefused: () => Promise<Result<readonly (readonly [PeerId, SeqNum])[], StoreFailure>>;
  /** Forgets a refused write the app has dismissed, and its answer with it. */
  readonly dismiss: (author: PeerId, seq: SeqNum) => Promise<Result<void, StoreFailure>>;
  /** Forgets what one write wrote and was made with, and keeps the answer to it. */
  readonly forget: (author: PeerId, seq: SeqNum) => Promise<Result<void, StoreFailure>>;
  /** The key holder's answers this device carries for other devices, kept beside its own. */
  readonly carried: CarriedAnswerStore;
}

const RANK = {
  refused: 3,
  accepted: 2,
  waiting: 1,
  later: 0,
} satisfies Readonly<Record<AnswerVerdict, number>>;

/** How {@link answerStore} writes. */
export interface AnswerStoreOptions {
  /** Run before each write, as `OperationStoreOptions.beforeWrite` is. */
  readonly beforeWrite?: () => Promise<void>;
}

const answerRow = ([verdict, tag, issued]: SqlRow): AnswerRow => ({
  // SAFETY: written from an `AnswerVerdict` by `keep`
  verdict: String(verdict) as AnswerVerdict,
  ...(tag !== null && tag !== undefined && { tag: String(tag) }),
  issuedMs: Number(issued),
});

/**
 * Opens (and creates, idempotently) a device's answer tables on this connection, beside its
 * write ledger in the log's file.
 */
export function answerStore(
  driver: SqlDriver,
  options: AnswerStoreOptions = {},
): Promise<Result<AnswerStore, StoreFailure>> {
  const placement = logPlacement(driver);
  const answers = logTable("write_answers", placement);
  const refused = logTable("refused_writes", placement);
  const postgres = driver.dialect === "postgres";
  const bind = (n: number) => (postgres ? `$${n}` : `?${n}`);
  const own = turnTakingDriver(driver);
  const inputs = keptInputs(driver);
  /** What a refused write wrote and was made with, dropped inside the caller's transaction. */
  const dropWrite = async (author: PeerId, seq: SeqNum): Promise<void> => {
    await driver.run(`DELETE FROM ${refused} WHERE peer = ${bind(1)} AND seq = ${bind(2)}`, [
      author,
      seq,
    ]);
    await inputs.drop(driver, author, seq);
  };
  const write = <T>(message: string, statements: () => Promise<T>) =>
    attempt(message, async () => {
      await options.beforeWrite?.();
      return statements();
    });
  const store: Omit<AnswerStore, "carried"> = {
    keep: (answer) =>
      write("an answer could not be kept", () =>
        onConnection(driver, async () => {
          const { signer, author, seq, through, verdict, tag, issuedAt } = answer;
          const [held] = await driver.all(
            `SELECT issued_ms FROM ${answers} WHERE peer = ${bind(1)} AND seq = ${bind(2)} AND through = ${bind(3)}`,
            [author, seq, through],
          );
          if (held !== undefined && Number(held[0]) >= issuedAt.epochMilliseconds) return false;
          await driver.run(
            `INSERT INTO ${answers} (peer, seq, through, signer, verdict, tag, issued_ms)
            VALUES (${bind(1)}, ${bind(2)}, ${bind(3)}, ${bind(4)}, ${bind(5)}, ${bind(6)}, ${bind(7)})
            ON CONFLICT (peer, seq, through) DO UPDATE SET signer = excluded.signer,
              verdict = excluded.verdict, tag = excluded.tag, issued_ms = excluded.issued_ms`,
            [author, seq, through, signer, verdict, tag ?? null, issuedAt.epochMilliseconds],
          );
          // nothing will ask for these writes to be made again
          if (verdict === "accepted") await inputs.drop(driver, author, seq, through);
          return true;
        }),
      ),
    get: (author, seq) =>
      attempt("an answer could not be read", () =>
        own.all(
          `SELECT verdict, tag, issued_ms FROM ${answers}
            WHERE peer = ${bind(1)} AND seq <= ${bind(2)} AND through >= ${bind(2)}`,
          [author, seq],
        ),
      ).then((rows) =>
        rows.map((found) =>
          found
            .map(answerRow)
            .sort((a, b) => b.issuedMs - a.issuedMs || RANK[b.verdict] - RANK[a.verdict])
            .at(0),
        ),
      ),
    settledRuns: (author) =>
      attempt("the answers could not be read", () =>
        own.all(
          `SELECT seq, through FROM ${answers}
            WHERE peer = ${bind(1)} AND verdict IN ('accepted', 'refused') ORDER BY seq`,
          [author],
        ),
      ).then((rows) =>
        rows.map((found) =>
          found.map(([from, through]) => [Number(from), Number(through)] as const),
        ),
      ),
    firstUnanswered: (author, signer, through) =>
      attempt("pending writes could not be read", async () => {
        // A device keeps its own original writes unsigned until transmission. A signed
        // blank replacing one is final, even after the app dismisses its refusal.
        const events = await own.all(
          `SELECT seq FROM ${logTable("events", placement)}
            WHERE peer = ${bind(1)} AND local = 0 AND seq <= ${bind(2)} AND sig IS NULL ORDER BY seq`,
          [author, through],
        );
        const first = events[0]?.[0];
        if (first === undefined) return undefined;
        const runs = await own.all(
          `SELECT seq, through FROM ${answers}
            WHERE peer = ${bind(1)} AND signer = ${bind(2)} AND through >= ${bind(3)}
              AND seq <= ${bind(4)} AND verdict IN ('accepted', 'refused') ORDER BY seq`,
          [author, signer, first, through],
        );
        return firstGap(events, runs);
      }),
    answers: (signer) =>
      attempt("the answers could not be read", () =>
        own.all(`SELECT 1 FROM ${answers} WHERE signer = ${bind(1)} LIMIT 1`, [signer]),
      ).then((rows) => rows.map((found) => found.length > 0)),
    keepRefused: (author, seq, core) =>
      write("a refused write could not be kept", () =>
        own.run(
          `INSERT INTO ${refused} (peer, seq, core) VALUES (${bind(1)}, ${bind(2)}, ${bind(3)})
            ON CONFLICT (peer, seq) DO NOTHING`,
          [author, seq, core],
        ),
      ),
    refused: (author, seq) =>
      attempt("a refused write could not be read", () =>
        own.all(`SELECT core FROM ${refused} WHERE peer = ${bind(1)} AND seq = ${bind(2)}`, [
          author,
          seq,
        ]),
      ).then((rows) =>
        rows.map((found) => {
          const core = found[0]?.[0];
          return core instanceof Uint8Array ? core : undefined;
        }),
      ),
    input: (author, seq) =>
      attempt("a write's input could not be read", () => inputs.read(own, author, seq)),
    allRefused: () =>
      attempt("the refused writes could not be read", () =>
        own.all(
          `SELECT peer, seq FROM ${answers} WHERE verdict = 'refused' AND seq = through
            ORDER BY issued_ms, seq`,
        ),
      ).then((rows) =>
        rows.map((found) =>
          // SAFETY: both columns were written from a PeerId and a SeqNum by `keep`
          found.map(([peer, seq]) => [String(peer) as PeerId, Number(seq) as SeqNum] as const),
        ),
      ),
    dismiss: (author, seq) =>
      write("a refused write could not be dismissed", () =>
        inTransaction(driver, async () => {
          await dropWrite(author, seq);
          await driver.run(
            `DELETE FROM ${answers} WHERE peer = ${bind(1)} AND seq = ${bind(2)} AND through = ${bind(2)}`,
            [author, seq],
          );
        }),
      ),
    forget: (author, seq) =>
      write("a write's rows could not be forgotten", () =>
        inTransaction(driver, () => dropWrite(author, seq)),
      ),
  };
  return attempt("the answer tables failed to open", async () => {
    for (const statement of namespaceDdl(driver.dialect ?? "sqlite")) await driver.run(statement);
    for (const statement of [...answerTables(answers, refused, postgres), inputs.ddl])
      await driver.run(statement);
    const carried = await carriedAnswerStore(driver, options);
    if (carried.isErr()) throw carried.error;
    return { ...store, carried: carried.value };
  });
}

/**
 * Forgets what a server answered `accepted` from a time on: it went back to a backup of then, and
 * may hold none of those writes. Each reads as not reached until the server answers it again.
 */
export async function forgetAccepted(driver: SqlDriver, since: Temporal.Instant): Promise<void> {
  const mark = driver.dialect === "postgres" ? "$1" : "?1";
  const forgotten = await attempt("the server's answers could not be forgotten", () =>
    turnTakingDriver(driver).run(
      `DELETE FROM ${logTable("write_answers", logPlacement(driver))} WHERE verdict = 'accepted' AND issued_ms >= ${mark}`,
      [since.epochMilliseconds],
    ),
  );
  // a device that never had an answer has no table of them
  if (forgotten.isErr()) return;
}

/** Walk the sorted event and answer rows together, ignoring holes left by earlier purges. */
function firstGap(events: readonly SqlRow[], runs: readonly SqlRow[]) {
  let i = 0;
  for (const [seq] of events) {
    while (i < runs.length && Number(runs[i]?.[1]) < Number(seq)) i++;
    if (i === runs.length || Number(runs[i]?.[0]) > Number(seq)) {
      // SAFETY: seq came from the event log's positive sequence column.
      return Number(seq) as SeqNum;
    }
  }
  return undefined;
}
