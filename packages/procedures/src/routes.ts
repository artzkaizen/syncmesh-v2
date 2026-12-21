import type { Result as ResultType } from "@syncmesh/result";
import type { StandardSchemaV1 } from "@syncmesh/schema";

import { Result, TaggedError } from "@syncmesh/result";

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
  /** A read or a write; `authority` for a gate of the `procedure().route()` grammar. */
  readonly kind: ProcedureDef["kind"];
  /** The `{name}` segments of the path, in order. Each is a field of the input. */
  readonly params: readonly string[];
  /** The version of the HTTP face this route is in; absent on a server that serves none. */
  readonly version?: number;
  readonly tags?: readonly string[];
  /** The input's schema. A `GET` carries the input in its query string, so it must accept strings. */
  readonly input?: StandardSchemaV1;
  /** What the procedure declared with `.output(…)`. */
  readonly output?: StandardSchemaV1;
  /** The failures it declared by name, each a 422. */
  readonly errors?: DeclaredErrors;
}

/** Where the `.http` routes are mounted, which versions are served, and the document's title. */
export interface HttpFace {
  /** What every route's path follows: `"/api"`. Absent, nothing. */
  readonly base?: string;
  /** The versions served, as whole numbers: `[1, 2]` serves `<base>/v1/…` and `<base>/v2/…`. */
  readonly versions?: readonly number[];
  /** With it, the OpenAPI document is served at `<base>/openapi.json`, or once per version. */
  readonly info?: { readonly title: string };
}

/** The server was told to serve an HTTP face it cannot: the sentence names what and where. */
export class RoutesRefused extends TaggedError("RoutesRefused")<{
  message: string;
}> {}

const PATH_PARAM = /\{([^{}/]+)\}/g;

/** The `{name}` segments of a route path, in order. */
export const pathParams = (path: string): readonly string[] =>
  [...path.matchAll(PATH_PARAM)].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));

/**
 * Where a procedure of the earlier grammar is served: its `.route()`, or `POST /<group>/<leaf>`
 * when it declared none.
 */
export const legacyRoute = (name: string, def: ProcedureDef): CallRoute => ({
  method: def.route?.method ?? "POST",
  path: def.route?.path ?? `/${name.replaceAll(".", "/")}`,
});

/** Where a procedure is served over plain HTTP, after the base; `undefined` for one that is not. */
export const callRoute = (name: string, def: ProcedureDef): CallRoute | undefined => {
  if (def.legacy === true) return legacyRoute(name, def);
  return def.http === undefined ? undefined : { method: def.http.method, path: def.http.path };
};

/** `notes.add` → `notes`: the group a procedure is listed under in the OpenAPI document. */
const group = (name: string): readonly string[] | undefined =>
  name.includes(".") ? [name.slice(0, name.lastIndexOf("."))] : undefined;

/** One procedure as a route at `path`, with everything it declared. */
const described = (name: string, def: ProcedureDef, served: CallRoute, path: string) => {
  const kind = def.kind === "authority" && def.legacy !== true ? def.via : def.kind;
  const route = { name, kind, method: served.method, path, params: pathParams(path) };
  const tags = def.legacy === true ? def.route?.tags : group(name);
  if (tags !== undefined) Object.assign(route, { tags });
  if (def.schema !== undefined) Object.assign(route, { input: def.schema });
  if (def.output !== undefined) Object.assign(route, { output: def.output });
  if (def.errors !== undefined) Object.assign(route, { errors: def.errors });
  return route satisfies ProcedureRoute;
};

const refused = (message: string) => Result.err(new RoutesRefused({ message }));

/** The methods a write is served over. Any page can make a browser send the others. */
const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Whether a procedure writes: a mutation, wherever its body lives. */
const writes = (def: ProcedureDef): boolean =>
  def.kind === "mutation" ||
  (def.kind === "authority" && def.legacy !== true && def.via === "mutation");

