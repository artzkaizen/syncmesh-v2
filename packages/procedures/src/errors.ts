import { TaggedError } from "@syncmesh/result";

/**
 * The failures this layer mints itself (§2.7).
 *
 * The wire half was already right: `wireError` sends `{ _tag, message, ...fields }` and the
 * client revives the class the caller declared, with `ForeignTagged` for a tag outside its
 * catalog. What was still flattened was nearer than the wire — the places `api.ts` and `http.ts`
 * reached for a bare `new Error(message)` and handed a caller a string to read instead of a tag
 * to match on.
 *
 * A handler's own throw still rides as itself: a declared procedure error is already tagged, and
 * one this layer did not model has nothing truer to become.
 */

/**
 * The input did not satisfy the procedure's schema — the issues, joined, in `message`.
 *
 * A `TaggedError` rather than the `TypeError` this replaces, because a bad input is not a defect
 * in the program: it is the ordinary answer to a form, and a call site wants to branch on it
 * without reading prose.
 */
export class InputInvalid extends TaggedError("InputInvalid")<{
  message: string;
}> {}

/**
 * An input schema that validates asynchronously.
 *
 * Separate from {@link InputInvalid} because it is the other kind of wrong: the *schema* is
 * unusable, not the value. Nothing a caller does fixes it, so it reads as what it is — a
 * definition mistake found at the first call rather than a rejected input.
 */
export class SchemaNotSynchronous extends TaggedError("SchemaNotSynchronous")<{
  message: string;
}> {}

/**
 * The mutation ran, committed, and staged no change — so there is no event to report.
 *
 * This is `research/api-friction.md`'s sixth finding, which the tracker hit and worked around:
 * an `onConflictDoNothing` stages nothing on the second tap, and the call used to come back
 * `Err("mutation wrote nothing: no event to report")`. Honest, and it made **idempotence
 * unexpressible** — a caller could not tell *already done* from *failed*, because both were a
 * string in an untagged error.
 *
 * With a tag it is a branch: `NothingWritten` means the write was a no-op against state that
 * already said what it wanted, which for an idempotent mutation is success.
 */
export class NothingWritten extends TaggedError("NothingWritten")<{
  /** `"issues.create"` — which procedure staged nothing. */
  readonly path: string;
  message: string;
}> {}

/**
 * An `.authority()` call with no way to reach an authority.
 *
 * An authority call needs a route to the authority **now**, and a route counts hops — a phone
 * with no internet standing beside a peer that has it is routable. This is the other case: no
 * path exists at all, so the call fails immediately and typed, the way every RPC ever has.
 * Durable intent is a `.handler` mutation writing a request row; the mesh already has exactly
 * one park-and-deliver system and a queued RPC would be a second.
 */
export class AuthorityUnreachable extends TaggedError("AuthorityUnreachable")<{
  readonly path: string;
  message: string;
}> {}

/**
 * The server has no body bound for a gate the router declares.
 *
 * A deployment mistake, not a caller's: the shared chain declared `.authority()` and the process
 * answering for it was built without the `*.server.ts` half.
 */
export class NoBodyBound extends TaggedError("NoBodyBound")<{
  readonly path: string;
  message: string;
}> {}

/**
 * A rule of the schema refused. `rule` is the part that failed, in the words a table's `allow`
 * block is written in: `user.role("admin")`, `eq(row.authorId, user.id)`.
 */
export class NotAllowed extends TaggedError("NotAllowed")<{
  readonly rule: string;
  message: string;
}> {}

/**
 * The row would break what its table's `check` says is true of every row. `rule` is the part that
 * failed, in the words the check is written in. No role lets it through.
 */
export class Invalid extends TaggedError("Invalid")<{
  readonly rule: string;
  message: string;
}> {}

/**
 * The organization's published rules use something this build cannot judge, so it may read there
 * and not write. A newer build of the app may.
 */
export class NeedsUpdate extends TaggedError("NeedsUpdate")<{
  message: string;
}> {}

/** Nobody is acting where somebody must be: no session, or access that says too little. */
export class SignedOut extends TaggedError("SignedOut")<{
  message: string;
}> {}

/**
 * The call is about one partition of a kind, named none, and none is active. The remedy is in
 * the sentence: choose one with the auth library, or pass its id.
 */
export class NoActivePartition extends TaggedError("NoActivePartition")<{
  /** The partition's name: `organization`. */
  readonly partition: string;
  message: string;
}> {}

/**
 * A `.server()` call with no connection to the server. It fails at once, like `fetch`; nothing
 * is queued.
 */
export class ServerUnreachable extends TaggedError("ServerUnreachable")<{
  /** `"rooms.reserve"`: the procedure that was called. */
  readonly path: string;
  message: string;
}> {}

/** The database under the call failed. */
export class StoreFailed extends TaggedError("StoreFailed")<{
  message: string;
  // oxlint-disable-next-line anti-slop/no-unknown-type-aliases -- a cause is whatever the driver threw
  cause?: unknown;
}> {}

/** The failures a procedure declares by name; each crosses the wire as its own tag. */
type Declared = Readonly<Record<string, { readonly message?: string }>>;

/** Makes one declared failure, with its own sentence or another. */
type Thrower = (over?: { readonly message?: string }) => Error;

/** One maker per declared failure: `throw errors.RoomTaken()`. */
export type Throwers<E extends Declared = Declared> = { readonly [K in keyof E]: Thrower };

/** One thrower per declared error name; a thrown one is the procedure's own refusal. */
export const createThrowers = (declared: Declared = {}): Throwers =>
  Object.fromEntries(
    Object.entries(declared).map(([tag, spec]) => [
      tag,
      ((over) =>
        new (TaggedError(tag))({
          message: over?.message ?? spec.message ?? tag,
        })) satisfies Thrower,
    ]),
  );

/** A thrower's failure as the `Error` a `Result` carries; a bare value is wrapped, never lost. */
export const asError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause));
