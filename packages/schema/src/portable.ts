/**
 * A manifest as the data another runtime's validator reads (gap U3): every fact the shared ladder
 * judges an event by, with nothing a port would have to run JavaScript to know.
 */
import type { JsonObject, JsonValue } from "@syncmesh/kernel";
import type { AllowBlock, PolicyNode, RoleSet } from "@syncmesh/policy";

import { jsonObject } from "@syncmesh/kernel";
import { Result, omitUndefined } from "@syncmesh/result";

import type { FileRules, TableFiles } from "./files.js";
import type { FollowsRule } from "./follows.js";
import type { SchemaEntry } from "./manifest.js";
import type { Table } from "./table.js";

import { spelledPattern } from "./pattern.js";
import { shippedColumn, type ShippedColumn, type ShippedTable } from "./shipped.js";
import { speaksJsonSchema, type StandardSchemaV1 } from "./standard-schema.js";

/**
 * One column as a port reads it: what shipped, and whether a `check()` schema guards it. The
 * schema is a function; where it can say itself as JSON Schema (the Standard JSON Schema
 * extension, which zod 4 carries) `checkSchema` holds that, draft 2020-12, and a port runs it.
 *
 * A port's check is never stricter than the function. What JSON Schema cannot say — a
 * `.refine()`, a transform — is not in it, so there a port's verdict is the weaker one unless the
 * port registers a check of its own. Where zod's own converter would say *more* than the function
 * accepts, the part that would refuse is left out: a `.catch()`, a `z.preprocess` or a
 * `z.coerce` accepts any value; a string that is trimmed, case-folded or otherwise rewritten
 * before its checks, or whose regex a port's engine would read otherwise (a flag, a `.` that
 * counts UTF-16 units, a `\b`, a lookbehind), keeps only its type; a pattern's `.`, `\d`, `\w`
 * and `\s` travel spelled as the sets JavaScript means; a `.min(n)`
 * length (UTF-16 units in JavaScript, code points in JSON Schema) becomes `ceil(n / 2)`; a
 * fractional `multipleOf` is dropped. A check from a vendor other than zod travels as the flag.
 */
export interface PortableColumn extends ShippedColumn {
  readonly check?: true;
  /** The check's input as JSON Schema (draft 2020-12); absent when it cannot say itself as one. */
  readonly checkSchema?: JsonObject;
}

/* oxlint-disable no-underscore-dangle -- zod names its internals `_zod`; read here structurally */
/** The part of a zod 4 schema node {@link loosen} reads. zod's internals, read structurally. */
interface ZodNode {
  readonly _zod: {
    readonly def: {
      readonly type: string;
      readonly coerce?: boolean;
      readonly in?: ZodNode;
      readonly checks?: readonly {
        readonly _zod: { readonly def: { readonly check: string; readonly pattern?: RegExp } };
      }[];
      /** An object's fields, by key. */
      // oxlint-disable-next-line anti-slop/no-shape-in-symbol-names -- zod's own name for an object's fields
      readonly shape?: Readonly<Record<string, ZodNode>>;
      /** A record's: `loose` states its key patterns as `patternProperties`. */
      readonly mode?: string;
      readonly keyType?: ZodNode;
    };
    readonly bag?: { readonly patterns?: ReadonlySet<RegExp> };
    /** A template literal's whole pattern, which its JSON Schema states as `pattern`. */
    readonly pattern?: RegExp;
  };
}

/** What zod's `override` hook hands over for each node it converts. */
interface ZodOverride {
  readonly zodSchema: ZodNode;
  readonly jsonSchema: ConvertedNode;
}

/** The keywords of one converted node {@link loosen} rewrites. */
interface ConvertedNode {
  required?: string[];
  minLength?: number;
  multipleOf?: number;
  pattern?: string;
  allOf?: ConvertedNode[];
  patternProperties?: Record<string, ConvertedNode>;
  [keyword: string]: JsonValue | ConvertedNode[] | Record<string, ConvertedNode> | undefined;
}

/** Whether a node accepts values its JSON Schema would refuse: it rewrites or replaces its input. */
const acceptsAnything = ({ type, coerce, in: input }: ZodNode["_zod"]["def"]) =>
  type === "catch" || coerce === true || (type === "pipe" && input?._zod.def.type === "transform");

const clear = (json: ZodOverride["jsonSchema"], keep: readonly string[] = []) => {
  for (const key of Object.keys(json)) if (!keep.includes(key)) delete json[key];
};

/**
 * The regexes one node's own checks carry. zod kept them in `bag.patterns` up to 4.5 and keeps
 * them on each check's own def since; both are read, so neither version states a pattern a port
 * would read more strictly than the check runs it.
 */
