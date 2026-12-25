import type { Result as ResultType } from "@syncmesh/result";

import { ForeignTagged, Result } from "@syncmesh/result";

import type { ActivePartitions } from "../acting.js";
import type { AuthorityLink, DeclaredErrors } from "../procedures.js";
import type { ServerDef } from "./call-types.js";
import type { CallError } from "./errors.js";

import { parseCall } from "../acting.js";
import { ServerUnreachable, asError, createThrowers } from "../errors.js";
import { validate } from "../validate.js";
import { named, serverFailed } from "./errors.js";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- `input` is a call's own argument on its way to its procedure's schema, which is the parser, and the answer is what the procedure's output schema makes of what the server sent */

/**
 * One call of a `.server()` procedure: carried to the server, and answered as a value whatever
 * happens on the way. With no connection it fails at once, like `fetch`; nothing is queued.
 *
 * @param link What carries the call; absent on a device with no server.
 */
export async function callServer(
  link: AuthorityLink | undefined,
  path: string,
  def: ServerDef<never, unknown, DeclaredErrors>,
  input: unknown,
  { active, known }: { readonly active: ActivePartitions; readonly known: readonly string[] },
): Promise<ResultType<unknown, CallError>> {
  const call = parseCall<never>(path, def, input, active, known);
  if (call.isErr()) return named<CallError>(def, call.error, serverFailed(path));
  if (link === undefined)
    return Result.err(
      new ServerUnreachable({
        path,
        message: `${path} runs on the server, and this device has no connection to it`,
      }),
    );
  const asked = await Result.tryPromise({
    try: () => link(path, call.value.parsed, { requestId: crypto.randomUUID() }),
    catch: asError,
  });
  const answered = asked.andThen((inner) => inner);
  if (answered.isErr()) {
    // a failure the procedure declared comes back under its own tag: the link knows no procedure
    const raise =
      answered.error instanceof ForeignTagged
        ? createThrowers(def.errors)[answered.error.tag]
        : undefined;
    const said = raise?.({ message: answered.error.message }) ?? answered.error;
    return named<CallError>(def, said, serverFailed(path));
  }
  // answered anew: what came back carries the link's own failures in its type, which are not this call's
  if (def.output === undefined) return Result.ok(answered.value);
  const parsed = validate<unknown>(def.output, answered.value);
  return parsed.isErr()
    ? named<CallError>(def, parsed.error, serverFailed(path))
    : Result.ok(parsed.value);
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns */
