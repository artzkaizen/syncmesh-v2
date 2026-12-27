import type { Result as ResultType } from "@syncmesh/result";

import { Result } from "@syncmesh/result";

import { StoreFailed, asError } from "../errors.js";

/** What says whether a device's copy can be used, and when that changes. */
export interface UsableDeps {
  /** Resolves when the copy is open; rejects when it could not open. */
  readonly ready: Promise<void>;
  /** Why the copy is not going to open by itself, once that is known. */
  readonly why: () => string | undefined;
  /** Calls back when {@link UsableDeps.why} may read differently. Returns the way to stop. */
  readonly watch: (listener: () => void) => () => void;
}

/**
 * Whether a device's copy can be used, as every call asks before it runs. It resolves when the
 * copy is open, and at once with `StoreFailed` and the reason where the copy is not going to
 * open by itself: no call waits on a server that may never answer.
 */
export const createUsable =
  (deps: UsableDeps) =>
  (_scope?: string): Promise<ResultType<void, StoreFailed>> =>
    new Promise((resolve) => {
      let stop = (): void => undefined;
      const settle = (result: ResultType<void, StoreFailed>): void => {
        stop();
        resolve(result);
      };
      const look = (): void => {
        const why = deps.why();
        if (why !== undefined)
          settle(
            Result.err(new StoreFailed({ message: `this device's copy is not open: ${why}` })),
          );
      };
      stop = deps.watch(look);
      void deps.ready.then(
        () => settle(Result.ok(undefined)),
        (cause: unknown) =>
          settle(
            Result.err(
              new StoreFailed({
                message: `this device's copy could not open: ${asError(cause).message}`,
                cause,
              }),
            ),
          ),
      );
      look();
    });
