import type { JsonValue } from "@syncmesh/kernel";

import { Result, TaggedError } from "@syncmesh/result";

export class MalformedPolicy extends TaggedError("MalformedPolicy")<{
  path: string;
  message: string;
}> {}

export const malformed = (path: string, message: string) =>
  Result.err(new MalformedPolicy({ path, message }));

/* oxlint-disable anti-slop/no-runtime-typeof -- parsing a synced JSON row is the I/O boundary */
export const isRecord = (v: JsonValue | undefined): v is { readonly [key: string]: JsonValue } =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const isString = (v: JsonValue | undefined): v is string => typeof v === "string";
export const isScalar = (v: JsonValue): v is string | number | boolean | null =>
  v === null || typeof v !== "object";
/** The same, for a position a malformed doc may simply have left out. */
export const isCellValue = (v: JsonValue | undefined): v is string | number | boolean | null =>
  v !== undefined && isScalar(v);
/* oxlint-enable anti-slop/no-runtime-typeof */
