import { panic } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { Partition } from "./partition.js";
import type { StandardSchemaV1 } from "./standard-schema.js";
import type { Columns } from "./table.js";

import { parseColumnName, parseTableName } from "./names.js";
import { isPartition } from "./partition.js";

/**
 * A presence topic: a cursor, a typing flag, who-is-here. Declared next to the tables because an
 * ephemeral value from a peer needs a shape for the same reason a row does — unvalidated, it is
 * an injection surface. Never stored, never in the log (D16).
 */
export interface PresenceEntry<C extends Columns = Columns> {
  /** The instance kind a value belongs to; `board` means one cursor set per board. */
  readonly partition: Partition;
  /** The value's columns, checked on send and on receive exactly as a row's are. */
  readonly of: C;
  /** How long a value stays live without being re-sent. Default 10_000. */
  readonly ttlMs?: number;
}

/**
 * A presence topic whose value is a Standard Schema: `{ partition, value: z.object({ … }), ttl }`.
 * The value is an object; each of its fields travels as one cell.
 */
export interface PresenceValueEntry<S extends StandardSchemaV1 = StandardSchemaV1> {
  readonly partition: Partition;
  /** What a value set here is checked against, when it is set. It must answer at once. */
  readonly value: S;
  /** How long a value stays live without being re-sent. Ten seconds unless said. */
  readonly ttl?: Temporal.DurationLike;
}

/** A topic's shape as a schema's type carries it: its columns, or the Standard Schema of its value. */
export type PresenceMap = Readonly<Record<string, Columns | StandardSchemaV1>>;

/** One topic's declaration, by which of the two ways its shape was said. */
export type PresenceDeclared<T> = T extends StandardSchemaV1
  ? PresenceValueEntry<T>
  : T extends Columns
    ? PresenceEntry<T>
    : never;

/** What a manifest declares under `presence:` — one entry per topic. */
export type PresenceBlock<PC extends PresenceMap> = {
  readonly [K in keyof PC]: PresenceDeclared<PC[K]>;
};

/**
 * A presence topic as the schema holds it: its shape, where it lives, how long it lasts. The
 * kind is a plain string here — it was a declared value at definition, and every reader
 * downstream treats it as opaque.
 */
export interface PresenceTopic {
  readonly name: string;
  readonly partition: string;
  /** The kinds around it and itself, outermost first. */
  readonly partitionPath: readonly string[];
  /** Empty for a topic declared by `value`. */
  readonly columns: Columns;
  /** The Standard Schema of a topic declared by `value`: what a value set here is checked against. */
  readonly check?: StandardSchemaV1;
  readonly ttlMs: number;
}

const DEFAULT_TTL_MS = 10_000;

/** Topic declarations, validated the way tables are: a real kind, a real name, a usable shape. */
export function presenceTopics<PC extends PresenceMap>(
  block: PresenceBlock<PC> | undefined,
  declare: (value: Partition) => string,
): readonly PresenceTopic[] {
  if (block === undefined) return [];
  // SAFETY: each entry of a block is one of the two declarations, whichever its topic's type chose
  const entries = Object.entries(block) as [string, PresenceEntry | PresenceValueEntry][];
  return entries.map(([name, entry]): PresenceTopic => {
    if (parseTableName(name).isErr())
      panic(`presence ${name}: a topic name follows the table grammar`);
    // a topic announces *about* an instance, so a kind only presence names is still a kind this
    // manifest declares — collected here for the same reason a table's is
    if (!isPartition(entry.partition))
      panic(`presence ${name}: unknown partition kind "${String(entry.partition)}"`);
    const kind = declare(entry.partition);
    const placed = { name, partition: kind, partitionPath: [...entry.partition.outer, kind] };
    if ("value" in entry) {
      const ttlMs =
        entry.ttl === undefined
          ? DEFAULT_TTL_MS
          : Temporal.Duration.from(entry.ttl).total("milliseconds");
      return { ...placed, columns: {}, check: entry.value, ttlMs };
    }
    const columns = Object.keys(entry.of);
    if (columns.length === 0) panic(`presence ${name}: a topic needs at least one column`);
    for (const column of columns)
      if (parseColumnName(column).isErr())
        panic(`presence ${name}: "${column}" is not a column name`);
    return { ...placed, columns: entry.of, ttlMs: entry.ttlMs ?? DEFAULT_TTL_MS };
  });
}
