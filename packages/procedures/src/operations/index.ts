import type { PartitionKey } from "@syncmesh/kernel";
import type { PolicyDoc } from "@syncmesh/policy";
import type { Result as ResultType } from "@syncmesh/result";
import type { ColumnsMap, PartitionRef } from "@syncmesh/schema";

import type { OperatedServer } from "./node.js";
import type { PublishedRules, RuledSchema } from "./rules.js";

import { partitionRefKey } from "./partition-ref.js";
import { publishRules, publishedDoc } from "./rules.js";

/**
 * What an operator, a job or the app's own server code does to the server itself, beside calling
 * its procedures. Each is a name and plain data, so it is asked the same way in the process that
 * runs sync, in another process of the same server, and from a script over HTTP.
 */
export interface Operations {
  readonly "rules.set": {
    readonly given: { readonly partition: PartitionKey; readonly doc: PolicyDoc };
    readonly answer: void;
  };
}

export type Operation = keyof Operations;

type Answers = {
  readonly [O in Operation]: (
    server: OperatedServer,
    given: Operations[O]["given"],
  ) => Promise<ResultType<Operations[O]["answer"], Error>>;
};

const ANSWERS: Answers = {
  "rules.set": (server, { partition, doc }) => publishRules(server, partition, doc),
};

/** The operations that, done twice, come to what doing them once came to: asked again after a lost answer. */
export const REPEATABLE: ReadonlySet<Operation> = new Set<Operation>(["rules.set"]);

/** Asks one operation of wherever the server runs. */
export type Operate = <O extends Operation>(
  operation: O,
  given: Operations[O]["given"],
) => Promise<ResultType<Operations[O]["answer"], Error>>;

/** The operations made here, on the server's own node. */
export const operator =
  (server: OperatedServer): Operate =>
  (operation, given) =>
    ANSWERS[operation](server, given);

/** What {@link serverOperations} reads off a schema. */
export type OperatedSchema = RuledSchema;

/** The server's operations as its own members: `server.rules.set(…)`. */
export interface ServerOperations<C extends ColumnsMap, U> {
  readonly rules: {
    /**
     * The rules of some tables, for one organization, in place of the app's own. They sync to
     * that organization's devices like any row and bind each one as they arrive, with no release.
     * Every table and operation the call does not name keeps the rule the app ships, and calling
     * again replaces what was published before.
     *
     * @example
     * await server.rules.set(organization.of(id), {
     *   invoices: { delete: ({ never }) => never },
     * });
     */
    readonly set: (
      partition: PartitionRef,
      rules: PublishedRules<C, U> | PolicyDoc,
    ) => Promise<ResultType<void, Error>>;
  };
}

/** The members over any way of asking, so the server and a script's connection to it are one shape. */
export function serverOperations<C extends ColumnsMap, U>(
  schema: OperatedSchema,
  operate: Operate,
): ServerOperations<C, U> {
  return {
    rules: {
      set: (partition, rules) =>
        operate("rules.set", {
          partition: partitionRefKey(partition),
          doc: publishedDoc(schema, rules),
        }),
    },
  };
}
