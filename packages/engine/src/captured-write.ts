import type { Change, Procedure, SyncEvent } from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";

import { panic } from "@syncmesh/result";

import type { MutateOptions } from "./engine.js";
import type { MutateError } from "./errors.js";

/** Carries a captured write's refusal out through its transaction's rollback, as itself. */
export class Declined<E> {
  constructor(readonly error: E) {}
}

/** A write whose changes the engine did not record: what `mutateCaptured`'s capture hands back. */
export interface CapturedWrite {
  readonly procedure: Procedure;
  readonly changes: readonly Change[];
  readonly options?: MutateOptions;
}

/** How `mutateCaptured` runs. */
export interface CaptureSettings {
  /**
   * A transaction on the capture's connection, for an engine whose stores have no `atomic`: the
   * statements commit in it, and the event after it. Ignored with `atomic`, where the capture runs
   * inside the engine's own transaction — so on the connection `atomic` runs on. Required without
   * `atomic`: with neither, nothing could roll a refused capture's statements back, and the call
   * panics.
   */
  readonly around?: <T>(fn: () => Promise<T>) => Promise<T>;
}

/** `Engine.mutateCaptured`. */
export type MutateCaptured = <E>(
  capture: () => Promise<Result<CapturedWrite, E>>,
  settings?: CaptureSettings,
) => Promise<Result<SyncEvent, MutateError | E>>;

/** `settings.around`, which an engine without `atomic` cannot run a capture without. */
export const captureAround = (atomic: boolean, settings: CaptureSettings) => {
  if (!atomic && settings.around === undefined)
    panic(
      "mutateCaptured on an engine without `atomic` needs `settings.around`: nothing else can roll a refused capture back",
    );
  return settings.around;
};
