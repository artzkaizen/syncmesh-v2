import type { HandlerDb } from "@syncmesh/drizzle";
import type {
  ActionInputs,
  ActionPartitions,
  DeclaredSchema,
  DrizzleTables,
  PartitionKeyOf,
  PresenceMap,
  SchemaDeclaration,
  StandardSchemaV1,
  TableAbilities,
  TablePartitions,
  UserFields,
} from "@syncmesh/schema";

import { syncSchema as declareSchema } from "@syncmesh/schema";

import type { ProcedureHeads } from "./lines.js";

import { procedureHeads } from "./heads.js";

/**
 * `db` in a body of this schema: Drizzle for the dialect its tables are declared in, with each
 * table's partition column left to syncmesh on insert.
 */
export type SchemaDb<D extends DrizzleTables, P extends TablePartitions> = HandlerDb<
  D[keyof D],
  { [K in keyof D]: readonly [D[K], PartitionKeyOf<K extends keyof P ? P[K] : never>] }[keyof D]
>;

/**
 * The tables that sync, their rules, and what is known about a user, with `query` and `mutation`
 * on it: the two words every procedure of the app starts with, typed for this schema.
 *
 * @example
 * export const schema = syncSchema({
 *   user: z.object({ name: z.string() }),
 *   tables: { notes: { table: notes, partition: organization, allow: ({ user }) => ({ … }) } },
 * });
 * const { query, mutation } = schema;
 */
export function syncSchema<
  const D extends DrizzleTables,
  const P extends TablePartitions,
  U extends StandardSchemaV1 | undefined = undefined,
  const PC extends PresenceMap = Record<string, never>,
  const A extends TableAbilities = {},
  const X extends ActionPartitions = {},
  const I extends ActionInputs = {},
>(
  manifest: SchemaDeclaration<D, P, U, PC, A, X, I>,
): DeclaredSchema<D, P, U, PC, A, X, I> & ProcedureHeads<UserFields<U>, SchemaDb<D, P>> {
  const schema = declareSchema(manifest);
  return Object.assign(schema, procedureHeads<UserFields<U>, SchemaDb<D, P>>(schema.user));
}
