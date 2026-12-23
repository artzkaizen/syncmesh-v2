import type { Logger } from "@syncmesh/engine";
import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";

import type { Router } from "./api.js";
import type { ContractJsonOptions, OpenApiInfo } from "./contract.js";
import type { ProcedureRoute } from "./routes.js";
import type { ServedDocuments } from "./served-face.js";
import type { ServerOpenApi, ServerOptions } from "./server.js";

import { contractJson, openApi } from "./contract.js";
import { leaves, resolveRoutes } from "./routes.js";
import { serveDocuments } from "./served-face.js";

/** Where a server's devices connect when it says nothing. */
export const DEFAULT_PATH = "/sync";

/** What a server serves, read off its options alone: the same in every process of one server. */
export interface ServerFace {
  readonly path: string;
  readonly routes: readonly ProcedureRoute[];
  /** Procedures with a route in no version this server serves. */
  readonly unserved: readonly string[];
  /** The `.server()` procedures a device calls under the sync path. */
  readonly names: ReadonlySet<string>;
  readonly documents: ServedDocuments;
  readonly openapi: ServerOpenApi;
}

/**
 * What a server serves, before it has opened anything.
 *
 * @throws {RoutesRefused} For a face that cannot be served, which is a mistake in the code.
 */
export function resolveFace<
  R extends Router,
  C extends ColumnsMap,
  PC extends PresenceMap,
  F = unknown,
>(options: Pick<ServerOptions<R, C, PC, F>, "procedures" | "http" | "path">): ServerFace {
  const { http, path = DEFAULT_PATH, procedures = {} } = options;
  const resolved = resolveRoutes(procedures, http);
  if (resolved.isErr()) throw resolved.error;
  const { routes, unserved } = resolved.value;
  const documents = serveDocuments(routes, http);
  const names = leaves(procedures).flatMap(([name, def]) =>
    def.kind === "authority" && def.legacy !== true ? [name] : [],
  );
  // SAFETY: the two signatures differ in their first argument, told apart by the title only the
  // earlier one carries
  const openapi = ((
    asked: OpenApiInfo | { readonly version?: number } = {},
    described: ContractJsonOptions = {},
  ) =>
    "title" in asked
      ? openApi(contractJson(procedures, described), asked)
      : documents.document(asked.version)) as ServerOpenApi;
  return { path, routes, unserved, names: new Set(names), documents, openapi };
}

/** Says which procedures no version of the server's HTTP face serves any longer. */
export const sayUnserved = (names: readonly string[], log: Logger): void => {
  for (const name of names)
    log.warn(
      "procedure.unserved",
      `${name} is in no version this server serves, and can be deleted`,
      { fields: { name } },
    );
};
