import type { Runnable } from "@syncmesh/drizzle";
import type { Output, StandardSchemaV1 } from "@syncmesh/schema";

import type {
  AuthorityDef,
  DeclaredErrors,
  MutationDef,
  QueryContext,
  MutationContext,
  QueryDef,
  QueryMethod,
  RouteMeta,
  WriteMethod,
} from "./procedures.js";

/**
 * The grammar of D50: `procedure().route({ method, path })`, and the `query` and `mutation`
 * chains before it. Every procedure it builds is marked `legacy`, which is what keeps it served
 * at a route of its own and about whichever partition id its input carries. `schema.query` and
 * `schema.mutation` replace it; this file goes when the last app has moved.
 */

/**
 * The bodiless half of the chain: after `.input()`, `.output(schema)` declares the answer and
 * `.authority()` names who decides. Typestate makes a gate body in shared code unrepresentable —
 * after `.output()` there is no `.handler` to call (book ch. 7).
 */
const gateChain =
  (via: "query" | "mutation", route: RouteMeta | undefined, schema: StandardSchemaV1 | undefined) =>
  <I>() => ({
    output: <O extends StandardSchemaV1>(output: O) => {
      const settled = (errors?: DeclaredErrors): AuthorityDef<I, Output<O>> => {
        const def = { kind: "authority" as const, via, output, legacy: true as const };
        if (schema !== undefined) Object.assign(def, { schema });
        if (route !== undefined) Object.assign(def, { route });
        if (errors !== undefined) Object.assign(def, { errors });
        return def;
      };
      return {
        authority: () => settled(),
        errors: (errors: DeclaredErrors) => ({ authority: () => settled(errors) }),
      };
    },
  });

/**
 * A read that runs **on this device**, against local SQLite, with no network in it. Unmarked
 * because it is the ordinary case (D26); what carries a qualifier is the `.authority()`
 * terminal — the call that needs a server and therefore fails on a ward with no signal —
 * because that is the one a reader has to notice.
 */
const withRoute = <D extends object>(def: D, route: RouteMeta | undefined): D =>
  route === undefined ? def : Object.assign(def, { route });

const queryHead = (route?: RouteMeta) => ({
  input: <S extends StandardSchemaV1>(schema: S) => ({
    handler: <T>(run: QueryDef<Output<S>, T>["run"]): QueryDef<Output<S>, T> =>
      withRoute({ kind: "query", schema, run, legacy: true }, route),
    ...gateChain("query", route, schema)<Output<S>>(),
  }),
  handler: <T>(run: QueryDef<void, T>["run"]): QueryDef<void, T> =>
    withRoute({ kind: "query", run, legacy: true }, route),
});

const mutationHead = (route?: RouteMeta) => ({
  input: <S extends StandardSchemaV1>(schema: S) => ({
    handler: <T>(run: MutationDef<Output<S>, T>["run"]): MutationDef<Output<S>, T> =>
      withRoute({ kind: "mutation", schema, run, legacy: true }, route),
    ...gateChain("mutation", route, schema)<Output<S>>(),
  }),
  handler: <T>(run: MutationDef<void, T>["run"]): MutationDef<void, T> =>
    withRoute({ kind: "mutation", run, legacy: true }, route),
});

export const query = { ...queryHead(), route: (route: RouteMeta) => queryHead(route) };

/** A write that runs on this device, inside one transaction, as one event. */
export const mutation = { ...mutationHead(), route: (route: RouteMeta) => mutationHead(route) };

/**
 * One builder for all three kinds (ledger A): a contract is everything before the
 * terminal, and the terminal only says where it runs — `.handler()` here, `.authority()`
 * there. The HTTP method says what it is: GET/QUERY is a query, everything else a
 * mutation — so there is no `.via()` step, and a POST on a query is unrepresentable:
 *
 * ```ts
 * procedure().route({ method: "POST", path: "/books" })
 *   .input(BookInput).output(Book).handler(async ({ db, input }) => …);
 * procedure().route({ method: "POST", path: "/issues/number" })
 *   .input(Claim).output(Numbered).errors({ NO_SUCH_ISSUE: … }).authority();
 * ```
 *
 * The established `query` / `mutation` chains below keep working unchanged; this is
 * the single vocabulary new code uses. Defs built here are byte-identical to theirs.
 */
