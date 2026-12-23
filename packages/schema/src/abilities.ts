import type { JsonValue } from "@syncmesh/kernel";
import type { PolicyDoc } from "@syncmesh/policy";

import { MalformedPolicy, parsePolicyDoc } from "@syncmesh/policy";
import { Result, TaggedError, panic } from "@syncmesh/result";

import type { ActionPartitions } from "./actions.js";

/**
 * The abilities each table declares beside the four every table has: a list of names, and
 * `unknown` for a table that declares none.
 */
export interface TableAbilities {}

/** What every table's rules may be asked: each is an ability of that table. */
export const OPERATIONS = ["read", "insert", "update", "delete"] as const;

type TableOperation = (typeof OPERATIONS)[number];

/** The names one table declares. */
export type OwnOf<A, K> = K extends keyof A
  ? A[K] extends readonly (infer N extends string)[]
    ? N
    : never
  : never;

/** One ability by its whole name: `notes.delete`, `invoices.approve`, `actions.exportReports`. */
export type Ability<T extends string, A extends TableAbilities, X extends ActionPartitions> =
  | { readonly [K in T]: `${K}.${TableOperation | OwnOf<A, K>}` }[T]
  | (keyof X extends never ? never : `actions.${keyof X & string}`);

/** Which abilities of each table: what {@link AbilityList.only} takes. */
export type AbilityChoice<
  T extends string,
  A extends TableAbilities,
  X extends ActionPartitions,
> = {
  readonly [K in T]?: readonly (TableOperation | OwnOf<A, K>)[];
} & { readonly actions?: readonly (keyof X & string)[] };

/** The abilities of a schema, by table, with typed ways to pick from them. */
export type AbilityList<T extends string, A extends TableAbilities, X extends ActionPartitions> = {
  readonly [K in T]: readonly (TableOperation | OwnOf<A, K>)[];
} & {
  /** The declared actions. */
  readonly actions: readonly (keyof X & string)[];
  /** Every ability there is, for the role that may do anything. */
  readonly all: readonly Ability<T, A, X>[];
  /** These and no others, for a role an app seeds in code. */
  readonly only: (choice: AbilityChoice<T, A, X>) => readonly Ability<T, A, X>[];
};

/** A role names something the schema has no such ability for. */
export class UnknownAbility extends TaggedError("UnknownAbility")<{
  /** The names as they were given. */
  names: readonly string[];
  message: string;
}> {}

/** What a schema says about abilities: the list, and what reads one an app has saved. */
export interface SchemaAbilities<
  T extends string,
  A extends TableAbilities = {},
  X extends ActionPartitions = {},
> {
  /**
   * Every table and action with what may be done to it: what an admin's screen draws its
   * checkboxes from.
   */
  readonly abilities: AbilityList<T, A, X>;
  /**
   * What an admin saved, checked against the schema: `{ notes: ["read"] }`, or a list of whole
   * names. A name the schema does not have is refused.
   */
  readonly parseAbilities: (
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- what an app reads back from its own database is unknown until this parses it
    saved: unknown,
  ) => Result<readonly Ability<T, A, X>[], UnknownAbility>;
  /** Rules for one organization as an admin's editor saved them, checked against the schema. */
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- as above: this is the parse
  readonly parseRules: (saved: unknown) => Result<PolicyDoc, MalformedPolicy>;
}

/** The tables a schema has rules for, and what each may be asked. */
export interface AbilityFacts {
  readonly tables: ReadonlyMap<string, readonly string[]>;
  readonly actions: readonly string[];
  /** What a table was called, to what it is called. */
  readonly formerly: ReadonlyMap<string, string>;
}

/** A table's own abilities, checked the way the types cannot: each a new, plain name. */
export function tableAbilities(table: string, own: readonly string[] = []): readonly string[] {
  const every = [...OPERATIONS, ...own];
  if (new Set<string>(every).size !== every.length)
    panic(`${table}.abilities: a name is there twice, or is one every table has`);
  const odd = own.find((name) => !/^[A-Za-z][A-Za-z0-9]*$/.test(name));
  if (odd !== undefined) panic(`${table}.abilities: "${odd}" is not a plain name`);
  return every;
}

