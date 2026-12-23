import type { Principal } from "@syncmesh/engine";
import type { Result as ResultType } from "@syncmesh/result";

import { principalWithin } from "@syncmesh/engine";
import { ABILITIES, heldAbilities } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import type { ActivePartitions } from "../acting.js";
import type { Acting } from "../binding.js";
import type { ProcedureDef } from "../procedures.js";

import { outsiderRefusal } from "../caller.js";
import { keyFrom, partitionField, partitionKinds } from "../partition-path.js";
import { procedureScope } from "../scope.js";

/* oxlint-disable anti-slop/no-unknown-parameters -- `input` is a call's own argument, read here only for the id of the partition it is about, which grants nothing */

/** Somebody the server makes calls as, and what they may do as each call is made. */
export interface NamedActor {
  readonly principal: Principal;
  /** Who they are now, asked again for every call: a membership may have ended since the last. */
  readonly lookUp: (input: unknown) => Promise<ResultType<Acting, Error>>;
}

/**
 * Who one call about `partition` runs as, nothing where that is the device's own session, once
 * this copy can be used for it. Somebody named is looked up and held to the partition before the
 * copy takes it up: a name in an input is a claim, and opens nothing.
 */
export const createOpening =
  <E extends Error>(
    named: NamedActor | undefined,
    usable: (partition: string | undefined) => Promise<ResultType<void, E>>,
  ) =>
  async (
    partition: string | undefined,
    input: unknown,
  ): Promise<ResultType<Acting | undefined, Error>> => {
    if (named === undefined) return (await usable(partition)).map(() => undefined);
    const who = await named.lookUp(input);
    if (who.isErr()) return who;
    const refused = outsiderRefusal(who.value(partition), partition);
    if (refused !== undefined) return Result.err(refused);
    return (await usable(partition)).map(() => who.value);
  };

/** Who a read is built as before anybody is looked up: somebody named is no member of anything yet. */
export const actingBefore = (named: NamedActor | undefined): Acting | undefined =>
  named && ((scope) => principalWithin(named.principal, scope));

/**
 * What a question's answer depends on beside its input: the active partition it falls back to,
 * and who is asking with which role in the partition it is about, because the rules answer by both.
 */
export const askedBy = (
  asking: Principal | undefined,
  def: ProcedureDef,
  input: unknown,
  active: ActivePartitions,
): readonly [active: string | null, who: readonly (string | null)[] | null] => {
  const { partition } = def;
  if (partition === undefined)
    return [null, asking === undefined ? null : [asking.account, asking.role ?? null]];
  const chosen = active[partitionField(partition)];
  const fallback = keyFrom(partitionKinds(def), active);
  const about = procedureScope([partition], def, input) ?? fallback;
  const within = asking && principalWithin(asking, about);
  const who = within && [
    within.account,
    within.role ?? null,
    ...(Object.hasOwn(within.claims, ABILITIES) ? [heldAbilities(within.claims).join()] : []),
  ];
  return [chosen ?? null, who ?? null];
};

/* oxlint-enable anti-slop/no-unknown-parameters */