export type QueryRun<I, T> = (args: QueryContext<I>) => Runnable<T>;
export type MutationRun<I, T> = (args: MutationContext<I>) => Promise<T> | T;
export type HandlerRun<V extends "query" | "mutation", I, T> = V extends "query"
  ? QueryRun<I, T>
  : MutationRun<I, T>;
export type ProcDef<V extends "query" | "mutation", I, T> = V extends "query"
  ? QueryDef<I, T>
  : MutationDef<I, T>;

export interface ProcedureBuilder {
  /**
   * Method is required and determines the kind: GET/QUERY builds a query chain,
   * POST/PUT/PATCH/DELETE a mutation chain. No `.via()` step — the method says it.
   */
  readonly route: <M extends QueryMethod | WriteMethod>(
    route: Omit<RouteMeta, "method"> & { readonly method: M },
  ) => RoutedChain<M extends QueryMethod ? "query" : "mutation">;
}
export interface RoutedChain<V extends "query" | "mutation"> {
  readonly input: <S extends StandardSchemaV1>(schema: S) => InputChain<V, Output<S>>;
  readonly handler: <T>(run: HandlerRun<V, void, T>) => ProcDef<V, void, T>;
  readonly output: <O extends StandardSchemaV1>(output: O) => OutputChain<void, Output<O>>;
}
export interface InputChain<V extends "query" | "mutation", I> {
  readonly handler: <T>(run: HandlerRun<V, I, T>) => ProcDef<V, I, T>;
  readonly output: <O extends StandardSchemaV1>(output: O) => OutputChain<I, Output<O>>;
}
export interface OutputChain<I, O> {
  /** No `.handler` after `.output()`: a bodiless chain is an authority call, by typestate. */
  readonly authority: () => AuthorityDef<I, O>;
  readonly errors: (errors: DeclaredErrors) => {
    readonly authority: () => AuthorityDef<I, O>;
  };
}
export function procedure(): ProcedureBuilder {
  return {
    // SAFETY: the method literal selects the chain; the conditional return type
    // restores the kind for callers, so a GET chain only builds query defs.
    route: ((route: RouteMeta) =>
      route.method === "GET" || route.method === "QUERY"
        ? routedQuery(route)
        : routedMutation(route)) as ProcedureBuilder["route"],
  };
}
const outputed = <V extends "query" | "mutation", I, O extends StandardSchemaV1>(
  via: V,
  route: RouteMeta,
  schema: StandardSchemaV1 | undefined,
  output: O,
): OutputChain<I, Output<O>> => {
  const settled = (errors?: DeclaredErrors): AuthorityDef<I, Output<O>> => {
    const def = { kind: "authority" as const, via, output, legacy: true as const };
    if (schema !== undefined) Object.assign(def, { schema });
    if (errors !== undefined) Object.assign(def, { errors });
    // route is always present here — unlike gateChain, no terminal is reachable
    // before .route(), so this assigns unconditionally rather than conditionally.
    Object.assign(def, { route });
    // SAFETY: same object shape gateChain builds (kind/via/output plus optional
    // schema/errors/route); the only difference is route is guaranteed, not optional.
    return def as AuthorityDef<I, Output<O>>;
  };
  return {
    authority: () => settled(),
    errors: (errors) => ({ authority: () => settled(errors) }),
  };
};

const routedQuery = (route: RouteMeta): RoutedChain<"query"> => ({
  input: (schema) => ({
    handler: (run) => ({ kind: "query", schema, run, route, legacy: true }),
    output: (output) => outputed("query", route, schema, output),
  }),
  handler: (run) => ({ kind: "query", run, route, legacy: true }),
  output: (output) => outputed("query", route, undefined, output),
});

const routedMutation = (route: RouteMeta): RoutedChain<"mutation"> => ({
  input: (schema) => ({
    handler: (run) => ({ kind: "mutation", schema, run, route, legacy: true }),
    output: (output) => outputed("mutation", route, schema, output),
  }),
  handler: (run) => ({ kind: "mutation", run, route, legacy: true }),
  output: (output) => outputed("mutation", route, undefined, output),
});
