import type { SqlDriver } from "@syncmesh/storage";

import { turnTakingDriver } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";

/**
 * One answer per request id (E-A: request ids).
 *
 * A client that timed out does not know whether its call ran, and the honest thing to do is ask
 * again under the **same id** — which the server answers from what it kept rather than by running
 * the body twice. The id rides in `x-syncmesh-request-id`; a call without one is answered fresh
 * every time, because nothing said it was the same call.
 */

/** The header a request id rides in, on the way to a handler and out of a link. */
export const REQUEST_ID_HEADER = "x-syncmesh-request-id";

/** A response as it is kept: enough to answer the same request again, byte for byte. */
export interface StoredAnswer {
  readonly status: number;
  readonly contentType: string | null;
  readonly body: string;
}

/**
 * Where a server keeps answers by request id: {@link memoryIdempotency}, or
 * {@link sqlIdempotency} where a restart must still answer a retry from what was kept.
 */
export interface IdempotencyStore {
  readonly get: (id: string) => Promise<StoredAnswer | undefined>;
  readonly put: (id: string, answer: StoredAnswer) => Promise<void>;
}

/**
 * Answers kept in memory, newest last, the oldest forgotten past `capacity`. What a handler uses
 * when told nothing: enough for a retry after a timeout, and gone with the process — a restart
 * answers a retried call fresh, which is the same as having no store at all, never worse.
 */
export function memoryIdempotency(capacity = 1024): IdempotencyStore {
  const kept = new Map<string, StoredAnswer>();
  return {
    get: (id) => Promise.resolve(kept.get(id)),
    put: (id, answer) => {
      kept.set(id, answer);
      while (kept.size > capacity) {
        const oldest = kept.keys().next().value;
        if (oldest === undefined) break;
        kept.delete(oldest);
      }
      return Promise.resolve();
    },
  };
}

const TABLE = "syncmesh_answers";

/** How long {@link sqlIdempotency} keeps an answer when told nothing: a day of retries. */
export const DEFAULT_ANSWER_KEEP = Temporal.Duration.from({ hours: 24 });

/**
 * Answers kept in the node's own database, so a server that restarts between a call and its
 * retry answers the retry from what it kept and the body does not run twice. An answer older
 * than `keepFor` is dropped the next time one is kept.
 *
 * @example
 * createServer({ storage: sqlite({ driver }), idempotency: sqlIdempotency(driver) });
 */
export function sqlIdempotency(
  driver: SqlDriver,
  options: { readonly keepFor?: Temporal.Duration } = {},
): IdempotencyStore {
  const keepMs = (options.keepFor ?? DEFAULT_ANSWER_KEEP).total("milliseconds");
  const mark = (n: number): string => (driver.dialect === "postgres" ? `$${String(n)}` : "?");
  const own = turnTakingDriver(driver);
  const opened = own
    .run(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (id TEXT PRIMARY KEY, status INTEGER NOT NULL, content_type TEXT, body TEXT NOT NULL, created_at BIGINT NOT NULL)`,
    )
    .then(() => own.run(`CREATE INDEX IF NOT EXISTS ${TABLE}_created_at ON ${TABLE} (created_at)`));
  // a table that could not be made is said by the first call that needs it, and by nothing before
  opened.catch(() => undefined);
  const expire = (before: number) =>
    own.run(`DELETE FROM ${TABLE} WHERE created_at < ${mark(1)}`, [before]);
  return {
    get: async (id) => {
      await opened;
      const [row] = await own.all(
        `SELECT status, content_type, body FROM ${TABLE} WHERE id = ${mark(1)}`,
        [id],
      );
      if (row === undefined) return undefined;
      const [status, contentType, body] = row;
      return {
        status: Number(status),
        contentType: contentType === null || contentType === undefined ? null : String(contentType),
        body: String(body),
      };
    },
    put: async (id, answer) => {
      await opened;
      const now = Temporal.Now.instant().epochMilliseconds;
      await expire(now - keepMs);
      await own.run(
        `INSERT INTO ${TABLE} (id, status, content_type, body, created_at) VALUES (${mark(1)}, ${mark(2)}, ${mark(3)}, ${mark(4)}, ${mark(5)}) ON CONFLICT(id) DO NOTHING`,
        [id, answer.status, answer.contentType, answer.body, now],
      );
    },
  };
}
