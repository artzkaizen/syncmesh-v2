import {
  Column,
  Name,
  Param,
  Placeholder,
  SQL,
  StringChunk,
  Subquery,
  Table,
  View,
  is,
  isSQLWrapper,
} from "drizzle-orm";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- a chunk of SQL is whatever the app put between the texts of a template: `is()` is the parse, and anything it does not recognise is a value Drizzle binds */

/** One piece of an expression as it will be rendered: a token of written text, or what stands for a chunk. */
export type Piece =
  | { readonly kind: "word"; readonly text: string }
  /** Quoted text: data, whatever it says. */
  | { readonly kind: "text" }
  | { readonly kind: "mark"; readonly text: string }
  /** A value Drizzle binds, or a query a builder made: never the app's SQL text. */
  | { readonly kind: "value" }
  | { readonly kind: "column" };

const VALUE = { kind: "value" } as const satisfies Piece;
const mark = (text: string): Piece => ({ kind: "mark", text });

/**
 * One token of written SQL: space, a quoted text with no backslash in it, a number, the row an
 * upsert proposes (`excluded.name`), a word, or an operator. Anything else has no token: a
 * quoted identifier, a semicolon, a dot, a parameter marker.
 */
const TOKEN =
  /\s+|'(?:[^'\\]|'')*'|\d+(?:\.\d+)?|excluded\s*\.\s*(?:[a-z_]\w*|"(?:[^"]|"")*")|[a-z_]\w*|::|->>|->|\|\||<=|>=|<>|!=|==|@>|<@|&&|[(),+\-*/%=<>]/iy;

/** The piece one token is; nothing for the space between two. */
const piece = (token: string): Piece | undefined => {
  const first = token.charAt(0);
  if (/\s/.test(first)) return undefined;
  if (first === "'") return { kind: "text" };
  if (/\d/.test(first) || /^excluded\b/i.test(token)) return VALUE;
  return /[a-z_]/i.test(first) ? { kind: "word", text: token.toLowerCase() } : mark(token);
};

/** Written SQL as pieces, or what in it has no place in an expression. */
const lex = (text: string, into: Piece[]): string | undefined => {
  // refused whole: where a comment ends is the database's to say, and it reads what follows
  if (text.includes("--") || text.includes("/*")) return "a comment";
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const at = TOKEN.lastIndex;
    const token = TOKEN.exec(text)?.[0];
    if (token === undefined) return `\`${text.slice(at, at + 24).trim()}\``;
    const made = piece(token);
    if (made !== undefined) into.push(made);
  }
  return undefined;
};

/** A query a builder made, which runs when awaited: `db.$count(table)` is one, and is SQL too. */
const builtQuery = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  "then" in value &&
  typeof value.then === "function";

/** What only a builder makes: its rows were limited where it was built. */
export const built = (value: unknown): boolean => is(value, Subquery) || builtQuery(value);

/** A chunk that is one piece, or one refusal; nothing for a chunk made of others. */
const leaf = (chunk: unknown): Piece | string | undefined => {
  // before `SQL`: a count a builder made is SQL too, and is the builder's
  if (built(chunk) || is(chunk, Param) || is(chunk, Placeholder)) return VALUE;
  if (is(chunk, Column)) return { kind: "column" };
  if (is(chunk, Table) || is(chunk, View)) return "a table where a value stands";
  return is(chunk, Name) ? `the name \`${chunk.value}\`, as text` : undefined;
};

/** The chunks one chunk is rendered from, in order; nothing for a value Drizzle binds. */
const parts = (chunk: unknown): readonly unknown[] | undefined => {
  if (is(chunk, SQL)) return chunk.queryChunks;
  if (is(chunk, SQL.Aliased)) return [chunk.sql];
  // a value with SQL of its own that is none of Drizzle's: whatever it renders is read as written
  const made = isSQLWrapper(chunk) ? chunk.getSQL() : undefined;
  // one that renders as itself is a value Drizzle binds
  const itself = made?.queryChunks.some((each) => each === chunk) === true;
  return made === undefined || itself ? undefined : made.queryChunks;
};

const firstRefused = (found: readonly (string | undefined)[]): string | undefined =>
  found.find((refused) => refused !== undefined);

/**
 * One chunk of an expression as pieces, in the order Drizzle renders them.
 *
 * @returns What in it has no place in an expression, in words; nothing when all of it has one.
 */
export const flatten = (chunk: unknown, into: Piece[]): string | undefined => {
  if (is(chunk, StringChunk)) return firstRefused(chunk.value.map((text) => lex(text, into)));
  const known = leaf(chunk);
  if (typeof known === "string") return known;
  if (known !== undefined) return void into.push(known);
  if (Array.isArray(chunk)) {
    // Drizzle renders a list as `(a, b)`, each member as the chunk it is
    into.push(mark("("));
    const refused = firstRefused(chunk.map((each) => flatten(each, into)));
    into.push(mark(")"));
    return refused;
  }
  const inner = parts(chunk);
  if (inner === undefined) return void into.push(VALUE);
  return firstRefused(inner.map((each) => flatten(each, into)));
};
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
