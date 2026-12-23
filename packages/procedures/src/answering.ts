import type { Mesh, MeshSchema } from "@syncmesh/client";
import type { PresenceMap } from "@syncmesh/schema";

import { omitUndefined } from "@syncmesh/result";

import type { CallerOptions, ProcedureCall } from "./call.js";
import type { ServerFiles } from "./files/server-files.js";
import type { HandlerOptions } from "./http.js";
import type { IdempotencyStore } from "./idempotency.js";
import type { Router } from "./procedures.js";
import type { Recovery } from "./recovery/recovery.js";
import type { resolveFace } from "./server-face.js";

import { createCaller, rememberAnswers } from "./call.js";
import { createHandler } from "./http.js";
import { guardCalls } from "./recovery/guard.js";

/** What a server answers calls with. */
export interface AnsweringDeps<R extends Router, PC extends PresenceMap> {
  readonly options: Pick<CallerOptions<R, PC>, "handlers" | "log" | "traceparent"> & {
    readonly schema: MeshSchema;
  };
  readonly procedures: R;
  readonly mesh: Mesh<"sqlite", PC>;
  readonly files: ServerFiles;
  /** Which organizations it only listens to for now; absent on a server with no database of its own. */
  readonly recovery: Pick<Recovery, "listening"> | undefined;
  /** Where the answer to each call is kept, for one that is sent again. */
  readonly kept: IdempotencyStore;
  readonly authenticate: HandlerOptions["authenticate"];
  readonly face: Pick<ReturnType<typeof resolveFace>, "path" | "routes" | "names" | "documents">;
}

/** A server's procedures by name, and behind their routes. */
export function answerCalls<R extends Router, PC extends PresenceMap>(deps: AnsweringDeps<R, PC>) {
  const { options, procedures, mesh, files, recovery, authenticate, face } = deps;
  const { handlers, log, traceparent, schema } = options;
  const caller = createCaller<R, PC>({
    procedures,
    mesh,
    files,
    ...omitUndefined({ handlers, log, traceparent }),
  });
  const guarded =
    recovery === undefined ? caller : guardCalls(caller, { procedures, schema, recovery });
  const call: ProcedureCall = rememberAnswers(guarded, deps.kept);
  const procedureHandler = createHandler(
    omitUndefined({
      routes: face.routes,
      call,
      authenticate,
      server: { path: face.path, names: face.names },
      documents: face.documents.served,
    }),
  );
  return { call, procedureHandler };
}
