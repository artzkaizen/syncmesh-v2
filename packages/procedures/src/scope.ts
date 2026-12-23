/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- this reads the *unvalidated* call input on purpose: the replica has to be chosen before the handler that owns the schema can run, so there is no parsed domain type to accept here yet. Nothing is trusted from it — a scope id is a claim checked by every peer that folds the event (ch. 3), and a field that is not a string is simply not a scope */

import type { MeshSchema } from "@syncmesh/client";

import type { ProcedureDef } from "./procedures.js";

import { keyFrom, partitionField, partitionKinds } from "./partition-path.js";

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
 * The partition key this input names, or `undefined` for a call about global tables.
 *
 * Two scopes in one input is a caller asking for two replicas in one transaction, which is not a
 * thing a write can be; it is refused here rather than silently resolved to whichever kind the
 * schema happened to list first.
 */
export const callScope = (kinds: readonly string[], input: unknown): string | undefined => {
  if (typeof input !== "object" || input === null) return undefined;
  // SAFETY: narrowed to a non-null object above; every read below is guarded by its own
  // string check, so a field of any other shape simply does not name a scope
  const fields = input as Record<string, unknown>;
  const named = kinds.filter((kind) => typeof fields[partitionField(kind)] === "string");
  const [only, second] = named;
  if (second !== undefined)
    throw new Error(
      `this call names two scopes (${named.map(partitionField).join(", ")}): one call is about one replica`,
    );
  if (only === undefined) return undefined;
  return `${only}:${String(fields[partitionField(only)])}`;
};

/**
 * The partition key one call of a procedure is about. A procedure says which kind with
 * `.partition(…)`, and its input carries that one's id by the time it runs; one that names no
 * partition is about none, whatever its input holds. A `legacy` procedure is read the earlier
 * way: any partition id its input carries ({@link callScope}).
 */
export const procedureScope = (
  kinds: readonly string[],
  def: Pick<ProcedureDef, "partition" | "partitionPath" | "legacy">,
  input: unknown,
): string | undefined => {
  if (def.legacy === true) return callScope(kinds, input);
  if (def.partition === undefined || typeof input !== "object" || input === null) return undefined;
  // SAFETY: narrowed to a non-null object above, and each id read from it is checked to be a text
  return keyFrom(partitionKinds(def), input as Record<string, unknown>);
};

/**
 * The replica a call is about, as one function a caller can hold.
 *
 * The scope-reading stays behind this boundary so nothing outside has to take a raw `unknown`
 * just to route a call: a caller hands over how to open a replica, and gets back something it
 * can pass straight to a gate.
 */
export const createReplicaSelector = <H>(
  schema: MeshSchema,
  open: (scope: string | undefined) => H,
): ((input: unknown) => H) => {
  const kinds = scopeKinds(schema);
  return (input) => open(callScope(kinds, input));
};
