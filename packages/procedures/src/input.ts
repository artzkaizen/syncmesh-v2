import type { StandardResult, StandardSchemaV1 } from "@syncmesh/schema";

import { speaksJsonSchema } from "@syncmesh/schema";

import { partitionField } from "./acting.js";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- this is a Standard Schema: it is handed whatever a caller sent and is the parse of it */

type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What the app's own schema made of the input, with the partition's id put beside it. */
const beside = (
  inner: StandardResult<unknown>,
  field: string,
  id: string,
): StandardResult<Fields> => {
  if (inner.issues !== undefined) return inner;
  if (inner.value !== undefined && !isFields(inner.value))
    return { issues: [{ message: `an input beside ${field} is an object` }] };
  return { value: { ...inner.value, [field]: id } };
};

/** The app's JSON Schema with the partition's id as one more required text field. */
const describedBeside = (inner: StandardSchemaV1 | undefined, field: string) => {
  const standard = inner?.["~standard"];
  if (standard !== undefined && !speaksJsonSchema(standard)) return undefined;
  const converter =
    (side: "input" | "output") =>
    (options: { readonly target: "draft-2020-12" | "draft-07" | "openapi-3.0" }) => {
      const own: Fields =
        standard === undefined ? { type: "object" } : standard.jsonSchema[side](options);
      const properties = isFields(own.properties) ? own.properties : {};
      const required = Array.isArray(own.required) ? own.required : [];
      return {
        ...own,
        properties: { ...properties, [field]: { type: "string" } },
        required: [...required.filter((name) => name !== field), field],
      };
    };
  return { input: converter("input"), output: converter("output") };
};

/**
 * The input schema of a procedure in a partition: the app's own schema, and the partition's id
 * as a field every call carries by the time it is parsed. The handler's `input` always has it.
 */
export function partitionInput(
  partition: string,
  inner: StandardSchemaV1 | undefined,
): StandardSchemaV1<unknown, Fields> {
  const field = partitionField(partition);
  const validate = (value: unknown): StandardResult<Fields> | Promise<StandardResult<Fields>> => {
    const id = isFields(value) ? value[field] : undefined;
    if (typeof id !== "string" || id === "")
      return { issues: [{ message: `${field} says which ${partition} the call is about` }] };
    const parsed = inner === undefined ? { value: {} } : inner["~standard"].validate(value);
    return parsed instanceof Promise
      ? parsed.then((settled) => beside(settled, field, id))
      : beside(parsed, field, id);
  };
  const standard = { version: 1 as const, vendor: "syncmesh", validate };
  const jsonSchema = describedBeside(inner, field);
  if (jsonSchema !== undefined) Object.assign(standard, { jsonSchema });
  return { "~standard": standard };
}

/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion */
