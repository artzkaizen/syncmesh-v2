import type { Result } from "@syncmesh/result";

import { TaggedError } from "@syncmesh/result";

/**
 * Where a write sits in the log a store-and-forward hop keeps: which log, and how far into it.
 *
 * The lineage half matters as much as the position (RFC-0020 §3.2). An offset alone is a number
 * that means something different in every log, so a hop restarted over a fresh one would confirm
 * a write into a log that never held it. Carrying the lineage makes that case answerable —
 * {@link VisibilityLost} — instead of falsely settled.
 */
export interface VisibilityToken {
  /** The log's lineage id; a relay opened over a new log announces a new one. */
  readonly epoch: string;
  /** The position within *that* lineage. Monotone inside one, meaningless across two. */
  readonly offset: number;
}

/**
 * The log this token names is not the log this device is now reading — a relay restarted over a
 * fresh store, or a token from another room. The write it stands for is untouched: it is in this
 * device's own log, signed, and will be re-offered on the next join. Only the *question* is
 * unanswerable, because the position it asked about no longer exists.
 */
export class VisibilityLost extends TaggedError("VisibilityLost")<{
  /** The lineage the token was minted against. */
  expected: string;
  /** The lineage this device is reading instead — what makes the two logs nameable in a log line. */
  actual: string;
  message: string;
}> {}

/** The caller stopped waiting. The write is unaffected — ask again with a longer deadline. */
export class VisibilityTimeout extends TaggedError("VisibilityTimeout")<{
  offset: number;
  message: string;
}> {}

/**
 * Reading back what you just wrote (RFC-0020 §3.2, N1b). `synced()` answers *did the relay
 * durably take it?*; this answers *can I read it back yet?* — the question a UI asks after a
 * write it wants to draw as settled, and the one a server answers for a caller by handing the
 * token over so the caller can wait for its own device to arrive there.
 *
 * A capability, not an obligation: a radio has no ordered log to name a position in, so it
 * declares none and `mesh.visibility` answers a typed value rather than pretending.
 */
export interface TransportVisibility {
  /** How far this device has been told the log runs, in the lineage it was told under; `undefined` until a session has said. */
  readonly token: () => VisibilityToken | undefined;
  /**
   * Settles once this device has been told about a position at or past the token's, in the same
   * lineage — `VisibilityLost` when the lineage changed (including while waiting), and
   * `VisibilityTimeout` when the caller's deadline passed first. Default deadline 10s.
   */
  readonly visibleAt: (
    token: VisibilityToken,
    options?: { readonly timeoutMs?: number },
  ) => Promise<Result<void, VisibilityLost | VisibilityTimeout>>;
}
