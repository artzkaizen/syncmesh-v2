/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type -- an input is whatever its procedure's schema takes, and is read back into that schema: every narrowing here is the codec's own */

import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import { fromBase64, toBase64 } from "../bytes.js";

/** What a value JSON cannot hold is written under, each with the way back. */
const REVIVED = {
  "@syncmesh/date": (text: string) => new Date(text),
  "@syncmesh/instant": (text: string) => Temporal.Instant.from(text),
  "@syncmesh/bigint": (text: string) => BigInt(text),
  "@syncmesh/bytes": (text: string) => fromBase64(text),
} satisfies Readonly<Record<string, (text: string) => unknown>>;

type Marker = keyof typeof REVIVED;
const isMarker = (key: string | undefined): key is Marker => key !== undefined && key in REVIVED;
const marked = (marker: Marker, text: string) => ({ [marker]: text });

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => {
  if (typeof value !== "object" || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const eachValue = (
  value: Readonly<Record<string, unknown>>,
  walk: (inner: unknown) => unknown,
): Readonly<Record<string, unknown>> =>
  Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, walk(inner)]));

const plain = (value: unknown): unknown => {
  if (typeof value === "bigint") return marked("@syncmesh/bigint", `${value}`);
  if (typeof value === "function" || typeof value === "symbol")
    throw new TypeError("a function is no part of an input that can be kept");
  if (typeof value !== "object" || value === null) return value;
  if (value instanceof Date) return marked("@syncmesh/date", value.toISOString());
  if (value instanceof Temporal.Instant) return marked("@syncmesh/instant", value.toString());
  if (value instanceof Uint8Array) return marked("@syncmesh/bytes", toBase64(value));
  if (Array.isArray(value)) return value.map(plain);
  if (isRecord(value)) return eachValue(value, plain);
  throw new TypeError("a class instance is no part of an input that can be kept");
};

const revived = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(revived);
  if (!isRecord(value)) return value;
  const [marker, ...more] = Object.keys(value);
  const text = marker === undefined ? undefined : value[marker];
  if (isMarker(marker) && more.length === 0 && typeof text === "string")
    return REVIVED[marker](text);
  return eachValue(value, revived);
};

/**
 * A call's input as text this device can keep beside the write it made; `undefined` for a call
 * with none, and for one that holds what no text can, which is then kept nowhere.
 */
export const packInput = (input: unknown): string | undefined =>
  input === undefined
    ? undefined
    : Result.try(() => JSON.stringify(plain(input))).unwrapOr(undefined);

/** What {@link packInput} was given, or `undefined` where nothing was kept. */
export const unpackInput = (packed: string | undefined): unknown =>
  packed === undefined
    ? undefined
    : Result.try(() => revived(JSON.parse(packed))).unwrapOr(undefined);
