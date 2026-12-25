import type { Principal } from "@syncmesh/engine";
import type { Result as ResultType } from "@syncmesh/result";
import type { RoleSet, StandardSchemaV1 } from "@syncmesh/schema";

import { ABILITIES, withoutAbilities } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import type { ProcedureDef } from "./procedures.js";

import { NoActivePartition, NotAllowed, SignedOut } from "./errors.js";
import { idsKnown, keyFrom, partitionField, partitionKinds } from "./partition-path.js";
import { validate } from "./validate.js";

export { partitionField } from "./partition-path.js";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- a call's input arrives unparsed and the partition it is about has to be settled before the schema that owns its shape can run; nothing is trusted from it, since naming a partition grants nothing */

/**
 * Which partition of each kind somebody is working in, keyed by the field a call would name it
 * with: `{ organizationId: "acme" }`. A call that passes no id is about the one named here.
 */
export type ActivePartitions = Readonly<Record<string, string | undefined>>;

/** Whoever is acting, as a handler is handed them: `{ id, role, …schema.user }`. */
export interface ActingUser {
  readonly id: string;
  readonly role: string | undefined;
  readonly [field: string]: unknown;
}

/** What settles who a body's `user` is: the roles of its partition, and what the schema says is known about a user. */
export interface ActingFacts {
  /** The roles of the partition the procedure is in; absent for a procedure in none. */
  readonly roles?: RoleSet | undefined;
  /** `schema.user`; absent, a user is their id and role. */
  readonly user?: StandardSchemaV1 | undefined;
}

/** Whether somebody must be acting: only a partition with roles asks for one. */
export const needsUser = (facts: ActingFacts): boolean => (facts.roles?.names.length ?? 0) > 0;

/**
 * The `user` of one call. In a partition with roles there is always one, holding a role there:
 * nobody acting is `SignedOut`, and somebody with no role and no abilities in it is `NotAllowed`. Elsewhere,
 * nobody acting is `undefined`.
 */
export function resolveUser(
  facts: ActingFacts,
  principal: Principal | undefined,
): ResultType<ActingUser | undefined, SignedOut | NotAllowed> {
  const needed = needsUser(facts);
  // a server names nobody as an empty account; a device with no session has no principal at all
  if (principal === undefined || principal.account === "")
    return needed
      ? Result.err(new SignedOut({ message: "nobody is signed in, and this call acts as a user" }))
      : Result.ok(undefined);
  if (needed && principal.role === undefined && !Object.hasOwn(principal.claims, ABILITIES))
    return Result.err(
      new NotAllowed({
        rule: "a role in this partition",
        message: `${principal.account} holds no role in the partition this call is about`,
      }),
    );
  const known = validate<Record<string, unknown>>(facts.user, withoutAbilities(principal.claims));
  if (known.isErr())
    return Result.err(
      new SignedOut({
        message: `the access of ${principal.account} does not carry what the schema says is known about a user (${known.error.message}): sign in again`,
      }),
    );
  const vouched = facts.user === undefined ? {} : known.value;
  return Result.ok({ ...vouched, id: principal.account, role: principal.role });
}

/** The ids some fields hold of a partition and of the ones around it. */
const pick = (fields: Record<string, unknown>, path: readonly string[]) =>
  Object.fromEntries(path.map((kind) => [partitionField(kind), fields[partitionField(kind)]]));

/**
 * The input of a call with the partition it is about filled in: the id the caller passed, or
 * else the active one. A partition within others is named by its own id: the ids around it are
 * found among the partitions its caller is in (`known`), or are the active ones. With none, the call is refused with `NoActivePartition`.
 */
export function resolvePartition(
  path: string,
  def: ProcedureDef,
  input: unknown,
  active: ActivePartitions = {},
  known: readonly string[] = [],
): ResultType<unknown, NoActivePartition> {
  if (def.partition === undefined) return Result.ok(input);
  const kinds = partitionKinds(def);
  const field = partitionField(def.partition);
  const given =
    typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  if (keyFrom(kinds, given) !== undefined) return Result.ok(input);
  const own = given[field];
  const settled =
    typeof own === "string"
      ? // the workspace was named and its organization was not: a workspace is in one, for good
        { ...active, ...idsKnown(kinds, own, known), ...given }
      : { ...given, ...pick(active, kinds) };
  if (keyFrom(kinds, settled) !== undefined)
    return Result.ok({ ...given, ...pick(settled, kinds) });
  return Result.err(
    new NoActivePartition({
      partition: def.partition,
      message: `${path} is about one ${def.partition}, and none is active: choose one with the auth library, or pass ${field}`,
    }),
  );
}

/** A call's input, settled and parsed: what the body reads, and what names the partition. */
export interface ParsedCall<I> {
  /** The input as sent, with the partition's id filled in. */
  readonly sent: unknown;
  /** The same, through the procedure's schema. */
  readonly parsed: I;
}

/** {@link resolvePartition}, then the procedure's own schema. */
export const parseCall = <I>(
  path: string,
  def: ProcedureDef,
  input: unknown,
  active?: ActivePartitions,
  known?: readonly string[],
): ResultType<ParsedCall<I>, Error> =>
  resolvePartition(path, def, input, active, known).andThen((sent) =>
    validate<I>(def.schema, sent).map((parsed) => ({ sent, parsed })),
  );

/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