/** The base as every path follows it: no trailing slash, and nothing at all when there is none. */
const parseBase = (base = ""): ResultType<string, RoutesRefused> => {
  const trimmed = base.replace(/\/+$/, "");
  return trimmed === "" || trimmed.startsWith("/")
    ? Result.ok(trimmed)
    : refused(`http.base is "${base}": a base starts with a slash, as in "/api"`);
};

const parseVersions = (
  versions: readonly number[] | undefined,
): ResultType<readonly number[] | undefined, RoutesRefused> => {
  if (versions === undefined) return Result.ok(undefined);
  const whole = versions.every((version) => Number.isInteger(version) && version > 0);
  if (!whole || versions.length === 0 || new Set(versions).size !== versions.length)
    return refused(
      `http.versions is [${versions.join(", ")}]: versions are whole numbers from 1, each listed once`,
    );
  return Result.ok(versions);
};

/** The versions one route is in, or why its `since` and `until` cannot be served. */
const routeVersions = (
  name: string,
  def: ProcedureDef,
  versions: readonly number[] | undefined,
): ResultType<readonly (number | undefined)[], RoutesRefused> => {
  const { since, until } = def.http ?? {};
  if (versions === undefined)
    return since === undefined && until === undefined
      ? Result.ok([undefined])
      : refused(
          `${name} says ${since === undefined ? "until" : "since"}, and this server serves no versions: list them in http.versions`,
        );
  if (since !== undefined && until !== undefined && since > until)
    return refused(`${name} is since ${since} and until ${until}: it would be in no version`);
  return Result.ok(
    versions.filter((version) => version >= (since ?? version) && version <= (until ?? version)),
  );
};

/** What a server serves over plain HTTP, and the procedures whose versions are all switched off. */
export interface ServedRoutes {
  readonly routes: readonly ProcedureRoute[];
  /** Procedures with an `.http` line that is in none of the versions served: they can be deleted. */
  readonly unserved: readonly string[];
}

/**
 * Every route a router is served at under one HTTP face, or the reason it cannot be served: a
 * route that says `since` or `until` on a server with no versions, two routes with one method
 * and path in the same version, or a write served over a method that reads.
 */
export function resolveRoutes(
  router: Router,
  face: HttpFace = {},
): ResultType<ServedRoutes, RoutesRefused> {
  return Result.gen(function* () {
    const base = yield* parseBase(face.base);
    const versions = yield* parseVersions(face.versions);
    const routes: ProcedureRoute[] = [];
    const unserved: string[] = [];
    const taken = new Map<string, string>();
    for (const [name, def] of leaves(router)) {
      const served = callRoute(name, def);
      if (served === undefined) continue;
      if (!served.path.startsWith("/"))
        return refused(`${name} is served at "${served.path}": a path starts with a slash`);
      // the types say so too; a cast, or a router written in JavaScript, gets here without them
      if (writes(def) && !WRITES.has(served.method))
        return refused(
          `${name} is a write served over ${served.method}: a write is served over POST, PUT, PATCH or DELETE, because any page can make a browser send the rest with the person's cookie`,
        );
      const within = yield* routeVersions(name, def, versions);
      if (within.length === 0) unserved.push(name);
      for (const version of within) {
        const prefix = version === undefined ? base : `${base}/v${version}`;
        const route = described(name, def, served, `${prefix}${served.path}`);
        const key = `${route.method} ${route.path.replaceAll(PATH_PARAM, "{}")}`;
        const holder = taken.get(key);
        if (holder !== undefined)
          return refused(
            `${holder} and ${name} are both served at ${route.method} ${route.path}: one route answers one procedure`,
          );
        taken.set(key, name);
        routes.push(version === undefined ? route : { ...route, version });
      }
    }
    return Result.ok({ routes, unserved });
  });
}

/**
 * Every procedure of the router as a route, in declaration order.
 *
 * @throws {RoutesRefused} Where {@link resolveRoutes} refuses.
 */
export const procedureRoutes = (router: Router, face?: HttpFace): readonly ProcedureRoute[] => {
  const served = resolveRoutes(router, face);
  if (served.isErr()) throw served.error;
  return served.value.routes;
};
