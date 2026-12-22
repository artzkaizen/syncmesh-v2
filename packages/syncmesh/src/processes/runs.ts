import type { Logger } from "@syncmesh/engine";
import type { OwnedRun } from "@syncmesh/postgres";
import type { Auth } from "@syncmesh/procedures";

import { authHooks } from "@syncmesh/procedures/internal";
import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { Answering } from "./answers.js";

/** How long a server that lost its place is given to stop what it was doing. */
const STOP_WITHIN = Temporal.Duration.from({ seconds: 5 });

/** The server as `createServer` of `@syncmesh/procedures` builds it, with the app's calls on it. */
export type Opened = Omit<Answering, "recheck"> & { readonly close: () => Promise<void> };

export interface RunsDeps<B extends Opened> {
  readonly auth: Auth;
  /** Opens the server from the database, as one run, with the sign-in as it is given here. */
  readonly open: (run: OwnedRun, auth: Auth) => Promise<B>;
  readonly log: Logger;
}

/** Opens the server for one run of its owner, and stops it. */
export function createRuns<B extends Opened>({ auth, open, log }: RunsDeps<B>) {
  const { everyPartition } = authHooks(auth);
  return {
    /** The sign-in's own changes are heard once for the whole process, not once per run. */
    open: async (run: OwnedRun) => {
      let recheck = (_user: string): Promise<void> => Promise.resolve();
      const { active } = auth;
      const signIn = {
        user: (request) => auth.user(request),
        memberships: (user) => auth.memberships(user),
        ...(active !== undefined && { active: active.bind(auth) }),
        "~auth": {
          ...(everyPartition === true && { everyPartition }),
          listen: (_access, facts) => {
            ({ recheck } = facts);
            return () => undefined;
          },
        },
      } satisfies Auth;
      const built = await open(run, signIn);
      return Object.assign(built, { recheck: (user: string) => recheck(user) });
    },
    shut: async (built: B, how: "clean" | "lost"): Promise<void> => {
      const stop = async (): Promise<void> => {
        // its devices first: the sooner they are hung up on, the sooner they join the next owner
        if (how === "lost") await built.custody?.close();
        await built.close();
      };
      const stopping = Result.tryPromise(stop);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, STOP_WITHIN.total("milliseconds"), undefined);
      });
      const stopped = await (how === "lost" ? Promise.race([stopping, late]) : stopping);
      clearTimeout(timer);
      if (stopped === undefined)
        log.warn(
          "server.owner",
          "the server this process ran is still stopping; it writes nothing",
        );
      if (stopped?.isErr() === true)
        log.warn("server.owner", "the server this process ran did not stop cleanly", {
          cause: stopped.error,
        });
    },
  };
}
