import type { LoroMap } from "loro-crdt";

/** The tree that holds the page's blocks. */
export const TREE = "blocks";

/** The meta keys of a block node. */
export const META = { kind: "kind", md: "md", checked: "checked", ref: "ref" } as const;

/** What a block is. The values are the names stored in `kind`. */
export const Kind = {
  Paragraph: "p",
  H1: "h1",
  H2: "h2",
  H3: "h3",
  Bullet: "bullet",
  Number: "number",
  Todo: "todo",
  Quote: "quote",
  Callout: "callout",
  Toggle: "toggle",
  Code: "code",
  Divider: "divider",
  /** A live record (`DOC-7`, `TCK-201`) drawn as its card; `ref` holds the id. */
  Embed: "embed",
} as const;
export type Kind = (typeof Kind)[keyof typeof Kind];

const KIND_NAMES: ReadonlySet<string> = new Set(Object.values(Kind));

/** A stored kind name back to its {@link Kind}; `undefined` for a name this build does not know. */
export const storedKind = (name: ReturnType<LoroMap["get"]>): Kind | undefined => {
  /* oxlint-disable-next-line anti-slop/no-runtime-typeof -- a meta value from another peer is read at its runtime shape */
  if (typeof name !== "string" || !KIND_NAMES.has(name)) return undefined;
  // SAFETY: KIND_NAMES holds exactly the values of Kind
  return name as Kind;
};

/** A list kind: Enter continues it, Enter on an empty one ends it. */
export const isList = (kind: Kind) =>
  kind === Kind.Bullet || kind === Kind.Number || kind === Kind.Todo;

/** A block with no text of its own (a rule, an embedded card). */
export const isAtomic = (kind: Kind) => kind === Kind.Divider || kind === Kind.Embed;

/** What the block made by Enter at the end of this one is. */
export const continued = (kind: Kind): Kind =>
  isList(kind) || kind === Kind.Quote ? kind : Kind.Paragraph;

/**
 * One row of the kind registry: what a `/` menu, "Turn into" and a shortcut list show. One table,
 * so a kind is added in one place.
 */
export interface KindInfo {
  readonly kind: Kind;
  readonly label: string;
  /** The Markdown shortcut that makes it (typed at the start of a line, then a space), or "". */
  readonly hint: string;
  /** Lower-case words a menu's filter matches; the label's are among them. */
  readonly words: string;
}

/** Every kind a person can pick, in menu order. An embed is not here: it is made from a record. */
export const KINDS: readonly KindInfo[] = [
  { kind: Kind.Paragraph, label: "Text", hint: "", words: "text paragraph plain" },
  { kind: Kind.H1, label: "Heading 1", hint: "#", words: "heading 1 h1 title big" },
  { kind: Kind.H2, label: "Heading 2", hint: "##", words: "heading 2 h2 section" },
  { kind: Kind.H3, label: "Heading 3", hint: "###", words: "heading 3 h3 subsection" },
  { kind: Kind.Bullet, label: "Bulleted list", hint: "-", words: "bulleted list bullet unordered" },
  { kind: Kind.Number, label: "Numbered list", hint: "1.", words: "numbered list number ordered" },
  {
    kind: Kind.Todo,
    label: "To-do list",
    hint: "[]",
    words: "to-do todo list task checkbox check",
  },
  { kind: Kind.Toggle, label: "Toggle", hint: "", words: "toggle collapse fold details" },
  { kind: Kind.Quote, label: "Quote", hint: ">", words: "quote blockquote citation" },
  { kind: Kind.Callout, label: "Callout", hint: "", words: "callout note info tip" },
  { kind: Kind.Code, label: "Code", hint: "```", words: "code snippet monospace" },
  { kind: Kind.Divider, label: "Divider", hint: "---", words: "divider rule line separator" },
];

/** The `/` menu's filter: every word of the query starts a word of the kind. */
export const matchKinds = (query: string): readonly KindInfo[] => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return KINDS.filter((k) => {
    const own = `${k.label.toLowerCase()} ${k.words}`.split(/\s+/);
    return words.every((w) => own.some((o) => o.startsWith(w)));
  });
};

/** Markdown prefixes at the start of a paragraph: `[prefix, kind, checked]`. */
export const PREFIXES: readonly (readonly [string, Kind, boolean])[] = [
  ["# ", Kind.H1, false],
  ["## ", Kind.H2, false],
  ["### ", Kind.H3, false],
  ["- ", Kind.Bullet, false],
  ["* ", Kind.Bullet, false],
  ["1. ", Kind.Number, false],
  ["[] ", Kind.Todo, false],
  ["[ ] ", Kind.Todo, false],
  ["[x] ", Kind.Todo, true],
  ["> ", Kind.Quote, false],
  ["``` ", Kind.Code, false],
];
