import type { StandardSchemaV1 } from "@syncmesh/schema";

import type { CallRoute, DeclaredErrors, ProcedureDef, Router } from "./procedures.js";

import { isDef } from "./procedures.js";

/** Every `(name, def)` leaf of the router, walked once. */
export const leaves = (node: Router, prefix = ""): readonly (readonly [string, ProcedureDef])[] =>
  Object.entries(node).flatMap(([name, child]) => {
    const path = prefix === "" ? name : `${prefix}.${name}`;
    return isDef(child) ? [[path, child] as const] : leaves(child, path);
  });

/** Walks `books.list` to the procedure it names, or `undefined` where the router has no such leaf. */
export const findProcedure = (router: Router, name: string): ProcedureDef | undefined => {
  let node: ProcedureDef | Router | undefined = router;
  for (const step of name.split(".")) {
    if (node === undefined || isDef(node)) return undefined;
    node = node[step];
  }
  return node !== undefined && isDef(node) ? node : undefined;
};

/**
 * One procedure as a host serves it: everything a router needs to register it as a route of its
 * own, validate it and describe it, with the schemas themselves and not their names.
 *
 * @example
 * for (const route of server.routes)
 *   app.route(route.method, route.path, async ({ body, session }) =>
 *     httpAnswer(await server.call(route.name, body, { caller: session.caller })));
 */
export interface ProcedureRoute extends CallRoute {
  /** The dotted name `call` takes: `rooms.reserveName`. */
  readonly name: string;
  readonly kind: ProcedureDef["kind"];
  /** The `{name}` segments of the path, in order. Each is a field of the input. */
  readonly params: readonly string[];
  readonly tags?: readonly string[];
  /** The input's schema. A `GET` carries the input in its query string, so it must accept strings. */
  readonly input?: StandardSchemaV1;
  /** Declared by an `.authority()` procedure only: the answer's shape. */
  readonly output?: StandardSchemaV1;
  /** Declared by an `.authority()` procedure only: the failures it names, each a 422. */
  readonly errors?: DeclaredErrors;
}

const PATH_PARAM = /\{([^{}/]+)\}/g;

/** The `{name}` segments of a route path, in order. */
export const pathParams = (path: string): readonly string[] =>
  [...path.matchAll(PATH_PARAM)].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));

/** Where a procedure is served: its `.route()`, or `POST /<group>/<leaf>` when it declared none. */
export const callRoute = (name: string, def: ProcedureDef): CallRoute => ({
  method: def.route?.method ?? "POST",
  path: def.route?.path ?? `/${name.replaceAll(".", "/")}`,
});

/** Every procedure of the router as a route, in declaration order. */
export const procedureRoutes = (router: Router): readonly ProcedureRoute[] =>
  leaves(router).map(([name, def]) => {
    const served = callRoute(name, def);
    const route = { name, kind: def.kind, ...served, params: pathParams(served.path) };
    if (def.route?.tags !== undefined) Object.assign(route, { tags: def.route.tags });
    if (def.schema !== undefined) Object.assign(route, { input: def.schema });
    if (def.kind !== "authority") return route;
    if (def.output !== undefined) Object.assign(route, { output: def.output });
    if (def.errors !== undefined) Object.assign(route, { errors: def.errors });
    return route;
  });
