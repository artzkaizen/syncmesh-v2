import {
  AuthorityUnreachable,
  InputInvalid,
  NoActivePartition,
  NoBodyBound,
  NotAllowed,
  Invalid,
  NeedsUpdate,
  NothingWritten,
  ServerUnreachable,
  SignedOut,
  StoreFailed,
} from "@syncmesh/procedures";
import { TaggedError, isTaggedError, serializeTagged } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

/**
 * A value as text one process of a server sends another, and back. JSON, with the values a row,
 * an input or a failure can hold and JSON cannot: a time, bytes, a `bigint`, a `Map`, a `Set`,
 * `undefined` and an error under its own class. A class of the app's own arrives as its fields.
 *
 * @module
 */

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-type-aliases, anti-slop/no-object-parameters, anti-slop/no-known-value-widening -- this file is the wire boundary between two processes: a value has no shape here until the call it belongs to reads it */

/** The key a value JSON has no form for is written under. An object of the app's own that has it is escaped. */
const FORM = "~";

type Written = readonly [form: string, held?: unknown];

const TEMPORAL = {
  Instant: Temporal.Instant,
  Duration: Temporal.Duration,
  PlainDate: Temporal.PlainDate,
  PlainTime: Temporal.PlainTime,
  PlainDateTime: Temporal.PlainDateTime,
  ZonedDateTime: Temporal.ZonedDateTime,
} as const;

/** The failures of this library that cross, revived into their classes; any other is made under its tag. */
const FAILURES = new Map<string, new (fields: never) => Error>([
  ["AuthorityUnreachable", AuthorityUnreachable],
  ["InputInvalid", InputInvalid],
  ["NoActivePartition", NoActivePartition],
  ["NoBodyBound", NoBodyBound],
  ["NotAllowed", NotAllowed],
  ["NothingWritten", NothingWritten],
  ["Invalid", Invalid],
  ["NeedsUpdate", NeedsUpdate],
  ["ServerUnreachable", ServerUnreachable],
  ["SignedOut", SignedOut],
  ["StoreFailed", StoreFailed],
]);

export const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
export const fromBase64 = (text: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(Buffer.from(text, "base64"));

const temporalName = (value: object): keyof typeof TEMPORAL | undefined => {
  for (const [name, kind] of Object.entries(TEMPORAL))
    if (value instanceof kind) return name as keyof typeof TEMPORAL;
  return undefined;
};

/** The form of a value JSON cannot hold, or nothing for one it can. */
const special = (value: unknown): Written | undefined => {
  if (value === undefined) return ["undefined"];
  if (typeof value === "bigint") return ["bigint", value.toString()];
  if (typeof value === "number" && !Number.isFinite(value)) return ["number", `${value}`];
  if (typeof value !== "object" || value === null) return undefined;
  if (value instanceof Date) return ["date", value.getTime()];
  if (value instanceof Uint8Array) return ["bytes", toBase64(value)];
  if (value instanceof Map) return ["map", [...value].map(([k, v]) => [write(k), write(v)])];
  if (value instanceof Set) return ["set", [...value].map(write)];
  if (isTaggedError(value)) return ["tagged", writeFields(serializeTagged(value))];
  if (value instanceof Error) return ["error", { name: value.name, message: value.message }];
  const name = temporalName(value);
  return name === undefined ? undefined : [name, (value as Temporal.Instant).toString()];
};

const writeFields = (value: object): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).map(([key, held]) => [key, write(held)]));

const write = (value: unknown): unknown => {
  const form = special(value);
  if (form !== undefined) return { [FORM]: form };
  if (Array.isArray(value)) return value.map(write);
  if (typeof value !== "object" || value === null) return value;
  const fields = writeFields(value);
  return FORM in fields ? { [FORM]: ["object", Object.entries(fields)] } : fields;
};

const revived = (fields: Record<string, unknown>): Error => {
  const { _tag, ...rest } = fields;
  const tag = String(_tag);
  const known = FAILURES.get(tag) ?? (TaggedError(tag) as new (fields: never) => Error);
  return new known(rest as never);
};

const readForm = ([form, held]: Written): unknown => {
  if (form in TEMPORAL) return TEMPORAL[form as keyof typeof TEMPORAL].from(String(held));
  switch (form) {
    case "undefined":
      return undefined;
    case "bigint":
      return BigInt(String(held));
    case "number":
      return Number(held);
    case "date":
      return new Date(Number(held));
    case "bytes":
      return fromBase64(String(held));
    case "map":
      return new Map((held as [unknown, unknown][]).map(([k, v]) => [read(k), read(v)]));
    case "set":
      return new Set((held as unknown[]).map(read));
    case "tagged":
      return revived(readFields(held as object));
    case "error": {
      const { name, message } = held as { name: string; message: string };
      return Object.assign(new Error(message), { name });
    }
    case "object":
      return Object.fromEntries((held as [string, unknown][]).map(([k, v]) => [k, read(v)]));
    default:
      throw new Error(`a value of the form ${form} was sent by another build of this server`);
  }
};

const readFields = (value: object): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).map(([key, held]) => [key, read(held)]));

const read = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(read);
  if (typeof value !== "object" || value === null) return value;
  if (FORM in value) return readForm(value[FORM] as Written);
  return readFields(value);
};

export const encode = (value: unknown): Uint8Array =>
  new TextEncoder().encode(JSON.stringify(write(value)));
/** @throws When the bytes are not what {@link encode} makes. */
export const decode = (bytes: Uint8Array): unknown =>
  read(JSON.parse(new TextDecoder().decode(bytes)));
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-type-aliases, anti-slop/no-object-parameters, anti-slop/no-known-value-widening */
