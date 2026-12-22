import type { Change, Hlc, PeerId, Procedure, Stamp } from "@syncmesh/kernel";
import type { Temporal } from "@syncmesh/temporal";

import { Result } from "@syncmesh/result";

import type { MutateError, ValidationError } from "./errors.js";
import type { MutateOptions } from "./options.js";
import type { Undo } from "./undo.js";
import type { ProbeEvent, StateLookup, Validator } from "./validate.js";
import type { WriteDeps } from "./writes.js";

import { createBasis } from "./basis.js";
import { EmptyMutation } from "./errors.js";
import { rowsBefore } from "./undo.js";

export const nothingChanged = (procedure: Procedure) =>
  new EmptyMutation({ procedure, message: `${procedure} changed nothing` });

/** A write admitted and stamped, ready to be numbered inside its transaction. */
export interface Prepared {
  readonly procedure: Procedure;
  readonly changes: readonly Change[];
  readonly options: MutateOptions;
  readonly image: Undo["before"];
  readonly hlc: Hlc;
  /** The stamps of the cells its permission was read from, as it was judged. */
  readonly rests: readonly Stamp[];
}

/** The verdict a probe gets before a local write is numbered; `undefined` when nothing validates. */
const probeVerdict = (
  validate: Validator | undefined,
  probe: ProbeEvent,
  before: StateLookup,
): Result<void, ValidationError> | undefined => validate?.validate(probe, before);

const probeEvent = (
  peerId: PeerId,
  changes: ProbeEvent["changes"],
  options: MutateOptions,
): ProbeEvent => {
  const probe: ProbeEvent =
    options.local === true ? { peerId, changes, local: true } : { peerId, changes };
  return options.partition === undefined ? probe : { ...probe, partition: options.partition };
};

/** The first half of a write of this device's own: judged as a probe, before it is numbered. */
export function createPrepare(
  deps: Pick<
    WriteDeps,
    | "peerId"
    | "clock"
    | "validate"
    | "before"
    | "undoDepth"
    | "getState"
    | "telemetry"
    | "keyHolder"
    | "acks"
  >,
) {
  const { peerId, clock, validate, before, undoDepth, getState, telemetry } = deps;
  const basis = createBasis(deps);
  /** Refuses an empty or invalid write, and stamps one that passes; nothing is numbered yet. */
  const prepare = (
    procedure: Procedure,
    changes: readonly Change[],
    options: MutateOptions,
    duration: Temporal.Duration,
  ): Result<Prepared, MutateError> => {
    if (changes.length === 0) {
      return Result.err(nothingChanged(procedure));
    }
    const probe = probeEvent(peerId, changes, options);
    const verdict = probeVerdict(validate, probe, before);
    if (verdict !== undefined && verdict.isErr()) return Result.err(verdict.error);
    const image = undoDepth > 0 ? rowsBefore(getState(), changes) : [];
    const hlc = clock.tick(options.after);
    telemetry.emit({ type: "engine.mutate", sizes: { changes: changes.length }, duration });
    return Result.ok({
      procedure,
      changes,
      options,
      image,
      hlc,
      rests: basis.stamps(probe),
    });
  };

  return { prepare, references: basis.references };
}