const ownPatterns = ({ def, bag }: ZodNode["_zod"]): readonly RegExp[] => [
  ...(bag?.patterns ?? []),
  ...(def.checks ?? []).flatMap((check) =>
    check._zod.def.pattern === undefined ? [] : [check._zod.def.pattern],
  ),
];

/** The regexes a node's JSON Schema states, each as zod wrote it and as a port reads it. */
const statedPatterns = (node: ZodNode["_zod"]) => {
  const { def, pattern } = node;
  const keys =
    def.type === "record" && def.mode === "loose" && def.keyType !== undefined
      ? ownPatterns(def.keyType._zod)
      : [];
  const whole = def.type === "template_literal" && pattern !== undefined ? [pattern] : [];
  return [...ownPatterns(node), ...keys, ...whole].map(
    (regex) => [regex.source, spelledPattern(regex)] as const,
  );
};

/** Puts each pattern a node's JSON Schema states as a port reads it. */
const respell = (json: ConvertedNode, spellings: ReadonlyMap<string, string>) => {
  const spelled = (pattern: string) => spellings.get(pattern) ?? pattern;
  const { pattern, allOf, patternProperties } = json;
  if (pattern !== undefined) json.pattern = spelled(pattern);
  if (allOf !== undefined) {
    json.allOf = allOf.map((entry) =>
      entry.pattern === undefined ? entry : { ...entry, pattern: spelled(entry.pattern) },
    );
  }
  if (patternProperties === undefined) return;
  json.patternProperties = Object.fromEntries(
    Object.entries(patternProperties).map(([key, value]) => [spelled(key), value]),
  );
};

/** Leaves out of one converted node whatever would make it stricter than the zod node it says. */
const loosen = ({ zodSchema, jsonSchema }: ZodOverride) => {
  const { def } = zodSchema._zod;
  if (acceptsAnything(def)) return clear(jsonSchema);
  // a field that takes anything takes nothing at all too (a `catch` answers for a missing one),
  // which zod's converter stopped saying in 4.6: such a field is never required of a port
  // oxlint-disable-next-line anti-slop/no-shape-in-symbol-names -- zod's own name for an object's fields
  const fields = def.shape;
  if (fields !== undefined && jsonSchema.required !== undefined)
    jsonSchema.required = jsonSchema.required.filter((key) => {
      const field = fields[key];
      return field === undefined || !acceptsAnything(field._zod.def);
    });
  const rewrites = def.checks?.some((check) => check._zod.def.check === "overwrite") === true;
  const patterns = statedPatterns(zodSchema._zod);
  const unportable = patterns.some(([, spelled]) => spelled === undefined);
  if (rewrites || unportable) return clear(jsonSchema, ["type"]);
  const spellings = patterns.flatMap(([source, spelled]) =>
    spelled === undefined ? [] : [[source, spelled] as const],
  );
  respell(jsonSchema, new Map(spellings));
  const { minLength, multipleOf } = jsonSchema;
  if (def.type === "string" && minLength !== undefined && minLength > 1) {
    jsonSchema.minLength = Math.ceil(minLength / 2);
  }
  if (multipleOf !== undefined && !Number.isInteger(multipleOf)) delete jsonSchema.multipleOf;
};
/* oxlint-enable no-underscore-dangle */

/** The JSON Schema a check says it accepts, or `undefined` when it cannot say. */
const checkJsonSchema = (check: StandardSchemaV1): JsonObject | undefined => {
  const standard = check["~standard"];
  // only zod's converter lets `loosen` see each node, so only zod's schema can be kept no stricter
  if (standard.vendor !== "zod" || !speaksJsonSchema(standard)) return undefined;
  // a converter throws on what JSON Schema cannot express (`z.custom`, a transform's output)
  const converted = Result.try(() =>
    standard.jsonSchema.input({
      target: "draft-2020-12",
      libraryOptions: { override: loosen },
    }),
  );
  if (converted.isErr()) return undefined;
  // a round trip through JSON keeps only what the format can carry: the manifest is JSON
  const json = Result.try(
    // SAFETY: `JSON.parse` answers `any`, and JSON text parses to exactly a JsonValue
    () => JSON.parse(JSON.stringify(converted.value)) as JsonValue,
  );
  return json.isOk() ? jsonObject(json.value) : undefined;
};

/** One table as a port reads it: its shape, and its rules as the data `allow` returned. */
export interface PortableTable extends Omit<ShippedTable, "columns" | "dropped"> {
  readonly columns: Readonly<Record<string, PortableColumn>>;
  /** Absent for a table in a reserved kind (`global`, `user`, `local`) and an authority table. */
  readonly allow?: AllowBlock;
  /** What is true of every row, whoever writes it. */
  readonly check?: PolicyNode;
  /** The row its rows belong with, whose delete takes them. */
  readonly follows?: FollowsRule;
  /** What each column that holds files takes. */
  readonly files?: Readonly<Record<string, Pick<FileRules, "maxBytes" | "accept">>>;
}

