import type { Mesh } from "@syncmesh/client";
import type { Principal } from "@syncmesh/engine";
import type { Result as ResultType } from "@syncmesh/result";
import type { PresenceMap } from "@syncmesh/schema";

import { Result } from "@syncmesh/result";

import type { AuthUser } from "./auth.js";
import type { Acting } from "./binding.js";
import type { ProcedureCall } from "./call.js";
import type { Caller } from "./caller.js";
import type { ApiDeps } from "./device/api.js";
import type { DeviceApi } from "./device/call-types.js";
import type { Watched } from "./device/client.js";
import type { AuthorityLink, Router } from "./procedures.js";
import type { Recovery, RecoveringOrganization } from "./recovery/recovery.js";
import type { Unsettled } from "./recovery/unsettled.js";
import type { ServerAuth } from "./server-auth.js";

import { callerPrincipal } from "./caller.js";
import { deviceApi } from "./device/api.js";
import { createSettling } from "./device/settling.js";
import { SignedOut, asError } from "./errors.js";
import { findProcedure } from "./routes.js";
import { procedureScope, scopeKinds } from "./scope.js";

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
  readonly state: "running" | "blocked" | "recovering";
  readonly message: string;
  readonly stuck: readonly StuckEvent[];
  /** The organizations the server only listens to for now, after a restore or by an operator's word. */
  readonly recovering?: readonly RecoveringOrganization[];
  /** What a restore left that a person has to settle, with `server.recovery.resolve`. */
  readonly unsettled?: readonly Unsettled[];
}

const RUNNING = "The server is running, and nothing it holds is stuck.";

/** `server.status`: read from the server's own node, as a device's status is read from its own. */
export function serverStatus(
  mesh: Pick<Mesh, "status" | "recovery">,
  recovery?: Pick<Recovery, "status" | "onMoved" | "unsettled">,
): Watched<ServerStatus> {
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
  /** The same, with the organizations it only listens to named beside it. */
  const reading = (): ServerStatus => {
    const unsettled = recovery?.unsettled.list() ?? [];
    const said = unsettled.length === 0 ? read() : { ...read(), unsettled };
    const recovering = recovery?.status() ?? [];
    if (recovering.length === 0) return said;
    const message = `The server is taking in what the devices of ${String(recovering.length)} organization(s) hold, and answers them after.`;
    return said.state === "blocked"
      ? { ...said, recovering }
      : { ...said, state: "recovering", message, recovering };
  };
  return {
    get: () => {
      const next = reading();
      const same =
        next.state === held.state &&
        JSON.stringify(next.recovering) === JSON.stringify(held.recovering) &&
        JSON.stringify(next.unsettled) === JSON.stringify(held.unsettled) &&
        next.stuck.length === held.stuck.length &&
        next.stuck.every((each, at) => each.event === held.stuck[at]?.event);
      if (!same) held = next;
      return held;
    },
    // the node's own status moves whenever what it holds and cannot apply does
    subscribe: (listener) => {
      const offStatus = mesh.status.subscribe(listener);
      const offRecovery = recovery?.onMoved(listener);
      return () => {
        offStatus();
        offRecovery?.();
      };
    },
  };
}

/** What a server's own code runs its procedures through. */
export interface OwnCalls {
  readonly call: ProcedureCall;
  readonly "~serve": (partition: string | undefined) => Promise<void>;
  /** Absent on a server given no `auth`, which has nobody to ask what a user belongs to. */
  readonly "~callerNamed"?: ServerAuth["callerNamed"] | undefined;
}

const ALWAYS = Promise.resolve();
const NEVER_MOVES = () => (): void => undefined;

/**
 * `server.api`: the app's procedures, run as the server itself, with the results a client's
 * calls have. The server holds every partition, so what it reads is `settled`; it works in no
 * one organization, so every call names its own.
 *
 */
export function serverApi<R extends Router, PC extends PresenceMap>(
  mesh: Mesh<"sqlite", PC>,
  procedures: R,
  server: OwnCalls,
): DeviceApi<R, "explicit"> {
  const self = mesh.engine.peerId;
  /** The server as a caller: whoever its own node acts as, in the partitions its access names. */
  const itself = () => {
    const principal = mesh.auth.principal();
    if (principal === undefined || principal.account === "") return {};
    const partitions = mesh.grants.latest(self)?.partitions ?? [];
    return { caller: { ...principal, partitions, itself: true as const } };
  };
  const carry = ownLink(server.call, () => Promise.resolve(Result.ok(itself().caller)));
  const kinds = scopeKinds(mesh.schema);
  return ownApi(mesh, procedures, server, {
    // the server belongs wherever its own code names: a partition it has not worked in is taken
    // up first, or its access would not name it yet and it would be refused as an outsider
    link: async (path, input, call) => {
      const def = findProcedure(procedures, path);
      if (def !== undefined) await server["~serve"](procedureScope(kinds, def, input));
      return carry(path, input, call);
    },
  });
}

/**
 * `server.as(user)`: the app's procedures, run as that user. What they belong to is asked of
 * `auth` for every call, so one made after a membership ended is refused, and so is every call
 * for a user whose access was revoked. The rules are judged for them, `user` in a body is them,
 * and a write is the server's event naming them, so every device judges the same rules.
 *
 * @param user Their id, and what `schema.user` says is known about a user: the server vouches
 *   for both, so they are the app's to have checked.
 */
export function serverApiAs<R extends Router, PC extends PresenceMap>(
  mesh: Mesh<"sqlite", PC>,
  procedures: R,
  server: OwnCalls,
  user: AuthUser,
): DeviceApi<R, "explicit"> {
  const { id, ...claims } = user;
  const caller: CallerLookup = async (input) =>
    server["~callerNamed"]?.(user, input) ??
    Result.err(new SignedOut({ message: "this server has no `auth` to ask what a user may do" }));
  return ownApi(mesh, procedures, server, {
    link: ownLink(server.call, caller),
    named: {
      // SAFETY: what a caller's lookup answers with is these fields as `schema.user` parsed them
      principal: { account: id, claims: claims as Principal["claims"], roles: {} },
      lookUp: async (input) =>
        (await caller(input)).map(
          (found): Acting =>
            (scope) =>
              callerPrincipal(found, scope),
        ),
    },
  });
}

/** Who a call is made as, for what its input is about; nobody is `undefined`. */
type CallerLookup = (
  input: Parameters<ProcedureCall>[1],
) => Promise<ResultType<Caller | undefined, Error>>;

/** Carries a `.server()` call to its body in this process, as whoever `caller` says is asking. */
const ownLink =
  (call: ProcedureCall, caller: CallerLookup): AuthorityLink =>
  async (path, input) => {
    const who = await caller(input);
    if (who.isErr()) return Result.err(who.error);
    const ended = await call(path, input, who.value === undefined ? {} : { caller: who.value });
    if (ended.outcome === "answered") return Result.ok(ended.data);
    return Result.err(
      ended.outcome === "unknown"
        ? new Error(`${ended.name} is not a procedure of this server`)
        : asError(ended.error),
    );
  };

/** The app's procedures over the server's own node. */
function ownApi<R extends Router, PC extends PresenceMap>(
  mesh: Mesh<"sqlite", PC>,
  procedures: R,
  server: OwnCalls,
  who: Pick<ApiDeps, "link" | "named">,
): DeviceApi<R, "explicit"> {
  const self = mesh.engine.peerId;
  return deviceApi<R, PC, "explicit">({ ...mesh, self }, procedures, {
    ...who,
    ledger: () => mesh.operations,
    server: () => self,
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
