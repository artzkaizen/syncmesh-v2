import type { Cursors, Engine } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { Temporal } from "@syncmesh/temporal";
import type { CustodyReceipt, RefusalReceipt } from "@syncmesh/wire";

import type { Answered } from "./answered.js";
import type { Booted } from "./boot.js";
import type { HandleExtras } from "./handles.js";
import type { OperationsView } from "./operations.js";

import { createAnswered } from "./answered.js";
import { openOperations } from "./operations.js";

export interface WiredOperations {
  /** What every handle's writer needs threaded in ({@link HandleExtras}). */
  readonly extras: HandleExtras;
  readonly view?: OperationsView;
  /**
   * Where the transports hand what arrives about this device's own writes, under the
   * `TransportContext` names. Absent for a mesh over a bare event store: nowhere to put a vouch,
   * so none is asked for.
   */
  readonly custody?: {
    readonly onReceipt: (receipt: CustodyReceipt) => void;
    readonly onRefusal: (refusal: RefusalReceipt) => void;
    readonly onLineage: (holder: PeerId, incarnation: string, held: Cursors) => void;
  };
  /** The key holder's answers to this device's writes, where it keeps them. */
  readonly answered?: Pick<Answered, "onAnswer" | "unanswered" | "carried">;
  readonly stop: () => void;
}

/** The whole ledger seam in one call: no store, no ledger — a mesh over a bare event store. */
export function wireOperations(deps: {
  readonly engine: Engine;
  readonly self: PeerId;
  readonly now: () => Temporal.Instant;
  /** Where the ledger is kept, and the key holder's answers; with none of those its rows carry none. */
  readonly booted: Pick<Booted, "operations" | "answers">;
  /** Whose answers those are. */
  readonly answerer: PeerId | undefined;
}): WiredOperations {
  const extras: HandleExtras = { now: deps.now };
  const { engine, self, now } = deps;
  const { operations: store, answers } = deps.booted;
  if (store === undefined) return { extras, stop: () => undefined };
  const hub = { touched: (): void => undefined };
  const answered =
    answers === undefined
      ? undefined
      : createAnswered({
          engine,
          self,
          store,
          answers,
          answeredByAnother: deps.answerer !== undefined && deps.answerer !== self,
          changed: () => hub.touched(),
        });
  const opened = openOperations({ engine, store: answered?.store ?? store, self, now });
  hub.touched = opened.touched;
  Object.assign(extras, { operations: opened.store });
  return {
    extras,
    view:
      answered === undefined
        ? opened.view
        : {
            ...opened.view,
            refused: answered.refused,
            dismiss: answered.dismiss,
            forget: answered.forget,
          },
    custody: {
      onReceipt: opened.vouched,
      onRefusal: opened.refused,
      onLineage: opened.relineaged,
    },
    ...(answered !== undefined && { answered }),
    stop: () => {
      answered?.stop();
      opened.stop();
    },
  };
}
