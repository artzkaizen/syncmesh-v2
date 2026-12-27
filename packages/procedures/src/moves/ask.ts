import type { Principal } from "@syncmesh/engine";
import type { PartitionKey } from "@syncmesh/kernel";
import type { Schema, ColumnsMap } from "@syncmesh/schema";
import type { SQL, Table as DrizzleTable } from "drizzle-orm";

import { moveStatement } from "@syncmesh/drizzle";
import { parsePartitionKey } from "@syncmesh/kernel";
import { panic } from "@syncmesh/result";
import { getTableUniqueName } from "drizzle-orm";

import { InputInvalid } from "../errors.js";
import { keyFrom, partitionFields } from "../partition-path.js";

/** Where a row is to go, by the ids a call names a partition with: `{ workspaceId }`. */
export type MoveTo = Readonly<Record<string, string>>;

/**
 * Asks for a row to be moved to another partition of its kind, with everything that `follows` it.
 * It keeps its id. The table's `move` rule is judged on every device; the row itself moves when
 * the request reaches the server, and the write reads `waiting` until then.
 *
 * @example
 * .handler(({ input, move }) => move(pages, input.id, { to: { workspaceId: input.to } }))
 */
export type Move = (
  table: DrizzleTable,
  id: string,
  where: { readonly to: MoveTo },
) => Promise<void>;

/** What asking reads: the open write, and who is asking about which partition. */
export interface MoveDeps {
  readonly schema: Pick<Schema<ColumnsMap>, "entries"> &
    Partial<Pick<Schema<ColumnsMap>, "kindPath">>;
  /** The open write: Drizzle's own way to run a statement, which each dialect names its own way. */
  readonly db: object;
  readonly about: string | undefined;
  /** Whoever is asking, in the partition the row goes to; on a server, which vouches for them. */
  readonly there: ((partition: string) => Principal) | undefined;
}

/** {@link Move} inside one write. */
export const createMove =
  ({ schema, db, about, there }: MoveDeps): Move =>
  async (table, id, { to }) => {
    const unique = getTableUniqueName(table);
    const entry =
      schema.entries.find(
        (each) => (each.table.relation ?? `public.${each.table.name}`) === unique,
      ) ?? panic(`the table "${unique}" is not one of the schema's tables`);
    const path = schema.kindPath?.(entry.partition) ?? [entry.partition];
    // SAFETY: the partition a call is about is a key the scope built
    const from = about === undefined ? {} : partitionFields(path, about as PartitionKey);
    const key = keyFrom(path, { ...from, ...to });
    const going = key === undefined ? undefined : parsePartitionKey(key).unwrapOr(undefined);
    if (going === undefined)
      throw new InputInvalid({
        message: `a row of ${entry.table.name} moves to another ${entry.partition}: \`to\` names its ${path.map((kind) => `${kind}Id`).join(" and ")}`,
      });
    const statement = moveStatement({
      table: entry.table.name,
      // SAFETY: a row's key is its own text
      key: id as never,
      to: going,
      role: there?.(going).role,
    });
    // SAFETY: the two dialects' databases run a statement, one under each of these names
    const running = db as Partial<Record<"run" | "execute", (asked: SQL) => PromiseLike<void>>>;
    await (running.execute?.(statement) ?? running.run?.(statement));
  };
