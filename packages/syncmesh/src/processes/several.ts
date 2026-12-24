import type { Logger } from "@syncmesh/engine";
import type { AuthUser, CallOptions, CallOutcome, Router } from "@syncmesh/procedures";
import type { OperatedSchema, ServerFace } from "@syncmesh/procedures/internal";

import { accessPath } from "@syncmesh/procedures";
import {
  MESH_SURFACES,
  authHooks,
  dutyAsks,
  dutyOperations,
  mounted,
  openRequestDoor,
  filesPath,
} from "@syncmesh/procedures/internal";
import { bunWebSocket, streamPath } from "@syncmesh/relay";
import { Result } from "@syncmesh/result";

import type { Opened, RunsDeps } from "./runs.js";
import type { OwnerLock, TurnTiming } from "./tenure.js";

import { operatePath } from "../remote/door.js";
import { passedAccess } from "./access.js";
import { createAsker, createReceiver, passedPath } from "./asking.js";
import { createDoor, runningServer } from "./door.js";
import { passedOperate } from "./operations.js";
import { routedApi } from "./routed-api.js";
import { createRuns } from "./runs.js";
import { passedStatus } from "./status.js";
import { createTurn } from "./turn.js";
import { unansweredCall } from "./unanswered.js";

export interface SeveralDeps<R extends Router, B extends Opened> extends RunsDeps<B> {
  readonly face: ServerFace;
  readonly procedures: R;
  readonly schema: OperatedSchema;
  readonly address: string | undefined;
  /** Whether any table holds files, which are then sent and asked for under the sync path. */
  readonly files: boolean;
  /** Opens the lock on the server's database, on a connection of its own. */
  readonly lock: () => Promise<OwnerLock>;
  /** Gives back what the lock was opened with, once this process is done. */
  readonly release: () => Promise<void>;
  readonly maxBacklogBytes: number | undefined;
  readonly timing: TurnTiming;
  readonly log: Logger;
}

/**
 * One server, whichever of its processes is asked. Each process holds this in place of the
 * server itself: calls, requests and connections go to the server where sync runs, which is
 * here or in another process, and the caller cannot tell which (plan/decisions/D55.md).
 */
export async function openSeveral<R extends Router, B extends Opened>(deps: SeveralDeps<R, B>) {
  const { face, procedures, log, timing } = deps;
  const { path } = face;
  const turn = createTurn({ ...deps, ...createRuns(deps) });
  const ask = createAsker({ turn, path, log });
  const receiver = createReceiver(turn, log);
  const { custody, fetch, handler, closeStreams } = createDoor({
    ...deps,
    turn,
    ask,
    receiver,
    path,
  });
  const { access, recheck } = passedAccess(ask);
  const api = (as?: AuthUser) => {
    const routed = { turn, ask, procedures };
    return routedApi<R>(as === undefined ? routed : { ...routed, as });
  };
  const door = await openRequestDoor({
    custody: undefined,
    guarded: true,
    files: filesPath(path),
    log,
  });
  const mount = mounted({
    path,
    access: accessPath(path),
    inline: true,
    documents: [...face.documents.served.keys()],
    files: deps.files,
    door,
  });
  const status = passedStatus(turn, ask, timing.beat);

  const started = await Result.tryPromise({
    try: () => turn.start(),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
  if (started.isErr()) {
    status.stop();
    await turn.close();
    await deps.release();
    throw started.error;
  }
  const stopListening = await authHooks(deps.auth).listen?.(access, {
    log,
    recheck,
    erase: async (user) =>
      (await dutyOperations(deps.schema, dutyAsks(passedOperate(ask))).erase({ user })).map(
        () => undefined,
      ),
  });

  const close = async (): Promise<void> => {
    stopListening?.();
    closeStreams();
    status.stop();
    await turn.close();
    await deps.release();
  };
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the input is the caller's, for the procedure's own schema to parse
  const call = async (name: string, input: unknown, beside: CallOptions = {}) => {
    const ended = await Result.tryPromise({
      try: () => ask("call", { name, input, beside }, { safe: false }),
      catch: (cause) =>
        unansweredCall(name, cause instanceof Error ? cause : new Error(String(cause))),
    });
    return ended.isOk()
      ? ended.value
      : ({ outcome: "failed", error: ended.error } satisfies CallOutcome);
  };
  const server = {
    api: api(),
    as: api,
    status: status.watched,
    operate: passedOperate(ask),
    access,
    routes: face.routes,
    openapi: face.openapi,
    path,
    call,
    handler,
    fetch,
    custody,
    websocket: bunWebSocket(custody),
    hold: async (room: string): Promise<void> => {
      await ask("hold", room, { safe: true });
    },
    "~mount": {
      ...mount,
      served: [
        ...mount.served,
        ...[passedPath(path), operatePath(path), streamPath(path), `${streamPath(path)}/*`].map(
          (address) => ({
            method: "POST" as const,
            path: address,
          }),
        ),
      ],
    },
    $ready: Promise.resolve(),
    $close: close,
    close,
    stop: close,
  };
  // what only the running server has is read off it when it is asked for, and refused elsewhere
  const surfaces: PropertyDescriptorMap = {};
  const names = MESH_SURFACES.map((surface) => `$${surface}`).concat(
    ["$status", "$schema", "$flush", "$start", "$mesh", "mesh", "files", "~serve", "~callerNamed"],
    Object.keys(procedures),
  );
  for (const name of names)
    if (!(name in server))
      surfaces[name] = {
        enumerable: true,
        // SAFETY: a name of the server `@syncmesh/procedures` builds, which is what is running
        // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- read by a name `Server` gives its type
        get: () => (runningServer(turn, name) as B & Readonly<Record<string, object>>)[name],
      };
  return Object.defineProperties(server, surfaces);
}
