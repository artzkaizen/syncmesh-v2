import type { MoveRequest } from "@syncmesh/engine";
import type { Change } from "@syncmesh/kernel";
import type { SqlValue } from "@syncmesh/storage";

import { moveChange } from "@syncmesh/engine";
import { sql, type SQL } from "drizzle-orm";

/** A request to move a row, less the id of the write it is asked in. */
export type AskedMove = Pick<MoveRequest, "table" | "key" | "to" | "role">;

const WORD = "syncmesh_move";

/**
 * A request to move a row, as a statement: a write reaches its database through one callback that
 * takes statements, on this thread or across a port, so this is how a body asks for what no
 * statement does. The database never sees it.
 */
export const moveStatement = ({ table, key, to, role }: AskedMove): SQL => {
  const statement = sql`${sql.raw(WORD)} ${table}, ${key}, ${to}, ${role ?? null}`;
  made.add(statement);
  return statement;
};

/** The statements made here, which are no app's own SQL and read nothing. */
const made = new WeakSet<SQL>();

/** Whether a statement was made by {@link moveStatement}. */
export const isMoveStatement = (statement: SQL): boolean => made.has(statement);

/** The request a statement is, where it is one. */
export const movesAsked = (
  statement: string,
  params: readonly SqlValue[],
): AskedMove | undefined => {
  if (!statement.startsWith(WORD)) return undefined;
  const [table, key, to, role] = params.map((each) => (each === null ? undefined : String(each)));
  // SAFETY: the four values are the ones `moveStatement` bound
  return { table, key, to, role } as AskedMove;
};

/** The write a request is asked in: the id its caller already holds it by, and what it asks so far. */
export interface Asking {
  readonly operationId?: string;
  readonly beside: Change[];
}

/**
 * Adds a request to the write it is asked in, under that write's own id.
 *
 * @throws When no write is open for it to be a part of.
 */
export const askBeside = async (
  open: { readonly options: Asking } | undefined,
  asked: AskedMove,
): Promise<void> => {
  if (open === undefined) throw new Error("a row is moved inside a write, and none is open here");
  const { beside, operationId = crypto.randomUUID() } = open.options;
  const id = beside.length === 0 ? operationId : `${operationId}/${beside.length}`;
  beside.push(moveChange({ ...asked, id }));
};
