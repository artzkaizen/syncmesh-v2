import { panic } from "@syncmesh/result";

import type { OpenApiDocument } from "./contract.js";
import type { HttpFace, ProcedureRoute } from "./routes.js";

import { openApi, routeContract } from "./contract.js";

/** The document's own version where the HTTP face has none. */
const UNVERSIONED = "1";

/** The title of a document nobody titled. */
const UNTITLED = "API";

/** The OpenAPI documents of one HTTP face: as data, and as what is answered at each address. */
export interface ServedDocuments {
  /**
   * The document for one version; with none asked for, the latest the server serves.
   *
   * @throws {Panic} For a version the server does not serve.
   */
  readonly document: (version?: number) => OpenApiDocument;
  /** The address of each document, where `http.info` asked for one to be served. */
  readonly served: ReadonlyMap<string, () => OpenApiDocument>;
}

/**
 * The OpenAPI documents made from the routes a server serves, one per version of its HTTP face,
 * so a document and the routes cannot disagree.
 */
export function serveDocuments(
  routes: readonly ProcedureRoute[],
  face: HttpFace = {},
): ServedDocuments {
  const base = (face.base ?? "").replace(/\/+$/, "");
  const title = face.info?.title ?? UNTITLED;
  const versions = face.versions;
  const document = (asked?: number): OpenApiDocument => {
    if (versions === undefined) {
      if (asked !== undefined)
        panic(`openapi({ version: ${asked} }): this server serves no versions`);
      return openApi(routeContract(routes), { title, version: UNVERSIONED });
    }
    const version = asked ?? Math.max(...versions);
    if (!versions.includes(version))
      panic(`openapi({ version: ${version} }): this server serves ${versions.join(", ")}`);
    const within = routes.filter((route) => route.version === version);
    return openApi(routeContract(within), { title, version: String(version) });
  };
  const served = new Map<string, () => OpenApiDocument>();
  if (face.info !== undefined) {
    if (versions === undefined) served.set(`${base}/openapi.json`, () => document());
    for (const version of versions ?? [])
      served.set(`${base}/v${version}/openapi.json`, () => document(version));
  }
  return { document, served };
}
