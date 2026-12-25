import { Column, SQL, Table, is, isSQLWrapper } from "drizzle-orm";

import type { Piece } from "./raw-pieces.js";

import { isMoveStatement } from "./move-statement.js";
import { built, flatten } from "./raw-pieces.js";
import { FUNCTIONS, KEYWORDS, TYPES } from "./raw-words.js";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- what a builder method is handed is whatever the app passed Drizzle: `is()` is the parse, and anything it does not recognise is a value Drizzle binds */

/** The builder methods whose first argument is what rows are read from. */
export const SOURCES: ReadonlySet<string | symbol> = new Set([
  "from",
  "innerJoin",
  "leftJoin",
  "rightJoin",
  "fullJoin",
  "crossJoin",
  "innerJoinLateral",
  "leftJoinLateral",
  "crossJoinLateral",
]);

/** Sources `db` is handed directly, or that only a write's builder has. */
const NAMED_SOURCES: ReadonlySet<string | symbol> = new Set([...SOURCES, "$count", "using"]);

const REFUSAL =
  "db reads the schema's tables through the tables themselves, each limited to the call's partition and to what its user may read. Written by hand, raw SQL names its tables as text, which nothing can limit, so it is taken only where it can name none: as an expression over columns and bound values, made of operators, quoted text, and the words and functions syncmesh knows to read no table. This call hands it";

const refusal = (what: string): TypeError =>
  new TypeError(
    `${REFUSAL} ${what}. Build the read with the table (a subquery made from \`db\` is fine), and pass a value as \`\${value}\``,
  );

const opens = (piece: Piece | undefined): boolean => piece?.kind === "mark" && piece.text === "(";
const casts = (piece: Piece | undefined): boolean =>
  (piece?.kind === "mark" && piece.text === "::") ||
  (piece?.kind === "word" && piece.text === "as");

/** Whether a word has a place between the piece before it and the piece after. */
const placed = (text: string, before: Piece | undefined, after: Piece | undefined): boolean => {
  // `x in name` reads a table, and SQLite reads quoted text or a column there as a name too
  if (text === "in") return opens(after) || after?.kind === "value";
  if (text === "first" || text === "last")
    return before?.kind === "word" && before.text === "nulls";
  if (KEYWORDS.has(text)) return true;
  if (FUNCTIONS.has(text)) return opens(after);
  return TYPES.has(text) && (casts(before) || after?.kind === "text");
};

/** Why SQL the app wrote is no expression over columns and bound values, or nothing when it is one. */
const refusedExpression = (value: unknown): string | undefined => {
  const pieces: Piece[] = [];
  const refused = flatten(value, pieces);
  if (refused !== undefined) return refused;
  const stray = pieces.find(
    (piece, at) => piece.kind === "word" && !placed(piece.text, pieces[at - 1], pieces[at + 1]),
  );
  if (stray?.kind !== "word") return undefined;
  return stray.text === "in" ? "`in` with no list after it" : `the name \`${stray.text}\``;
};

/** Why anything in what a builder was handed is refused: each SQL in it is asked, wherever it sits. */
const refusedIn = (value: unknown): string | undefined => {
  if (built(value) || is(value, Table) || is(value, Column)) return undefined;
  if (is(value, SQL) || is(value, SQL.Aliased)) return refusedExpression(value);
  if (Array.isArray(value)) return value.map(refusedIn).find((found) => found !== undefined);
  if (typeof value !== "object" || value === null) return undefined;
  if (Object.getPrototypeOf(value) === Object.prototype)
    return Object.values(value)
      .map(refusedIn)
      .find((found) => found !== undefined);
  return isSQLWrapper(value) ? refusedExpression(value) : undefined;
};

/**
 * Refuses SQL the app wrote by hand unless it is an expression over columns and bound values,
 * and anything standing where a table does that is not a table or a subquery a builder made. A
 * handle limits a read by replacing each table object with what its caller may read of it; a
 * table named in text is not one, so text is taken only where it can name none.
 *
 * It is a list of what is taken, not of what is refused: a function or a word it does not know
 * is refused. Quoted text is data, whatever it says.
 *
 * @throws {TypeError} When `args` hand `method` such SQL.
 */
export function refuseRawReads(method: string | symbol, args: readonly unknown[]): void {
  const [first] = args;
  if (args.length === 1 && is(first, SQL) && isMoveStatement(first)) return;
  if (NAMED_SOURCES.has(method) && first !== undefined && !is(first, Table) && !built(first))
    throw refusal("something other than a table or a subquery to read from");
  const refused = refusedIn(args);
  if (refused !== undefined) throw refusal(refused);
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
