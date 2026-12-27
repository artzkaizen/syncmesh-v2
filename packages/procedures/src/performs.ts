import type { Principal } from "@syncmesh/engine";
import type { JsonValue } from "@syncmesh/kernel";
import type { Action } from "@syncmesh/schema";

import { policyContext } from "@syncmesh/engine";
import { evaluate, explain } from "@syncmesh/policy";
import { ruleWords } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";

import { NotAllowed } from "./errors.js";

/* oxlint-disable anti-slop/no-unknown-parameters -- a call's input, which its procedure's own schema has parsed: a rule reads what fields it has */
/** What a rule reads as `input.<field>`; a call with no object for an input has no fields. */
const inputFields = (input: unknown): Readonly<Record<string, JsonValue>> => {
  if (!(input instanceof Object) || Array.isArray(input)) return {};
  // SAFETY: a field that is no JSON value compares to nothing, so a rule about it fails
  return input as Readonly<Record<string, JsonValue>>;
};

/**
 * Why somebody may not carry out an action, by the action's own rule; `undefined` where they may.
 * The server asks it before a body runs and a device asks it for `can`, so a button that lights
 * up is a call that is let through.
 *
 * @param principal Whoever is asking, as they are in the partition the call is about.
 */
export function actionRefusal(
  action: Action,
  principal: Principal | undefined,
  input: unknown,
): NotAllowed | undefined {
  const at = Temporal.Now.instant().epochMilliseconds;
  const who = principal ?? { account: "", claims: {} };
  const context = {
    ...policyContext(who, action.partition.roles, undefined, undefined, at),
    input: inputFields(input),
  };
  if (evaluate(action.rule, context)) return undefined;
  const rule = explain(action.rule, context)
    .because.map((step) => ruleWords(step.node))
    .join(", ");
  return new NotAllowed({
    rule,
    message: `${action.name} is not allowed: its rule asks for ${rule}`,
  });
}
/* oxlint-enable anti-slop/no-unknown-parameters */
