import type { JsonValue } from "@syncmesh/kernel";
import type { StandardSchemaV1 } from "@syncmesh/schema";

import { isJsonArray, jsonObject } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { speaksJsonSchema } from "@syncmesh/schema";

import type { ProcedureRoute } from "./routes.js";

type SchemaSide = "input" | "output";

/** The schema as its own converter describes it (zod 4 carries one); nothing where it cannot. */
const jsonSchema = (
  schema: StandardSchemaV1 | undefined,
  side: SchemaSide,
): JsonValue | undefined => {
  const standard = schema?.["~standard"];
  if (standard === undefined || !speaksJsonSchema(standard)) return undefined;
  return Result.try({
    // SAFETY: a JSON Schema is JSON by definition; the converter's own type is the wider record
    try: () => standard.jsonSchema[side]({ target: "draft-2020-12" }) as JsonValue,
    catch: () => undefined,
  }).unwrapOr(undefined);
};

/** One parameter of an operation: a `{name}` of the path, or a field of a `GET`'s query string. */
interface OpenApiParameter {
  readonly name: string;
  readonly in: "path" | "query";
  readonly required: boolean;
  readonly schema: JsonValue;
}

interface OpenApiResponse {
  readonly description: string;
  readonly content?: Record<string, { readonly schema: JsonValue }>;
}

/** One operation of the document, as the routes can honestly fill it. */
export interface OpenApiOperation {
  readonly operationId: string;
  tags?: readonly string[];
  parameters?: readonly OpenApiParameter[];
  requestBody?: {
    readonly content: { readonly "application/json": { readonly schema: JsonValue } };
  };
  responses: Record<string, OpenApiResponse>;
}

export interface OpenApiInfo {
  readonly title: string;
  readonly version: string;
}

/** An OpenAPI 3.1 document: every procedure, by path and then by method. */
export interface OpenApiDocument {
  readonly openapi: "3.1.0";
  readonly info: OpenApiInfo;
  readonly paths: Readonly<Record<string, Readonly<Record<string, OpenApiOperation>>>>;
}

/** A failure as every route answers it: the code a caller branches on, and a sentence. */
const FAILURE_SCHEMA = {
  type: "object",
  required: ["code", "message"],
  properties: { code: { type: "string" }, message: { type: "string" } },
} satisfies JsonValue;

const failure = (description: string): OpenApiResponse => ({
  description,
  content: { "application/json": { schema: FAILURE_SCHEMA } },
});

/** The properties of an object schema, and which of them it requires. */
const objectFields = (schema: JsonValue | undefined) => {
  const properties = jsonObject(jsonObject(schema)?.properties);
  if (properties === undefined) return undefined;
  const required = jsonObject(schema)?.required;
  const needed = isJsonArray(required) ? required : [];
  return Object.entries(properties).map(([name, field]) => ({
    name,
    schema: field,
    required: needed.includes(name),
  }));
};

/**
 * OpenAPI 3.1 from the routes a server serves: every procedure under its method and path, its
 * real input and output schemas, the fields of a `GET`'s input as query parameters, and its
 * declared errors under 422.
 */
export function openApi(routes: readonly ProcedureRoute[], info: OpenApiInfo): OpenApiDocument {
  const paths: Record<string, Record<string, OpenApiOperation>> = {};
  for (const route of routes) {
    const method = route.method.toLowerCase();
    const operation: OpenApiOperation = { operationId: route.name, responses: {} };
    if (route.tags !== undefined) operation.tags = route.tags;
    const input = jsonSchema(route.input, "input");
    const fields = objectFields(input) ?? [];
    const parameters: OpenApiParameter[] = route.params.map((name) => ({
      name,
      in: "path",
      required: true,
      schema: fields.find((field) => field.name === name)?.schema ?? { type: "string" },
    }));
    if (method === "get")
      parameters.push(
        ...fields
          .filter((field) => !route.params.includes(field.name))
          .map((field) => ({ ...field, in: "query" }) satisfies OpenApiParameter),
      );
    else if (input !== undefined)
      operation.requestBody = { content: { "application/json": { schema: input } } };
    if (parameters.length > 0) operation.parameters = parameters;

    const output = jsonSchema(route.output, "output");
    operation.responses["200"] =
      output === undefined
        ? { description: "the answer" }
        : { description: "the answer", content: { "application/json": { schema: output } } };
    if (route.input !== undefined) operation.responses["400"] = failure("the input was refused");
    const declared = Object.entries(route.errors ?? {});
    if (declared.length > 0)
      operation.responses["422"] = failure(
        declared.map(([tag, spec]) => `${tag}: ${spec.message ?? tag}`).join("; "),
      );
    paths[route.path] = { ...paths[route.path], [method]: operation };
  }
  return { openapi: "3.1.0", info, paths };
}
