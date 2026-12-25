import type { TableName } from "./change.js";
import type { CellRule } from "./lineage.js";
import type { Ordering } from "./primitives.js";
import type { Cell, CellValue, ColumnName, JsonValue } from "./record.js";

import { eventId, parseEventId, type EventId } from "./event.js";
import { createHlc, LOGICAL_MAX } from "./hlc.js";
import { parsePeerId } from "./peer-id.js";
import { canonicalJson, jsonObject } from "./record.js";
import { compareStamp, type Stamp } from "./stamp.js";

export type Strategy = (
  incoming: Cell,
  current: Cell | undefined,
  position?: ChangePosition,
) => Cell;

/**
 * How a column merges when two devices wrote it while apart (D25). `lww`, `max` and `min` pick
 * one of the two cells **whole**, so the value that survives is always a value some author
 * actually wrote. `counter` is the exception the book names (ch. 2): writes are increments,
 * the cell keeps each increment, and the read is their sum — inventory merges wrong under
 * `lww`, which is why the schema names it.
 *
 * `lww` is last-writer-wins, by HLC stamp.
 */
export type StrategyName = "lww" | "max" | "min" | "counter";

/**
 * Per table, the rule each column's cells join by; absent is `lww`. A doc column's is always the
 * lineage rule, put there by `withDocColumns` and never declared by an app.
 */
export type MergeSpec = ReadonlyMap<TableName, ReadonlyMap<ColumnName, CellRule>>;

/* oxlint-disable anti-slop/no-runtime-typeof -- CellValue is a closed union; typeof is its discriminant */
const rank = (v: CellValue) =>
  v === null
    ? 0
    : typeof v === "boolean"
      ? 1
      : typeof v === "number"
        ? 2
        : typeof v === "string"
          ? 3
          : v instanceof Uint8Array
            ? 4
            : 5;
/* oxlint-enable anti-slop/no-runtime-typeof */

/** Byte order, shortest-prefix-first — the same order two peers reach from the same bytes. */
const compareBytes = (a: Uint8Array, b: Uint8Array): Ordering => {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
};

/**
 * Total order on cell values: `null` < booleans < numbers < strings < bytes < JSON containers, each
 * by its natural order, containers by their canonical text.
 *
 * Total on **every** `CellValue` and never throwing, because the values it compares are not only
 * the ones a local schema declared: a snapshot page and a repair record carry cells straight from
 * another peer, and a `max` column whose value arrived as an object must still join to one answer
 * rather than take the fold down. A schema still refuses `max`/`min` on json and blob columns —
 * that check is what keeps an app from meaning this, not what keeps a peer from sending it.
 */
export function compareValue(a: CellValue, b: CellValue): Ordering {
  const byKind = rank(a) - rank(b);
  if (byKind !== 0) return byKind < 0 ? -1 : 1;
  if (a === b) return 0;
  if (a instanceof Uint8Array && b instanceof Uint8Array) return compareBytes(a, b);
  if (rank(a) === 5) {
    // SAFETY: rank 5 is everything that is neither scalar nor bytes, which is JSON containers
    const [x, y] = [canonicalJson(a as JsonValue), canonicalJson(b as JsonValue)];
    return x === y ? 0 : x < y ? -1 : 1;
  }
  // SAFETY: equal rank means equal runtime type, and null/boolean/number/string all support <
  return (a as number) < (b as number) ? -1 : 1;
}

const lww: Strategy = (incoming, current) =>
  current === undefined || compareStamp(incoming.stamp, current.stamp) > 0 ? incoming : current;

const byValue =
  (sign: 1 | -1): Strategy =>
  (incoming, current) => {
    if (current === undefined) return incoming;
    const order = compareValue(incoming.value, current.value) * sign;
    return order > 0 ? incoming : order < 0 ? current : lww(incoming, current);
  };

/** The position of a change in its original event, before filtering by table or row. */
export interface ChangePosition {
  readonly id: EventId;
  readonly index: number;
}

type Amounts = Readonly<Record<string, number>>;

/** The signed change carries only a delta. Ignore any extra fields on an increment. */
export const counterDelta = (value: CellValue): number | undefined => {
  const delta = jsonObject(value)?.["+"];
  /* oxlint-disable-next-line anti-slop/no-runtime-typeof -- a foreign cell can hold any JSON value */
  return typeof delta === "number" ? delta : undefined;
};

const amounts = (value: CellValue, side: "p" | "n"): Amounts => {
  const map = jsonObject(jsonObject(value)?.[side]);
  if (map === undefined) return {};
  return Object.fromEntries(
    Object.entries(map)
      .filter(([, n]) => Number.isFinite(n) && Number(n) >= 0)
      .map(([k, n]) => [k, Number(n)]),
  );
};

const joinAmounts = (a: Amounts, b: Amounts): Amounts => {
  const joined = new Map(Object.entries(a));
  for (const [key, amount] of Object.entries(b))
    joined.set(key, Math.max(joined.get(key) ?? 0, amount));
  return Object.fromEntries(joined);
};

/** A standalone kernel change has only its stamp. An event also identifies each change in it. */
const writeKey = (stamp: Stamp, id?: EventId) =>
  `${id ?? stamp.peer}:${stamp.hlc[0].epochMilliseconds}:${stamp.hlc[1]}:`;

