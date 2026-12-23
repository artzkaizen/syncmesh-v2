import type { PartitionKey } from "@syncmesh/kernel";
import type { AllowBlock, PolicyDoc, PolicyNode } from "@syncmesh/policy";
import type { Result as ResultType } from "@syncmesh/result";
import type {
  AbilityFacts,
  Columns,
  ColumnsMap,
  Rule,
  RuleHandles,
  SchemaEntry,
} from "@syncmesh/schema";

import { setPolicy } from "@syncmesh/engine";
import { deny } from "@syncmesh/policy";
import { Result, panic } from "@syncmesh/result";
import { grantedAs, ruleHandles } from "@syncmesh/schema";

import type { OperatedServer } from "./node.js";

import { asError } from "../errors.js";

type RuleOf<C extends Columns, U> = (handles: RuleHandles<C, string, U, string>) => Rule;

/** The rules of some tables, for one organization: each operation named takes the place of the app's own. */
export type PublishedRules<C extends ColumnsMap, U> = {
  readonly [K in keyof C]?: {
    readonly [O in "read" | "insert" | "update" | "delete" | "write"]?: RuleOf<C[K], U>;
  };
};

/** What publishing reads off a schema. */
export interface RuledSchema {
  readonly entries: readonly Pick<SchemaEntry, "table" | "allow">[];
  readonly abilityFacts: AbilityFacts;
}

/** The loose view of {@link PublishedRules}: the call's own types narrowed each rule. */
type AnyRules = Readonly<
  Record<
    string,
    Readonly<Record<string, ((handles: never) => Rule) | PolicyNode | undefined>> | undefined
  >
>;

const isWritten = (rule: ((handles: never) => Rule) | PolicyNode): rule is PolicyNode =>
  "kind" in rule;

/**
 * The rules as the data that is published: each table named keeps the app's own rule for every
 * operation the call does not name. A rule already written as data, as `schema.parseRules` hands
 * back what an admin saved, is taken as it is.
 */
export function publishedDoc(schema: RuledSchema, rules: AnyRules): PolicyDoc {
  const doc: Record<string, AllowBlock> = {};
  for (const [name, operations = {}] of Object.entries(rules)) {
    const entry = schema.entries.find((each) => each.table.name === name);
    if (entry?.allow === undefined)
      return panic(`server.rules.set: the schema has no rules for a table called "${name}"`);
    const handles = ruleHandles({
      table: name,
      columns: Object.keys(entry.table.columns),
      abilities: schema.abilityFacts.tables.get(name) ?? [],
    });
    const written = Object.entries(operations).flatMap(([op, rule]) => {
      if (rule === undefined) return [];
      // SAFETY: the handles are the ones the call's types gave each rule
      const node = isWritten(rule) ? rule : rule(handles as never);
      return [[op, grantedAs(node, `${name}.${op}`)] as const];
    });
    // a block with a default of its own is a whole one, as `parseRules` hands back what was saved
    const base = "$default" in operations ? { $default: deny } : entry.allow;
    doc[name] = { ...base, ...Object.fromEntries(written) };
  }
  return doc;
}

/** Publishes one organization's rules: they sync to its devices, and bind each as they arrive. */
export async function publishRules(
  { mesh, serve }: OperatedServer,
  partition: PartitionKey,
  doc: PolicyDoc,
): Promise<ResultType<void, Error>> {
  await serve(partition);
  const published = await setPolicy(mesh.engine, partition, doc);
  return published.isErr() ? Result.err(asError(published.error)) : Result.ok(undefined);
}
