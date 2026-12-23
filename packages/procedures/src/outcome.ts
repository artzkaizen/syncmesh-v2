import { CheckRefused, PolicyDenied, RowWithheld, RulesUnreadable } from "@syncmesh/engine";
import { isTaggedError, type Result } from "@syncmesh/result";
import { ruleWords } from "@syncmesh/schema";
import { WriteTooLarge } from "@syncmesh/storage";

import type { ProcedureDef } from "./procedures.js";
import type { CallOutcome } from "./wire.js";

import { Invalid, NeedsUpdate, NotAllowed, StoreFailed } from "./errors.js";

/**
 * A refusal the caller's own rules made, found under Drizzle's wrapper: the capture throws
 * `PolicyDenied` as itself, and Drizzle re-throws it as the `cause` of its own error. One step
 * and one known shape, so somebody else's failure never reads as this caller's refusal.
 */
const policyRefusal = (error: Error): PolicyDenied | undefined => {
  if (error instanceof PolicyDenied) return error;
  return error.cause instanceof PolicyDenied ? error.cause : undefined;
};

/** The same, for a tagged error a body threw inside a transaction and Drizzle wrapped. */
const tagged = (error: Error): Error =>
  !isTaggedError(error) && error.cause instanceof Error && isTaggedError(error.cause)
    ? error.cause
    : error;

/**
 * The kind of partition a write was refused for not being in, where that is why it failed:
 * `"user"` for a table that is its caller's own.
 */
export const refusedKind = (error: Error): string | undefined => {
  const own = tagged(error);
  return isTaggedError(own) && own._tag === "WrongPartition" && "expected" in own
    ? String(own.expected)
    : undefined;
};

/** The engine's refusal as the one an app reads: the rule that failed, in the schema's own words. */
const notAllowed = (denied: PolicyDenied): NotAllowed => {
  const failed = denied.because?.map((step) => ruleWords(step.node)).join(", ");
  if (failed === undefined || denied.rule === undefined)
    return new NotAllowed({
      rule: `${denied.op} on ${denied.table}`,
      message: `${denied.op} on ${denied.table} is not allowed: ${denied.message}`,
    });
  return new NotAllowed({
    rule: failed,
    message: `${denied.op} on ${denied.table} is not allowed: its ${denied.rule.entry} rule asks for ${failed}`,
  });
};

/** A table's check, in the words it was written in: there `row` is the row as the write leaves it. */
const invalid = ({ table, because, message }: CheckRefused): Invalid => {
  // a file its column does not take: a rule of the declaration, and the engine says which
  if (because.length === 0) return new Invalid({ rule: "files", message });
  const rule = because
    .map((step) => ruleWords(step.node).replaceAll(/\bnext\./g, "row."))
    .join(", ");
  return new Invalid({
    rule,
    message: `a row of ${table} would break its check, which asks for ${rule}`,
  });
};

/**
 * A failure under the tag an app is told about (section 5.7 of `plan/api-redesign.md`): a rule's
 * refusal is `NotAllowed` and a check's is `Invalid`, as is a row written for another partition than the call's, and a
 * failed database is `StoreFailed`. Anything else is already itself.
 */
export const appError = (error: Error): Error => {
  const denied = policyRefusal(error);
  if (denied !== undefined) return notAllowed(denied);
  const own = tagged(error);
  if (own instanceof CheckRefused) return invalid(own);
  if (own instanceof RowWithheld) return new NotAllowed({ rule: own.kind, message: own.message });
  if (own instanceof WriteTooLarge)
    return new Invalid({ rule: "limits.write", message: own.message });
  if (own instanceof RulesUnreadable) return new NeedsUpdate({ message: own.message });
  // a row belongs to the partition its call is about: the app neither names another nor moves it
  if (isTaggedError(own) && own._tag === "WrongPartition")
    return new NotAllowed({
      rule: "a row is in the partition its call is about",
      message: own.message,
    });
  if (isTaggedError(own) && own._tag === "StoreFailure")
    return new StoreFailed({ message: own.message, cause: own });
  return own;
};

/** The tags that are a "no" from any kind of procedure, beside the errors one declares. */
const REFUSALS = new Set([
  "InputInvalid",
  "NothingWritten",
  "InvalidPartitionKey",
  "NotAllowed",
  "Invalid",
  "NeedsUpdate",
  "SignedOut",
  "NoActivePartition",
]);

/** Whether a failure is the procedure saying no, and as which error. */
const refusal = (error: Error, def: ProcedureDef): Error | undefined => {
  if (def.legacy === true) {
    const denied = policyRefusal(error);
    if (denied !== undefined) return denied;
  }
  if (!isTaggedError(error)) return undefined;
  const tag = String(error._tag);
  // the earlier grammar let only a gate declare failures
  const declared = def.legacy === true && def.kind !== "authority" ? undefined : def.errors;
  return REFUSALS.has(tag) || (declared !== undefined && tag in declared) ? error : undefined;
};

/** How one call ended: answered, refused by the procedure, or failed. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- an answer is whatever the procedure returned
export const ended = (answered: Result<unknown, Error>, def: ProcedureDef): CallOutcome => {
  if (answered.isOk()) return { outcome: "answered", data: answered.value };
  const error = def.legacy === true ? answered.error : appError(answered.error);
  const refused = refusal(error, def);
  return refused === undefined
    ? { outcome: "failed", error }
    : { outcome: "refused", error: refused };
};
