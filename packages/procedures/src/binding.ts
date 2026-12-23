import type { Handle } from "@syncmesh/client";
import type { Principal } from "@syncmesh/engine";
import type { PresenceMap } from "@syncmesh/schema";
import type { TxReceipt } from "@syncmesh/storage";

import { readOnly, scopeReads } from "@syncmesh/drizzle";
import { principalWithin } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";

import type { ActivePartitions } from "./acting.js";
import type { ApiMesh } from "./api.js";
import type { LazyApiMesh } from "./deferred.js";
import type { MutationDef, ProcedureDef } from "./procedures.js";

import { personalKey } from "./access/choice.js";
import { parseCall } from "./acting.js";
import { outsiderRefusal } from "./caller.js";
import { createLazyApiMesh, notOpen } from "./deferred.js";
import { packInput } from "./device/packed-input.js";
import { NothingWritten, asError } from "./errors.js";
import { createMove } from "./moves/ask.js";
import { procedureScope, scopeKinds } from "./scope.js";

/* oxlint-disable anti-slop/no-unknown-parameters -- every `input` below is the call's own argument on its way to `validate`, which is the parser: the surface above (`Api<R>`) is typed per procedure, and the server's `call` takes what a host parsed out of a request */

/** Who a call runs as in the replica its input names; absent, the device's own session. */
export type Acting = (scope: string | undefined) => Principal;

/**
 * One mesh as the procedures reach it: the replica a call names, the context a body is handed,
 * and the one write path. Shared by {@link meshApi}, which builds the app's surface over it, and
 * by the server's `call`, which runs one leaf through it as a named caller.
 */
export function bindMesh<PC extends PresenceMap = Record<string, never>>(
  source: ApiMesh<PC> | LazyApiMesh<PC>,
) {
  const lazy = createLazyApiMesh(source);
  /** The mesh, which a call inside a write or after `$ready` always has; a call before it does not. */
  const mesh = (): ApiMesh<PC> => lazy.current() ?? notOpen();
  const kinds = scopeKinds(lazy.schema);
  /**
   * The partition one call is about. A procedure in no declared partition is about its caller's
   * own, where the schema has a table in `personal` and a person is calling: that is the one
   * partition such a call can write, beside what never leaves the device. The server's own node
   * is no person: called as itself, such a procedure is about no partition at all.
   */
  const scope = (def: ProcedureDef, input: unknown, acting?: Acting): string | undefined => {
    const named = procedureScope(kinds, def, input);
    if (named !== undefined || def.partition !== undefined || def.legacy === true) return named;
    const caller = acting === undefined ? lazy.current()?.auth.principal() : acting(undefined);
    return caller === undefined ? undefined : personalKey(lazy.schema, caller.account);
  };
  /**
   * The replica this call is about — opened per call, because the scope arrives per call.
   *
   * @throws The refusal of somebody who does not belong to the partition the call is about.
   */
  const handle = (def: ProcedureDef, input: unknown, acting?: Acting): Handle => {
    const about = scope(def, input, acting);
    const refused = acting && outsiderRefusal(acting(about), about);
    if (refused !== undefined) throw refused;
    return mesh()
      .on(about, acting === undefined ? {} : { as: acting(about) })
      .unwrap();
  };

  /**
   * What a body is handed: its input, the tables, and who is acting.
   *
   * `db` is taken from `writing` where there is one, so a handler inside a write or a rehearsal
   * reads and writes through the span's own sink rather than the handle's — the difference
   * between landing inside the open transaction and waiting for it. The handler never sees which.
   */
  const context = <I>(
    def: ProcedureDef,
    input: I,
    open: Handle,
    writing?: { readonly db: Handle["db"] },
    acting?: Acting,
    callId: string = crypto.randomUUID(),
  ) => {
    const about = scope(def, input, acting);
    const session = acting === undefined ? mesh().auth.principal() : undefined;
    return {
      input,
      move: createMove({
        schema: lazy.schema,
        db: writing?.db ?? open.db,
        about,
        there: acting,
      }),
      db: scopeReads(writing?.db ?? open.db, open.read),
      // the caller a host named for this call, and otherwise the device's own session: as either
      // is in the partition the call is about
      principal: acting?.(about) ?? (session && principalWithin(session, about)),
      self: mesh().self,
      callId,
    };
  };

  /**
   * The same context with the write verbs taken off, for a `query` body (§2.4).
   *
   * Subtraction rather than a second object, so the two cannot drift: a query handler reads
   * through exactly the `db` a mutation handler reads through, and the only difference is what
   * is missing from it.
   */
  const reading = <I>(def: ProcedureDef, input: I, open: Handle, acting?: Acting) => {
    const writable = context(def, input, open, undefined, acting);
    return { ...writable, db: readOnly(writable.db) };
  };

  /** The partitions whoever is calling is in, for a call that names one by its own id alone. */
  const known = (acting?: Acting): readonly string[] => {
    const caller = acting === undefined ? lazy.current()?.auth.principal() : acting(undefined);
    return caller?.partitions ?? Object.keys(caller?.roles ?? {});
  };

  const write = async (
    path: string,
    def: MutationDef<never, unknown>,
    input: unknown,
    operationId?: string,
    acting?: Acting,
    active?: ActivePartitions,
  ) => {
    const call = parseCall<never>(path, def, input, active, known(acting));
    if (call.isErr()) return Result.err(call.error);
    const { sent, parsed } = call.value;
    const open = handle(def, sent, acting);
    let receipt: TxReceipt | undefined;
    const off = open.onCommit((r) => {
      receipt = r;
    });
    // one transaction, so a handler that writes twice is still one event — and one *scope*, so
    // the read a live query fires while the handler is mid-transaction waits for it rather than
    // joining it and answering out of rows nothing has committed
    const run = () => {
      const span = open.span();
      return span.db.transaction(() =>
        Promise.resolve(def.run(context(def, parsed, open, span, acting, operationId))),
      );
    };
    const ran = await Result.tryPromise({
      // recorded under the id the caller already holds, so an interrupted write is findable — and
      // under this procedure's own path, because the capture below sees SQL and cannot know it.
      // Without the name the ledger reads `issue.update` for what a person called `issues.move`.
      try: () => open.under({ id: operationId, label: path, input: packInput(sent) }, run),
      catch: asError,
    });
    off();
    if (ran.isErr()) return Result.err(ran.error);
    if (receipt === undefined)
      return Result.err(
        new NothingWritten({
          path,
          message: `${path} staged no change, so there is no event to report`,
        }),
      );
    // the receipt whole beside the data: what the event carries is what a write hands back
    return Result.ok({ ...receipt, sent, data: ran.value });
  };

  return { lazy, mesh, known, scope, handle, context, reading, write };
}
/* oxlint-enable anti-slop/no-unknown-parameters */