/** What became of the names a role holds, once each is read as the schema now has it. */
export interface ReadAbilities {
  readonly known: readonly string[];
  /** Names a table's old name was read as its new one in. */
  readonly renamed: readonly string[];
  readonly unknown: readonly string[];
}

const names = (facts: AbilityFacts): ReadonlySet<string> =>
  new Set([
    ...[...facts.tables].flatMap(([table, own]) => own.map((name) => `${table}.${name}`)),
    ...facts.actions.map((action) => `actions.${action}`),
  ]);

/** The names a role holds, read as the schema has them today. */
export function readAbilities(facts: AbilityFacts, held: readonly string[]): ReadAbilities {
  const every = names(facts);
  const known = new Set<string>();
  const renamed: string[] = [];
  const unknown: string[] = [];
  for (const name of held) {
    if (every.has(name)) {
      known.add(name);
      continue;
    }
    const dot = name.indexOf(".");
    const table = facts.formerly.get(name.slice(0, dot));
    const now = table === undefined ? name : `${table}${name.slice(dot)}`;
    if (every.has(now)) {
      known.add(now);
      renamed.push(name);
    } else unknown.push(name);
  }
  return { known: [...known], renamed, unknown };
}

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- parsing what an app stored is the I/O boundary */
/** Whole names from either form an app may have saved; nothing where it is neither. */
const savedNames = (saved: unknown): readonly string[] | undefined => {
  const texts = (value: unknown): value is readonly string[] =>
    Array.isArray(value) && value.every((item) => typeof item === "string");
  if (texts(saved)) return saved;
  if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return undefined;
  const lists = Object.entries(saved);
  return lists.every((pair): pair is [string, readonly string[]] => texts(pair[1]))
    ? lists.flatMap(([table, own]) => own.map((name) => `${table}.${name}`))
    : undefined;
};

/** The list a schema hands out, and the two parsers beside it; {@link SchemaAbilities} types them for one schema. */
export function schemaAbilities(facts: AbilityFacts) {
  /** Any table's any operation: what the types of one schema narrow. */
  type Named = `${string}.${TableOperation}`;
  // SAFETY: each is `<table>.<name>`, which a schema's own type spells out name by name
  const named = (table: string, own: string) => `${table}.${own}` as Named;
  const every = [...facts.tables, ["actions", facts.actions] as const].flatMap(([table, own]) =>
    own.map((name) => named(table, name)),
  );
  const only = (choice: Readonly<Record<string, readonly string[] | undefined>>) =>
    Object.entries(choice).flatMap(([table, own = []]) => own.map((name) => named(table, name)));
  return {
    abilities: {
      ...Object.fromEntries(facts.tables),
      actions: facts.actions,
      all: every,
      only,
    },
    parseAbilities: (saved: unknown) => {
      const given = savedNames(saved);
      if (given === undefined)
        return Result.err(
          new UnknownAbility({
            names: [],
            message:
              'abilities are saved as { table: ["read", …] } or as a list of names like "notes.read"',
          }),
        );
      const read = readAbilities(facts, given);
      if (read.unknown.length === 0)
        // SAFETY: every name was found among the schema's own
        return Result.ok(read.known as readonly Named[]);
      return Result.err(
        new UnknownAbility({
          names: read.unknown,
          message: `the schema has no ability called ${read.unknown.join(", ")}`,
        }),
      );
    },
    parseRules: (saved: unknown) => {
      // SAFETY: the parser reads any JSON value and refuses whatever is not a set of rules
      const parsed = parsePolicyDoc(saved as JsonValue);
      if (parsed.isErr()) return parsed;
      const odd = Object.keys(parsed.value).find((table) => !facts.tables.has(table));
      return odd === undefined
        ? parsed
        : Result.err(
            new MalformedPolicy({ path: odd, message: `the schema has no rules for "${odd}"` }),
          );
    },
  };
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
