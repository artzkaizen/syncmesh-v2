import type { Principal } from "@syncmesh/engine";
import type { Result as ResultType } from "@syncmesh/result";
import type { Action } from "@syncmesh/schema";

import { principalWithin } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";

import type { ActivePartitions } from "../acting.js";
import type { Acting } from "../binding.js";
import type { ProcedureDef } from "../procedures.js";
import type { Rehearsal } from "./call-types.js";
import type { WriteError } from "./errors.js";

import { parseCall } from "../acting.js";
import { deferredSubscribe } from "../deferred.js";
import { SignedOut } from "../errors.js";
import { actionRefusal } from "../performs.js";

/* oxlint-disable anti-slop/no-unknown-parameters -- `input` is a call's own argument on its way to its procedure's schema, which is the parser */
interface AskingDeps {
  readonly key: (path: string, def: ProcedureDef, input: unknown) => string;
  readonly lazy: Parameters<typeof deferredSubscribe>[0];
  /** Calls `listener` when what a call is about, or who is asking, changes. */
  readonly onMoved: (listener: () => void) => () => void;
}

/** A question about a call, as what `can` returns: asked when it is awaited, and kept by `useCan`. */
export const createAsking =
  ({ key, lazy, onMoved }: AskingDeps) =>
  (
    path: string,
    def: ProcedureDef,
    input: unknown,
    run: () => Promise<ResultType<void, WriteError>>,
  ): Rehearsal => ({
    "~mesh": {
      key: key(path, def, input),
      subscribe: (listener) => {
        const offAccess = deferredSubscribe(lazy, (m) => m.grants.onRegistered(() => listener()));
        const offMoved = onMoved(listener);
        return () => {
          offAccess();
          offMoved();
        };
      },
    },
    /* oxlint-disable-next-line unicorn/no-thenable -- a question is awaited to ask it, and nothing runs when it is built */
    then: (onFulfilled, onRejected) => run().then(onFulfilled, onRejected),
  });

interface PermissionDeps {
  readonly asking: ReturnType<typeof createAsking>;
  readonly active: () => ActivePartitions;
  readonly known: () => readonly string[];
  /** Who one call is made as, once it may be made here at all. */
  readonly opening: (
    path: string,
    def: ProcedureDef,
    input: unknown,
  ) => Promise<ResultType<Acting | undefined, Error>>;
  readonly failed: (path: string, def: ProcedureDef, error: Error) => ResultType<never, WriteError>;
  readonly scope: (def: ProcedureDef, input: unknown) => string | undefined;
  /** Whoever this device acts as, when no call names somebody. */
  readonly acting: () => Principal | undefined;
}

/**
 * `can` on a `.server()` procedure that performs an action: whether the action's rule lets
 * whoever acts here through, from the access this device holds and with no round trip.
 */
export const createPermission =
  ({ asking, active, known, opening, failed, scope, acting }: PermissionDeps) =>
  (path: string, def: ProcedureDef, action: Action, input: unknown): Rehearsal =>
    asking(path, def, input, async () => {
      const call = parseCall<never>(path, def, input, active(), known());
      if (call.isErr()) return failed(path, def, call.error);
      const who = await opening(path, def, input);
      if (who.isErr()) return failed(path, def, who.error);
      const about = scope(def, call.value.sent);
      const session = acting();
      const asker = who.value?.(about) ?? (session && principalWithin(session, about));
      const refused =
        asker === undefined
          ? new SignedOut({ message: "nobody is signed in, and this call acts as a user" })
          : actionRefusal(action, asker, call.value.parsed);
      return refused === undefined ? Result.ok(undefined) : failed(path, def, refused);
    });
/* oxlint-enable anti-slop/no-unknown-parameters */
