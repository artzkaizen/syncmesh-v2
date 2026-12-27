import type { PolicyNode } from "@syncmesh/policy";

import { panic } from "@syncmesh/result";

import type { Partition, RolesOf } from "./partition.js";
import type { Need, Rule, RuleOperators, RuleValue, UserHandle } from "./rule-types.js";
import type { Output, StandardSchemaV1 } from "./standard-schema.js";

import { isReserved } from "./partition.js";
import { OPERATORS, boundRule, grantedAs, userHandle } from "./rules.js";

/** The partition each declared action is about. */
export type ActionPartitions = Readonly<Record<string, Partition>>;

/** What each declared action's caller passes, as a Standard Schema; `unknown` for one that takes nothing. */
export interface ActionInputs {}

type InputOf<I, K> = K extends keyof I ? (I[K] extends StandardSchemaV1 ? Output<I[K]> : {}) : {};

/** What an action's `allow` is handed: the user, what the caller passed, and the operators. */
export interface ActionHandles<P extends Partition, I, U> extends RuleOperators {
  readonly user: UserHandle<U, RolesOf<P>>;
  /** The user's role was given this action. */
  readonly granted: Rule<never>;
  /** What the caller passed, field by field. */
  readonly input: { readonly [K in keyof I & string]: RuleValue<I[K]> };
}

/** The actions of a schema, each with its rule typed to its own partition and input. */
export type ActionsOf<X extends ActionPartitions, I extends ActionInputs, U> = {
  readonly [K in keyof X]: {
    /** Which kind of partition the action is about. */
    readonly partition: X[K];
    readonly allow: (handles: ActionHandles<X[K], InputOf<I, K>, U>) => Rule<Exclude<Need, "next">>;
  };
} & {
  readonly [K in keyof I]: {
    /** What the caller passes that the rule reads; the procedure's own input has it too. */
    readonly input?: I[K];
  };
};

/**
 * Something somebody may do that writes no row, as a `.server()` procedure names it with
 * `.performs(…)`. The server judges its rule before the body runs, and a device answers `can`
 * from the same one.
 */
export interface Action<P extends Partition = Partition, I = unknown> {
  readonly name: string;
  readonly partition: P;
  readonly rule: PolicyNode;
  /** Carries what the rule reads of the input, in the types only. */
  readonly "~reads"?: (input: I) => void;
}

/** Each declared action, by name. */
export type DeclaredActions<X extends ActionPartitions, I extends ActionInputs> = {
  readonly [K in keyof X]: Action<X[K], InputOf<I, K>>;
};

/** The loose view of one declared action; {@link ActionsOf} types each. */
export interface AnyDeclaredAction {
  readonly partition: Partition;
  readonly allow: (handles: never) => Rule;
}

const inputHandle = () =>
  new Proxy(
    {},
    {
      get: (_held, field) =>
        // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a symbol key is the runtime inspecting the handle, never a field
        typeof field === "string" ? { of: "input", field } : undefined,
    },
  );

/** The declared actions with their rules as data. A definition mistake throws at module load. */
export function declaredActions(
  actions: Readonly<Record<string, AnyDeclaredAction>> = {},
): Readonly<Record<string, Action>> {
  return Object.fromEntries(
    Object.entries(actions).map(([name, { partition, allow }]) => {
      if (isReserved(partition))
        panic(
          `actions.${name}: an action is about a declared partition, whose roles it is given to`,
        );
      const handles = {
        ...OPERATORS,
        user: userHandle(),
        input: inputHandle(),
        granted: { kind: "granted", ability: "" },
      };
      // SAFETY: the handles answer every user field and input field by name; the action's own type
      // parameters, checked where it was written, are what the callback was typed against
      const rule = grantedAs(allow(handles as never), `actions.${name}`);
      return [name, { name, partition, rule: boundRule(`actions.${name}`, rule) }];
    }),
  );
}