/** Read the stamp back even after the log entry that made this counter has been compacted. */
function readWrite(key: string) {
  const [name, physical, logical, index, extra] = key.split(":");
  if (name === undefined || extra !== undefined) return;
  if (
    ![physical, logical, index].every(
      (field) => field !== undefined && String(Number(field)) === field,
    )
  )
    return;
  const ms = Number(physical);
  const tie = Number(logical);
  if (
    !Number.isSafeInteger(ms) ||
    Math.abs(ms) > 8640000000000000 ||
    !Number.isSafeInteger(tie) ||
    tie < 0 ||
    tie > LOGICAL_MAX ||
    !Number.isSafeInteger(Number(index)) ||
    Number(index) < 0
  )
    return;
  if (name.length === 64) {
    const peer = parsePeerId(name);
    if (peer.isOk()) return { stamp: { peer: peer.value, hlc: createHlc(ms, tie) } };
    return;
  }
  const parsed = parseEventId(name);
  if (parsed.isErr()) return;
  const { peerId, seqNum, local } = parsed.value;
  return {
    stamp: { peer: peerId, hlc: createHlc(ms, tie) },
    id: eventId(peerId, seqNum, local),
    seqNum,
    local,
  };
}

/** Older snapshots aggregate all of an author's writes under one key. They cannot be joined
 * with individual changes without risking a double count. */
export function isCounterRecord(value: CellValue): boolean {
  const cell = jsonObject(value);
  if (cell === undefined || "+" in cell) return false;
  return ["p", "n"].every((side) => {
    const map = jsonObject(cell[side]);
    return (
      map !== undefined &&
      Object.entries(map).every(
        ([key, n]) => Number.isFinite(n) && Number(n) >= 0 && readWrite(key)?.id !== undefined,
      )
    );
  });
}

/** The writes in a counter that a second copy of this cell does not already contain. */
export function* counterWrites(value: CellValue, held?: CellValue) {
  for (const side of ["p", "n"] as const) {
    const known = jsonObject(jsonObject(held)?.[side]);
    for (const key of Object.keys(amounts(value, side))) {
      if (known !== undefined && Object.hasOwn(known, key)) continue;
      const write = readWrite(key);
      if (write !== undefined) yield write;
    }
  }
}

/**
 * Each entry is one positive or negative contribution. Replaying a change or joining overlapping
 * snapshots takes the maximum at each key, so every change contributes once. The stamp in the key
 * lets a blank remove even an older increment and restore the latest surviving stamp.
 */
const counter: Strategy = (incoming, current, position) => {
  const p = amounts(current?.value ?? null, "p");
  const n = amounts(current?.value ?? null, "n");
  const stamp =
    current === undefined || compareStamp(incoming.stamp, current.stamp) > 0
      ? incoming.stamp
      : current.stamp;
  const delta = counterDelta(incoming.value);
  if (delta !== undefined) {
    const key = writeKey(incoming.stamp, position?.id) + (position?.index ?? 0);
    const side = delta >= 0 ? p : n;
    const grown = { ...side, [key]: Math.max(side[key] ?? 0, Math.abs(delta)) };
    return { value: delta >= 0 ? { p: grown, n } : { p, n: grown }, stamp };
  }
  return {
    value: {
      p: joinAmounts(p, amounts(incoming.value, "p")),
      n: joinAmounts(n, amounts(incoming.value, "n")),
    },
    stamp,
  };
};

/** Remove all changes of the one blanked write, including repeated changes of this column. */
export function withoutIncrement(cell: Cell, stamp: Stamp, id?: EventId): Cell | undefined {
  const prefix = writeKey(stamp, id);
  const keep = (side: "p" | "n") =>
    Object.fromEntries(
      Object.entries(amounts(cell.value, side)).filter(([key]) => !key.startsWith(prefix)),
    );
  const value = { p: keep("p"), n: keep("n") };
  if (compareStamp(cell.stamp, stamp) !== 0) return { value, stamp: cell.stamp };
  let latest: Stamp | undefined;
  for (const write of counterWrites(value))
    if (latest === undefined || compareStamp(write.stamp, latest) > 0) latest = write.stamp;
  if (latest === undefined && Object.keys(value.p).length + Object.keys(value.n).length === 0)
    return undefined;
  return { value, stamp: latest ?? cell.stamp };
}

/** Sum in the same key order as Rust, including when a counter holds fractional increments. */
export function counterValue(value: CellValue): number {
  const sum = (side: Amounts) =>
    Object.keys(side)
      .sort()
      .reduce((held, key) => held + (side[key] ?? 0), 0);
  return sum(amounts(value, "p")) - sum(amounts(value, "n"));
}

/**
 * `lww` picks the newer stamp; `max` and `min` pick by value and fall back to the stamp on an
 * exact tie; `counter` accumulates. All four are lattice joins — commutative, associative and
 * idempotent over their normal forms — which is the whole reason any delivery order lands on
 * one state.
 */
export const strategies = {
  lww,
  max: byValue(1),
  min: byValue(-1),
  counter,
} satisfies Readonly<Record<StrategyName, Strategy>>;
