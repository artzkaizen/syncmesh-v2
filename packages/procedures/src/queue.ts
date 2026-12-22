import type { JsonValue } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { SqlDriver } from "@syncmesh/storage";

import { Result, TaggedError, isTaggedError } from "@syncmesh/result";
import { turnTakingDriver } from "@syncmesh/storage";

import type { AuthorityLink, CallError, CallRoute } from "./api.js";

/**
 * An authority call that waits for the network (D10, kept by D50): a link over a request row.
 *
 * syncmesh ships no request channel — an authority call fails like `fetch`, and durable intent is
 * a `.handler` mutation. *If* an offline-queued call is needed, it is a **link** — a client
 * transport — over a request row, never a subsystem of the mesh. This is that link. It wraps another: a call that cannot reach
 * the authority is kept in `syncmesh_requests` and answered `AuthorityQueued`, and `drain` sends
 * what is kept when the app says the network is back, under the same request id — so a call that
 * did in fact land before the failure is answered from what the server kept, not run twice.
 *
 * Opt-in, per link. Nothing here runs on a timer or listens to a radio: an app that knows when
 * it is online — `$status`, a knock — calls `drain` then.
 */

/** The call is kept and will be sent when {@link QueuedLink.drain} next runs. */
export class AuthorityQueued extends TaggedError("AuthorityQueued")<{
  readonly path: string;
  readonly requestId: string;
  message: string;
}> {}

/** One kept call, as the table holds it. */
export interface QueuedRequest {
  readonly id: string;
  readonly path: string;
  readonly input: JsonValue;
  readonly attempts: number;
  /** Where the procedure is served, as the call carried it; absent, its default route. */
  readonly route?: CallRoute;
}

export interface QueuedLink {
  /** The link to hand `createClient`: sends now when it can, keeps the call when it cannot. */
  readonly link: AuthorityLink;
  /** Every call still kept, oldest first. What a screen lists as "waiting to send". */
  readonly pending: () => Promise<readonly QueuedRequest[]>;
  /**
   * Sends everything kept, in order, stopping at the first call that still cannot reach the
   * authority. A call that lands or is refused leaves the table; what it answered goes to
   * {@link QueuedLink.onSettled}, because its original caller has long since been told `AuthorityQueued`.
   */
  readonly drain: () => Promise<void>;
  readonly onSettled: (
    listener: (request: QueuedRequest, answer: ResultType<unknown, CallError>) => void,
  ) => () => void;
}

export interface QueuedLinkOptions {
  /**
   * Which failures mean "not now" rather than "no": kept and retried on `drain`. By default a
   * failure with no tag, `AuthorityUnreachable` (the network, a timeout) and `NeedsAuth` (the
   * call never ran: it waits for a sign-in); any other tagged refusal is an answer, and keeping
   * it would be asking the same question again for the same reason.
   */
  readonly retryable?: (error: CallError) => boolean;
}

const TABLE = "syncmesh_requests";

const NOT_NOW = new Set(["AuthorityUnreachable", "NeedsAuth"]);

const notNow = (error: CallError): boolean =>
  !isTaggedError(error) || NOT_NOW.has(String(error._tag));

/* oxlint-disable anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof -- the parse of a stored row: its text is whatever an earlier build wrote there */
/** A kept route back as itself, or nothing where the row held none or held something else. */
const parseRoute = (text: string | null): CallRoute | undefined => {
  if (text === null) return undefined;
  const parsed = Result.try({ try: (): unknown => JSON.parse(text), catch: () => undefined });
  const kept = parsed.unwrapOr(undefined);
  if (typeof kept !== "object" || kept === null) return undefined;
  if (!("method" in kept) || !("path" in kept) || typeof kept.path !== "string") return undefined;
  const method = METHODS.find((known) => known === kept.method);
  return method === undefined ? undefined : { method, path: kept.path };
};

/* oxlint-enable anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof */

const METHODS = [
  "GET",
  "QUERY",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
] as const satisfies readonly CallRoute["method"][];

export function queuedLink(
  inner: AuthorityLink,
  driver: SqlDriver,
  options: QueuedLinkOptions = {},
): QueuedLink {
  const retryable = options.retryable ?? notNow;
  const mark = (n: number): string => (driver.dialect === "postgres" ? `$${String(n)}` : "?");
  const own = turnTakingDriver(driver);
  const opened = own
    .run(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (id TEXT PRIMARY KEY, path TEXT NOT NULL, input TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, route TEXT)`,
    )
    // a table an earlier build made has no `route`; one this build made refuses the second column
    .then(() =>
      Result.tryPromise({
        try: () => own.run(`ALTER TABLE ${TABLE} ADD COLUMN route TEXT`),
        catch: () => undefined,
      }),
    );
  const listeners = new Set<Parameters<QueuedLink["onSettled"]>[0]>();

  /* oxlint-disable anti-slop/no-unknown-parameters -- the link's own contract carries the input opaque: the procedure's schema already ran upstream, and a row that named the shape could keep only one procedure */
  const keep = async (
    id: string,
    path: string,
    input: unknown,
    route: CallRoute | undefined,
  ): Promise<void> => {
    /* oxlint-enable anti-slop/no-unknown-parameters */
    await opened;
    await own.run(
      `INSERT INTO ${TABLE} (id, path, input, attempts, created_at, route) VALUES (${mark(1)}, ${mark(2)}, ${mark(3)}, 1, ${mark(4)}, ${mark(5)}) ON CONFLICT(id) DO NOTHING`,
      [
        id,
        path,
        JSON.stringify(input ?? null),
        Date.now(),
        route === undefined ? null : JSON.stringify(route),
      ],
    );
  };
  const forget = (id: string) => own.run(`DELETE FROM ${TABLE} WHERE id = ${mark(1)}`, [id]);
  const pending = async (): Promise<readonly QueuedRequest[]> => {
    await opened;
    const rows = await own.all(
      `SELECT id, path, input, attempts, route FROM ${TABLE} ORDER BY created_at ASC, id ASC`,
    );
    return rows.map((row) => {
      const request = {
        id: String(row[0]),
        path: String(row[1]),
        // SAFETY: the column holds what `keep` wrote with `JSON.stringify`
        input: JSON.parse(String(row[2])) as JsonValue,
        attempts: Number(row[3]),
      };
      const route = parseRoute(row[4] === null || row[4] === undefined ? null : String(row[4]));
      return route === undefined ? request : { ...request, route };
    });
  };

  const link: AuthorityLink = async (path, input, call = {}) => {
    const id = call.requestId ?? crypto.randomUUID();
    const answered = await inner(path, input, { ...call, requestId: id });
    if (answered.isOk() || !retryable(answered.error)) return answered;
    await keep(id, path, input, call.route);
    return Result.err(
      new AuthorityQueued({
        path,
        requestId: id,
        message: `${path} could not reach the authority and is kept to send later`,
      }),
    );
  };

  const drain = async (): Promise<void> => {
    for (const request of await pending()) {
      const sending = { requestId: request.id };
      if (request.route !== undefined) Object.assign(sending, { route: request.route });
      const answered = await inner(request.path, request.input, sending);
      if (answered.isErr() && retryable(answered.error)) {
        await own.run(`UPDATE ${TABLE} SET attempts = attempts + 1 WHERE id = ${mark(1)}`, [
          request.id,
        ]);
        return; // still not now: what is behind it waits too, in order
      }
      await forget(request.id);
      for (const listener of listeners) listener(request, answered);
    }
  };

  return {
    link,
    pending,
    drain,
    onSettled: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
