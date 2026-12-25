import type { Logger } from "@syncmesh/engine";
import type { ServerAccess } from "@syncmesh/procedures";
import type { Result as ResultType } from "@syncmesh/result";

import { Result } from "@syncmesh/result";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- the boundary with another library: a hook's context, a session and a row are better-auth's own shapes, and each field read here is narrowed first */

/** What better-auth hands a hook, as far as these hooks read it. */
export interface HookContext {
  readonly path?: string;
  readonly body?: unknown;
  readonly headers?: Headers;
  readonly context: { readonly returned?: unknown; readonly session?: unknown };
}

/** One hook better-auth runs around an endpoint. */
export interface EndpointHook {
  readonly matcher: (context: HookContext) => boolean;
  readonly handler: (context: HookContext) => Promise<object>;
}

export interface EndedSessionsDeps {
  /** Who a request's own session is; nothing when it has none. */
  readonly sessionUser: (headers: Headers) => Promise<string | undefined>;
  readonly findMany: <T>(asked: {
    model: string;
    where?: { field: string; value: string }[];
  }) => Promise<T[]>;
  readonly access: ServerAccess;
  readonly recheck: (userId: string) => Promise<void>;
  /** Erases what the app's tables say is a user's, whose account is gone. */
  readonly erase?: ((userId: string) => Promise<ResultType<void, Error>>) | undefined;
  readonly log: Logger;
}

/** The two hooks that hear a session end: one reads whose it is, one says so once it has ended. */
export interface EndedSessionHooks {
  readonly before: EndpointHook;
  readonly after: EndpointHook;
}

/** Endpoints that end sessions of whoever calls them, or the caller's account itself. */
const OWN = new Set([
  "/sign-out",
  "/revoke-session",
  "/revoke-sessions",
  "/revoke-other-sessions",
  "/change-password",
  "/delete-user",
  "/delete-user/callback",
]);
/** Endpoints an administrator ends somebody's sessions or account with, naming them by id. */
const NAMED = new Set(["/admin/ban-user", "/admin/remove-user", "/admin/revoke-user-sessions"]);
/** The endpoint an administrator ends one session with, naming it by its token. */
const ONE_SESSION = "/admin/revoke-user-session";

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/**
 * The hooks that hear a session end: a sign-out, sessions revoked, a ban, an account deleted.
 * Whoever lost a session has their devices asked again at once (`recheck`), and somebody whose
 * account is gone has their access ended on every device (`access.revoke`) and their rows erased.
 */
export function endedSessionHooks(deps: EndedSessionsDeps): EndedSessionHooks {
  /** Whose sessions a request is about to end, read while the session it names still exists. */
  const ending = new WeakMap<Headers, string>();

  /** Runs what a session's end calls for; a throw, or an error it answers, is said in the log. */
  const said = async (
    what: string,
    run: () => Promise<ResultType<void, unknown>>,
  ): Promise<void> => {
    const ran = await Result.tryPromise({ try: run, catch: (cause) => cause });
    const done = ran.andThen((ended) => ended);
    if (done.isErr())
      deps.log.error("access.failed", `a session ended and ${what}`, { cause: done.error });
  };

  /** Ends everything for somebody whose account is gone; has everybody else's devices ask again. */
  const heard = async (userId: string): Promise<void> => {
    const kept = await deps.findMany({ model: "user", where: [{ field: "id", value: userId }] });
    if (kept.length === 0) {
      await said("their access was not ended for good", () => deps.access.revoke(userId));
      const { erase } = deps;
      if (erase !== undefined) await said("their rows were not erased", () => erase(userId));
      return;
    }
    return said("their devices were not asked again", async () =>
      Result.ok(await deps.recheck(userId)),
    );
  };

  return {
    before: {
      matcher: (context) =>
        context.path !== undefined && (OWN.has(context.path) || context.path === ONE_SESSION),
      handler: async (context) => {
        const { headers } = context;
        if (headers === undefined) return {};
        const token = text(record(context.body)["sessionToken"]);
        const [named] =
          context.path === ONE_SESSION && token !== undefined
            ? await deps.findMany<{ readonly userId?: unknown }>({
                model: "session",
                where: [{ field: "token", value: token }],
              })
            : [];
        const userId =
          context.path === ONE_SESSION ? text(named?.userId) : await deps.sessionUser(headers);
        if (userId !== undefined) ending.set(headers, userId);
        return {};
      },
    },
    after: {
      matcher: (context) =>
        context.path !== undefined &&
        (OWN.has(context.path) || NAMED.has(context.path) || context.path === ONE_SESSION),
      handler: async (context) => {
        // an endpoint that refused ended nothing
        if (context.context.returned instanceof Error) return {};
        const userId =
          context.path !== undefined && NAMED.has(context.path)
            ? text(record(context.body)["userId"])
            : context.headers && ending.get(context.headers);
        if (userId !== undefined) await heard(userId);
        return {};
      },
    },
  };
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
