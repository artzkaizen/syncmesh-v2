import type { Mesh } from "@syncmesh/client";
import type { PresenceMap } from "@syncmesh/schema";

import { Result } from "@syncmesh/result";

import type { ProcedureCall } from "./call.js";
import type { DeviceApi } from "./device/call-types.js";
import type { Watched } from "./device/client.js";
import type { AuthorityLink, Router } from "./procedures.js";

import { deviceApi } from "./device/api.js";
import { createSettling } from "./device/settling.js";
import { asError } from "./errors.js";

/** One thing the server holds and cannot apply, as `client.recovery` says it on a device. */
export interface StuckEvent {
  /** `"<device>-<number>"`: the write that is stuck. */
  readonly event: string;
  /** Why, as the verdict's tag: `NoGrant`, `GrantStale`, `PolicyDenied`. */
  readonly tag: string;
  readonly message: string;
}

/** What the server is doing, and what is stuck: one word, one sentence, and the list. */
export interface ServerStatus {
  readonly state: "running" | "blocked";
  readonly message: string;
  readonly stuck: readonly StuckEvent[];
}

const RUNNING = "The server is running, and nothing it holds is stuck.";

/** `server.status`: read from the server's own node, as a device's status is read from its own. */
export function serverStatus(mesh: Pick<Mesh, "status" | "recovery">): Watched<ServerStatus> {
  let held: ServerStatus = { state: "running", message: RUNNING, stuck: [] };
  const read = (): ServerStatus => {
    const stuck = mesh.recovery
      .list()
      .map((each) => ({ event: each.event, tag: each.verdict, message: each.message }));
    const blocked = mesh.status.get().health === "blocked-recovery" || stuck.length > 0;
    return blocked
      ? {
          state: "blocked",
          message: `The server holds ${String(stuck.length)} write(s) it cannot apply; \`stuck\` says which, and why.`,
          stuck,
        }
      : { state: "running", message: RUNNING, stuck };
  };
  return {
    get: () => {
      const next = read();
      const same =
        next.state === held.state &&
        next.stuck.length === held.stuck.length &&
        next.stuck.every((each, at) => each.event === held.stuck[at]?.event);
      if (!same) held = next;
      return held;
    },
    // the node's own status moves whenever what it holds and cannot apply does
    subscribe: (listener) => mesh.status.subscribe(listener),
  };
}

const ALWAYS = Promise.resolve();
const NEVER_MOVES = () => (): void => undefined;

/**
 * `server.api`: the app's procedures, run as the server itself, with the results a client's
 * calls have. The server holds every partition, so what it reads is `settled`; it works in no
 * one organization, so every call names its own.
 *
 * @param server What runs a `.server()` procedure's body in this process, and what has the
 *   server's own node take up a partition.
 */
export function serverApi<R extends Router, PC extends PresenceMap>(
  mesh: Mesh<"sqlite", PC>,
  procedures: R,
  server: {
    readonly call: ProcedureCall;
    readonly "~serve": (partition: string | undefined) => Promise<void>;
  },
): DeviceApi<R, "explicit"> {
  const { call } = server;
  const self = mesh.engine.peerId;
  /** The server as a caller: whoever its own node acts as, in the partitions its access names. */
  const itself = () => {
    const principal = mesh.auth.principal();
    if (principal === undefined || principal.account === "") return {};
    const partitions = mesh.grants.latest(self)?.partitions ?? [];
    return { caller: { ...principal, partitions } };
  };
  const link: AuthorityLink = async (path, input) => {
    const ended = await call(path, input, itself());
    if (ended.outcome === "answered") return Result.ok(ended.data);
    return Result.err(
      ended.outcome === "unknown"
        ? new Error(`${ended.name} is not a procedure of this server`)
        : asError(ended.error),
    );
  };
  return deviceApi<R, PC, "explicit">({ ...mesh, self }, procedures, {
    ledger: () => mesh.operations,
    server: () => self,
    link,
    log: mesh.engine.log,
    active: { get: () => ({}), subscribe: NEVER_MOVES },
    // the server holds every partition: one its own node has not worked in yet, it takes up now
    usable: async (scope) => {
      await server["~serve"](scope);
      return Result.ok(undefined);
    },
    settling: createSettling({
      caughtUp: () => ALWAYS,
      onChanged: NEVER_MOVES,
      onLost: NEVER_MOVES,
      blocked: () => false,
    }),
  });
}
