/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- this reads the *unvalidated* call input on purpose: the replica has to be chosen before the handler that owns the schema can run, so there is no parsed domain type to accept here yet. Nothing is trusted from it — a scope id is a claim checked by every peer that folds the event (ch. 3), and a field that is not a string is simply not a scope */

import type { MeshSchema } from "@syncmesh/client";

import type { ProcedureDef } from "./procedures.js";

import { keyFrom, partitionKinds } from "./partition-path.js";

/**
 * Which replica a call is about, read out of the call's own input.
 *
 * **Scope is input, never construction** (book ch. 3). A client is constructed once and knows no
 * tenant, workspace or shop: binding one at construction is rejected outright, because a scope id
 * is ordinary data and data changes without reconstruction. The shape the book keeps passes the
 * scope with every call — `client.products.list({ shopId })` — and this is the function that
 * reads it back out.
 *
 * The rule is the schema's own vocabulary and nothing invented beside it. A table declares
 * `partition: "shop"`, so a call that is about a shop carries `shopId`, and the replica is
 * `shop:<that value>`. Nothing is registered, nothing is configured, and a procedure that names
 * no scope is about the global tables — which is the honest reading, not a default.
 *
 * **A scope id in an input is a claim, never a capability.** Naming a shop grants nothing: every
 * peer that folds the resulting event checks the claim against the author's grants and the
 * schema's rules. That is exactly why scope may travel in an input at all.
 */

/**
 * Every partition kind the app's own tables actually live in.
 *
 * Read off the entries rather than the kind tree, because the tree declares what *may* exist and
 * the entries say what a call could be about. A kind nothing is stored in can never be the scope
 * of a read or a write.
 */
export const scopeKinds = (schema: MeshSchema): readonly string[] => [
  ...new Set(schema.entries.map((entry) => entry.partition)),
];

/** The kinds somebody can be working in, with the kinds around each, as `workingKeys` reads them. */
export const workedIn = (schema: MeshSchema) => ({
  kinds: scopeKinds(schema),
  kindPath: (kind: string): readonly string[] => schema.kindPath?.(kind) ?? [kind],
});

/**
 * The partition key one call of a procedure is about. A procedure says which kind with
 * `.partition(…)`, and its input carries that one's id by the time it runs; one that names no
 * partition is about none, whatever its input holds.
 */
export const procedureScope = (
  def: Pick<ProcedureDef, "partition" | "partitionPath">,
  input: unknown,
): string | undefined => {
  if (def.partition === undefined || typeof input !== "object" || input === null) return undefined;
  // SAFETY: narrowed to a non-null object above, and each id read from it is checked to be a text
  return keyFrom(partitionKinds(def), input as Record<string, unknown>);
};