/**
 * A manifest as plain data: what the Rust validator reads to reach the TypeScript's verdict on
 * every event. `v` is this format's own version, not the app's.
 *
 * Not carried, because no validator rung reads them: `fields` (read rules, honoured where an
 * authority serves rows), `derive` functions (each replica computes the value; the validator
 * needs only which column a derived one reads, which `columns` keeps), presence topics and
 * sealed kinds.
 */
export interface PortableSchema {
  readonly v: 1;
  readonly schemaVersion: number;
  readonly tables: Readonly<Record<string, PortableTable>>;
  /** The manifest's own tables (`_policy`, `_revocations`, …), by name. */
  readonly reserved: Readonly<Record<string, Pick<PortableTable, "columns">>>;
  /** Every declared kind's roles; a kind not named here has none. */
  readonly roles: Readonly<Record<string, RoleSet>>;
  /** Each kind within others, with the kinds around it, outermost first and itself last. */
  readonly paths?: Readonly<Record<string, readonly string[]>>;
  readonly dropped: readonly string[];
}

/** What {@link portableSchema} reads from a schema, so any `Schema<C, PC>` fits. */
export interface PortingSchema {
  readonly entries: readonly Pick<
    SchemaEntry,
    | "table"
    | "partition"
    | "visibility"
    | "sync"
    | "retired"
    | "allow"
    | "check"
    | "follows"
    | "files"
  >[];
  readonly reserved: readonly Table[];
  readonly kinds: readonly string[];
  readonly kindRoles: (kind: string) => RoleSet;
  readonly kindPath?: (kind: string) => readonly string[];
  readonly schemaVersion?: number;
  readonly dropped: ReadonlySet<string>;
}

const portableCheck = (check: StandardSchemaV1 | undefined) => {
  if (check === undefined) return {};
  const checkSchema = checkJsonSchema(check);
  return checkSchema === undefined
    ? { check: true as const }
    : { check: true as const, checkSchema };
};

const portableColumns = (table: Table): Readonly<Record<string, PortableColumn>> =>
  Object.fromEntries(
    Object.entries(table.columns).map(([name, column]) => [
      name,
      {
        ...shippedColumn(column.def),
        ...portableCheck(column.def.check),
      },
    ]),
  );

const portableFiles = (files: TableFiles): NonNullable<PortableTable["files"]> =>
  Object.fromEntries(
    [...files].map(([column, { maxBytes, accept }]) => [
      column,
      omitUndefined({ maxBytes, accept }),
    ]),
  );

/** The kinds within others; nothing where the schema has none. */
const nestedPaths = ({ kinds, kindPath }: PortingSchema): Pick<PortableSchema, "paths"> => {
  const paths = kinds.flatMap((kind) => {
    const path = kindPath?.(kind) ?? [kind];
    return path.length === 1 ? [] : [[kind, path] as const];
  });
  return paths.length === 0 ? {} : { paths: Object.fromEntries(paths) };
};

/**
 * The schema as the data a port's validator runs on. Write it beside the app, or hand it to the
 * Rust device at open; regenerate it whenever the manifest changes.
 *
 * @example
 * await Bun.write("schema.portable.json", `${JSON.stringify(portableSchema(schema), null, 2)}\n`);
 */
export function portableSchema(schema: PortingSchema): PortableSchema {
  const tables = Object.fromEntries(
    schema.entries.map((entry): [string, PortableTable] => [
      entry.table.name,
      {
        ...(entry.table.relation && { relation: entry.table.relation }),
        partition: entry.partition,
        visibility: entry.visibility,
        ...(entry.sync !== undefined && { sync: entry.sync }),
        ...(entry.retired === true && { retired: true as const }),
        columns: portableColumns(entry.table),
        ...omitUndefined({ allow: entry.allow, check: entry.check, follows: entry.follows }),
        ...(entry.files !== undefined && { files: portableFiles(entry.files) }),
      },
    ]),
  );
  return {
    v: 1,
    schemaVersion: schema.schemaVersion ?? 1,
    tables,
    reserved: Object.fromEntries(
      schema.reserved.map((table) => [table.name, { columns: portableColumns(table) }]),
    ),
    roles: Object.fromEntries(schema.kinds.map((kind) => [kind, schema.kindRoles(kind)])),
    ...nestedPaths(schema),
    dropped: [...schema.dropped],
  };
}
