import type { AuthUser, Router } from "@syncmesh/procedures";
import type { DeviceApi, Write } from "@syncmesh/procedures/device";
import type { StatusLedger } from "@syncmesh/procedures/internal";
import type { Result as ResultType } from "@syncmesh/result";

import { isDef } from "@syncmesh/procedures";
import { answersCan } from "@syncmesh/procedures/internal";
import { createDeviceWrite } from "@syncmesh/procedures/internal";
import { Result, panic } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { Answering } from "./answers.js";
import type { Ask } from "./asking.js";
import type { PassedAnswer, PassedWrite } from "./messages.js";
import type { Turn } from "./turn.js";

import { callable } from "./answers.js";
import { unansweredCall } from "./unanswered.js";

/** How often a watched write is asked after, in a process that does not run sync. */
const ASK_EVERY = Temporal.Duration.from({ milliseconds: 250 });

export interface RoutedApiDeps {
  readonly turn: Turn<Answering>;
  readonly ask: Ask;
  readonly procedures: Router;
  /** Whoever the calls are made as; absent, the server itself. */
  readonly as?: AuthUser;
}

/** The write ledger of the process that runs sync, read from another. */
const passedLedger = (ask: Ask): StatusLedger => ({
  get: (id) => Result.tryPromise({ try: () => ask("write", id, { safe: true }), catch: failed }),
  vouches: (peer, seq) =>
    Result.tryPromise({ try: () => ask("vouches", { peer, seq }, { safe: true }), catch: failed }),
  onChange: (listener) => {
    const timer = setInterval(listener, ASK_EVERY.total("milliseconds"));
    return () => clearInterval(timer);
  },
});

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a cause is whatever was thrown
const failed = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause));

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unknown-type-aliases, anti-slop/no-unsafe-dictionary-type -- every `input` is a call's own argument on its way to its procedure's schema in the process that runs it; `DeviceApi<R>` types each leaf for its caller */
type Leaf = ((input: unknown) => unknown) | { readonly [name: string]: Leaf };

const handle = (ask: Ask, write: PassedWrite): Write<unknown> => ({
  ...createDeviceWrite(
    { ledger: () => passedLedger(ask), server: () => write.server },
    // SAFETY: the id names the write in the ledger, which is all this one is read for
    { data: write.data, eventId: write.id as never, operationId: write.id, hlcMs: write.atMs },
    write.partition,
  ),
  changes: write.changes,
});

/**
 * The app's procedures, run wherever sync runs. In the process that runs it each call is that
 * server's own, untouched. In any other it is made there and its result brought back: the rows,
 * the write with its status, or the failure under its own class.
 *
 * What a call's result holds crosses as data, so an instance of a class of the app's own, made
 * by a handler, arrives as its fields.
 */
export function routedApi<R extends Router>(deps: RoutedApiDeps): DeviceApi<R, "explicit"> {
  const { turn, ask, procedures, as } = deps;
  const own = (path: string) => {
    const server = turn.now()?.built;
    if (server === undefined) return undefined;
    return callable(as === undefined ? server.api : server.as(as), path);
  };
  const passed = async (
    path: string,
    input: unknown,
    how: { readonly rehearse: boolean; readonly safe: boolean },
  ): Promise<ResultType<unknown, Error>> => {
    const { rehearse, safe } = how;
    const asked: ResultType<PassedAnswer, Error> = await Result.tryPromise({
      try: () => ask("api", { path, input, as, rehearse }, { safe }),
      catch: (cause) => unansweredCall(path, failed(cause)),
    });
    return asked.andThen((ended) => {
      if ("error" in ended) return Result.err(ended.error);
      return Result.ok<unknown, Error>("write" in ended ? handle(ask, ended.write) : ended.value);
    });
  };
  /** A question that changes nothing: made where sync runs when it is awaited, and not before. */
  const question = (path: string, input: unknown, rehearse: boolean) => {
    const elsewhere = (): never =>
      panic(
        `${path} is watched live only in the process that runs sync: await it, or watch it from a watchdog, which that process runs`,
      );
    return {
      "~mesh": {
        key: JSON.stringify([path, input ?? null]),
        live: elsewhere,
        settled: () => Promise.resolve(),
        onUnsettled: elsewhere,
        onActive: elsewhere,
        subscribe: elsewhere,
        client: turn,
      },
      /* oxlint-disable-next-line unicorn/no-thenable -- a read is awaited to run it, and nothing runs when it is built */
      then: ((onFulfilled, onRejected) =>
        passed(path, input, { rehearse, safe: true }).then(
          onFulfilled,
          onRejected,
        )) satisfies PromiseLike<ResultType<unknown, Error>>["then"],
    };
  };
  const build = (node: Router, prefix: string): Leaf => {
    const out: { [name: string]: Leaf } = {};
    for (const [name, child] of Object.entries(node)) {
      const path = prefix === "" ? name : `${prefix}.${name}`;
      if (!isDef(child)) out[name] = build(child, path);
      else if (child.kind === "query")
        out[name] = (input) => own(path)?.(input) ?? question(path, input, false);
      else {
        const run = (input: unknown) =>
          own(path)?.(input) ?? passed(path, input, { rehearse: false, safe: false });
        const can = (input: unknown) => own(path)?.can?.(input) ?? question(path, input, true);
        out[name] = answersCan(child) ? Object.assign(run, { can }) : run;
      }
    }
    return out;
  };
  // SAFETY: `build` walks the router `DeviceApi<R, M>` maps, leaf for leaf
  return build(procedures, "") as DeviceApi<R, "explicit">;
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unknown-type-aliases, anti-slop/no-unsafe-dictionary-type */
