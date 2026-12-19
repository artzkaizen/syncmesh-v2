import type { JsonValue } from "@syncmesh/kernel";
import type { StandardSchemaV1 } from "@syncmesh/schema";

import { isJsonArray, jsonObject } from "@syncmesh/kernel";
import { Result, omitUndefined } from "@syncmesh/result";
import { speaksJsonSchema } from "@syncmesh/schema";

import type { CallRoute, ProcedureDef, Router } from "./procedures.js";

import { callRoute, leaves, pathParams, type ProcedureRoute } from "./routes.js";

/**
 * The router as plain data, for everything downstream of the procedures: a `contract.json` a
 * build ships, and OpenAPI. Both are read off the routes a host
 * serves, so what is described and what is served cannot disagree.
 */

/** One procedure of {@link contractJson}: everything about it a build can write down. */
export interface ContractLeaf {
  readonly path: string;
  readonly kind: ProcedureDef["kind"];
  /** Which grammar declared it: for a gate, whether it is read-shaped or the write gate. */
  readonly via: "query" | "mutation";
  /**
   * Where it is served; `path` segments in braces are fields of the input. Absent for a
   * procedure that is not reachable over plain HTTP.
   */
  readonly route?: CallRoute & { readonly tags?: readonly string[] };
  readonly errors?: Readonly<Record<string, { readonly message?: string }>>;
  /** The input's JSON Schema; `true` where there is a schema that could not be described. */
  readonly input?: JsonValue | true;
  readonly output?: JsonValue | true;
}

export interface ContractJsonOptions {
  /**
   * How a Standard Schema becomes JSON Schema, for a validator that does not say so itself.
   * Absent, the schema's own Standard JSON Schema converter (`~standard.jsonSchema`, which zod 4
   * carries); one with neither is noted as present and not described.
   */
  readonly jsonSchema?: (schema: StandardSchemaV1) => JsonValue | undefined;
}

/** What a build writes to `contract.json`: every procedure, its route, errors and schemas. */
export interface ContractJson {
  readonly version: 2;
  readonly procedures: readonly ContractLeaf[];
}

type SchemaSide = "input" | "output";

/** The schema as its own converter describes it, where it has one that answers. */
const standardJsonSchema = (schema: StandardSchemaV1, side: SchemaSide): JsonValue | undefined => {
  const standard = schema["~standard"];
  if (!speaksJsonSchema(standard)) return undefined;
  return Result.try({
    // SAFETY: a JSON Schema is JSON by definition; the converter's own type is the wider record
    try: () => standard.jsonSchema[side]({ target: "draft-2020-12" }) as JsonValue,
    catch: () => undefined,
  }).unwrapOr(undefined);
};

const described = (
  schema: StandardSchemaV1 | undefined,
  side: SchemaSide,
  options: ContractJsonOptions,
): JsonValue | true | undefined =>
  schema === undefined
    ? undefined
    : (options.jsonSchema?.(schema) ?? standardJsonSchema(schema, side) ?? true);

/** The contract as plain JSON, for a build to write beside the bundle and a tool to read back. */
export function contractJson(router: Router, options: ContractJsonOptions = {}): ContractJson {
  return {
    version: 2,
    procedures: leaves(router).map(([name, def]): ContractLeaf => {
      const gate = def.kind === "authority" ? def : undefined;
      const served = callRoute(name, def);
      return omitUndefined({
        path: name,
        kind: def.kind,
        via: gate?.via ?? (def.kind === "mutation" ? "mutation" : "query"),
        route:
          served === undefined ? undefined : omitUndefined({ ...served, tags: def.route?.tags }),
        errors: def.legacy === true ? gate?.errors : def.errors,
        input: described(def.schema, "input", options),
        output: described(def.legacy === true ? gate?.output : def.output, "output", options),
      });
    }),
  };
}

/**
 * The routes a server serves as the contract's leaves, so the document is made from exactly what
 * is served: each route's full path, and the schemas it carries.
 */
export const routeContract = (
  routes: readonly ProcedureRoute[],
  options: ContractJsonOptions = {},
): ContractJson => ({
  version: 2,
  procedures: routes.map((route) =>
    omitUndefined({
      path: route.name,
      kind: route.kind,
      via: route.kind === "mutation" ? ("mutation" as const) : ("query" as const),
      route: omitUndefined({ method: route.method, path: route.path, tags: route.tags }),
      errors: route.errors,
      input: described(route.input, "input", options),
      output: described(route.output, "output", options),
    }),
  ),
});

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
 * OpenAPI 3.1 from the contract: every procedure under the method and path it is served at, its
 * real input and output schemas, the fields of a `GET`'s input as query parameters, and its
 * declared errors under 422.
 */
export function openApi(contract: ContractJson, info: OpenApiInfo): OpenApiDocument {
  const paths: Record<string, Record<string, OpenApiOperation>> = {};
  for (const leaf of contract.procedures) {
    // a procedure with no route is not part of the HTTP face
    if (leaf.route === undefined) continue;
    const method = leaf.route.method.toLowerCase();
    const operation: OpenApiOperation = { operationId: leaf.path, responses: {} };
    if (leaf.route.tags !== undefined) operation.tags = leaf.route.tags;
    const input = leaf.input === true ? undefined : leaf.input;
    const inPath = pathParams(leaf.route.path);
    const fields = objectFields(input) ?? [];
    const parameters: OpenApiParameter[] = inPath.map((name) => ({
      name,
      in: "path",
      required: true,
      schema: fields.find((field) => field.name === name)?.schema ?? { type: "string" },
    }));
    if (method === "get")
      parameters.push(
        ...fields
          .filter((field) => !inPath.includes(field.name))
          .map((field) => ({ ...field, in: "query" }) satisfies OpenApiParameter),
      );
    else if (input !== undefined)
      operation.requestBody = { content: { "application/json": { schema: input } } };
    if (parameters.length > 0) operation.parameters = parameters;

    const output = leaf.output === true ? undefined : leaf.output;
    operation.responses["200"] =
      output === undefined
        ? { description: "the answer" }
        : { description: "the answer", content: { "application/json": { schema: output } } };
    if (leaf.input !== undefined) operation.responses["400"] = failure("the input was refused");
    const declared = Object.entries(leaf.errors ?? {});
    if (declared.length > 0)
      operation.responses["422"] = failure(
        declared.map(([tag, spec]) => `${tag}: ${spec.message ?? tag}`).join("; "),
      );
    paths[leaf.route.path] = { ...paths[leaf.route.path], [method]: operation };
  }
  return { openapi: "3.1.0", info, paths };
}
