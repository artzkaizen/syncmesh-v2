import type {
  DeclaredSchema,
  DrizzleTables,
  PresenceMap,
  SchemaDeclaration,
  StandardSchemaV1,
  TablePartitions,
  UserFields,
} from "@syncmesh/schema";

import { syncSchema as declareSchema } from "@syncmesh/schema";

import type { ProcedureHeads } from "./lines.js";

import { procedureHeads } from "./heads.js";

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
>(
  manifest: SchemaDeclaration<D, P, U, PC>,
): DeclaredSchema<D, U, PC> & ProcedureHeads<UserFields<U>> {
  const schema = declareSchema(manifest);
  return Object.assign(schema, procedureHeads<UserFields<U>>(schema.user));
}
