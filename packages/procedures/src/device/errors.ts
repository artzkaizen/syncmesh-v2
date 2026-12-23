import type { Logger } from "@syncmesh/engine";
import type { Result as ResultType } from "@syncmesh/result";

import { ForeignTagged, Result, TaggedError, isTaggedError } from "@syncmesh/result";

import type { DeclaredErrors } from "../procedures.js";

import {
  InputInvalid,
  NoActivePartition,
  NotAllowed,
  Invalid,
  NeedsUpdate,
  NothingWritten,
  ServerUnreachable,
  SignedOut,
  StoreFailed,
} from "../errors.js";
import { appError, refusedKind } from "../outcome.js";
import { UNHANDLED } from "../wire.js";

/** A bounded wait ran out before what it waited for happened. Not a failure of the write. */
export class NotYet extends TaggedError("NotYet")<{
  message: string;
}> {}

/** The server checked a write and turned it away; `reason` is the tag and sentence of its status. */
export class Refused extends TaggedError("Refused")<{
  readonly reason: { readonly tag: string; readonly message: string };
  message: string;
}> {}

/** One failure a procedure declared with `.errors({ … })`, as its caller's result carries it. */
export interface DeclaredFailure<Tag extends string> extends Error {
  readonly _tag: Tag;
}

/** Every failure a procedure declared, as a union of tagged errors; `never` when it declared none. */
export type Declared<E extends DeclaredErrors> = {
  readonly [K in keyof E & string]: DeclaredFailure<K>;
}[keyof E & string];

/**
 * What a read can fail with.
 *
 * @typeParam E - The failures the procedure itself declared.
 */
export type ReadError<E = never> =
  | InputInvalid
  | NotAllowed
  | SignedOut
  | NoActivePartition
  | ServerUnreachable
  | StoreFailed
  | E;

/**
 * What a write, or its rehearsal, can fail with.
 *
 * @typeParam E - The failures the procedure itself declared.
 */
export type WriteError<E = never> = ReadError<E> | NothingWritten | Invalid | NeedsUpdate;

/**
 * What a call to a `.server()` procedure can fail with.
 *
 * @typeParam E - The failures the procedure itself declared.
 */
export type CallError<E = never> = WriteError<E>;

/** The tags of section 5.7's table: a failure under one of these is a value, never a throw. */
const NAMED = new Set([
  "InputInvalid",
  "NotAllowed",
  "Invalid",
  "NeedsUpdate",
  "SignedOut",
  "NoActivePartition",
  "ServerUnreachable",
  "NothingWritten",
  "StoreFailed",
]);

/** The engine's refusals that mean this device holds no access to the partition it wrote to. */
const NO_ACCESS = new Set([
  "NoGrant",
  "GrantRevoked",
  "GrantStale",
  "GrantDeviceMismatch",
  "PartitionNotGranted",
  "ReadOnlyPartition",
  "PartitionSealed",
]);

/** Whether a failure is Drizzle's wrapper around a statement the database refused. */
const isQueryFailure = (error: Error): boolean =>
  error.name === "DrizzleQueryError" || ("query" in error && "params" in error);

/** One engine failure under the tag an app is told about, or `undefined` for one with no such tag. */
const renamed = (error: Error): Error | undefined => {
  if (!isTaggedError(error))
    return isQueryFailure(error)
      ? new StoreFailed({ message: error.message, cause: error })
      : undefined;
  const tag = String(error._tag);
  if (NO_ACCESS.has(tag))
    return new NotAllowed({
      rule: "access to this partition",
      message: `this device holds no access that covers the write: ${error.message}`,
    });
  if (tag === "InvalidPartitionKey") return new InputInvalid({ message: error.message });
  if (tag === "AuthorityUnreachable" && "path" in error)
    return new ServerUnreachable({ path: String(error.path), message: error.message });
  return undefined;
};

/**
 * What a write fails as while nobody is signed in, where it failed for having no access or for
 * touching a table that is its caller's own: there is nobody for it to be written as.
 */
export const nobodys = (path: string, error: Error): SignedOut | undefined => {
  const own = appError(error);
  const lacks =
    refusedKind(error) === "user" || (isTaggedError(own) && NO_ACCESS.has(String(own._tag)));
  return lacks
    ? new SignedOut({
        message: `${path} writes as whoever is signed in, and nobody is: ${own.message}`,
      })
    : undefined;
};

/** What a failure that is in no table is told as, with what was thrown as its cause. */
export type Undeclared = (thrown: Error) => Error;

/**
 * A body on this device threw what it never declared: a fault in the body. It is said in the
 * client's log at `error`, with what was thrown, every time. Section 5.7 has no tag of its own
 * for it, so the value is a `StoreFailed` whose sentence says it is the body and not the
 * database: nothing the call did was kept.
 */
export const bodyFailed =
  (path: string, log: Pick<Logger, "error">): Undeclared =>
  (thrown) => {
    log.error("procedure.call", `${path} threw something its procedure never declared`, {
      fields: { name: path, outcome: "failed" },
      cause: thrown,
    });
    return new StoreFailed({
      message: `${path} failed in its own body, not in this device's database: the body threw ${thrown.name} ("${thrown.message}"), which the procedure never declared. Nothing the call did was kept`,
      cause: thrown,
    });
  };

/**
 * The server could not answer a call and named no failure of the procedure's. Section 5.7 has no
 * tag of its own for that, so it is told as `ServerUnreachable`, in a sentence that says which it
 * was: the body on the server throwing what it never declared, or no usable answer at all.
 */
export const serverFailed =
  (path: string): Undeclared =>
  (thrown) =>
    new ServerUnreachable({
      path,
      message:
        thrown instanceof ForeignTagged && thrown.tag === UNHANDLED
          ? `${path} reached the server, and its body there threw something the procedure never declared: a fault in the server's code, not a lost connection. The server's log has what was thrown`
          : `${path} was not answered: the server failed, and said only "${thrown.message}"`,
    });

/**
 * A failed call as the value its result type names: one of section 5.7's tags, or a failure the
 * procedure declared. Every call settles as a value: a failure that is neither is told as
 * `undeclared` says.
 */
export const named = <E extends Error>(
  def: { readonly errors?: DeclaredErrors | undefined },
  error: Error,
  undeclared: Undeclared,
): ResultType<never, E> => {
  const own = appError(error);
  const tag = isTaggedError(own) ? String(own._tag) : undefined;
  const known =
    tag !== undefined && (NAMED.has(tag) || tag in (def.errors ?? {})) ? own : renamed(own);
  // SAFETY: a tag of the table, one `def` declared, or the table's nearest for a failure in neither: what `E` unions
  return Result.err((known ?? undeclared(own)) as E);
};

export {
  InputInvalid,
  NoActivePartition,
  NotAllowed,
  Invalid,
  NeedsUpdate,
  NothingWritten,
  ServerUnreachable,
  SignedOut,
  StoreFailed,
};
