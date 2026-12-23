/* oxlint-disable anti-slop/no-unknown-parameters -- an input kept beside a write on its way back to its procedure's schema, which is the parser */

import type { Result as ResultType } from "@syncmesh/result";

import type { Router } from "../procedures.js";
import type { ActiveMode, DeviceApi } from "./call-types.js";
import type { WriteError } from "./errors.js";
import type { Write } from "./write.js";

import { isDef } from "../procedures.js";

/** One write of the app's, as `client.api` calls it. */
type Written = (input: unknown) => Promise<ResultType<Write<unknown>, WriteError>>;

/** The client's api as a path is looked up in it: calls, under the router's own nesting. */
interface Calls {
  readonly [name: string]: Calls | Written;
}

/**
 * Calls one of the app's writes by its path, as `"notes.add"`: what makes a refused write again.
 * Answers `undefined` for a path the app has no write at, as after a release that renamed it.
 */
export const writeAgain =
  <R extends Router, M extends ActiveMode>(procedures: R, api: DeviceApi<R, M>) =>
  (path: string, input: unknown): ReturnType<Written> | undefined => {
    let declared: Router | Router[string] | undefined = procedures;
    // SAFETY: the client's api has the router's own nesting, leaf for leaf
    let called: Calls | Written | undefined = api as Calls;
    for (const name of path.split(".")) {
      if (declared === undefined || isDef(declared) || called instanceof Function) return undefined;
      declared = declared[name];
      called = called?.[name];
    }
    const isWrite = declared !== undefined && isDef(declared) && declared.kind === "mutation";
    return isWrite && called instanceof Function ? called(input) : undefined;
  };
