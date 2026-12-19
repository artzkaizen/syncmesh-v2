import type { Result as ResultType } from "@syncmesh/result";

import { Result, TaggedError, isTaggedError } from "@syncmesh/result";

import type { DeclaredErrors } from "../procedures.js";

import {
  InputInvalid,
  NoActivePartition,
  NotAllowed,
  NothingWritten,
  ServerUnreachable,
  SignedOut,
  StoreFailed,
} from "../errors.js";
import { appError } from "../outcome.js";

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
export type WriteError<E = never> = ReadError<E> | NothingWritten;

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
 * A failed call as the value its result type names: one of section 5.7's tags, or a failure the
 * procedure declared.
 *
 * @throws The failure itself when it is neither: a body that threw something it never declared.
 */
export const named = <E extends Error>(
  def: { readonly errors?: DeclaredErrors | undefined },
  error: Error,
): ResultType<never, E> => {
  const own = appError(error);
  const tag = isTaggedError(own) ? String(own._tag) : undefined;
  const known =
    tag !== undefined && (NAMED.has(tag) || tag in (def.errors ?? {})) ? own : renamed(own);
  if (known === undefined) throw own;
  // SAFETY: `known` carries a tag of the table or one `def` declared, which is what `E` unions
  return Result.err(known as E);
};

export {
  InputInvalid,
  NoActivePartition,
  NotAllowed,
  NothingWritten,
  ServerUnreachable,
  SignedOut,
  StoreFailed,
};
