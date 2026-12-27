import type { Operate } from "@syncmesh/procedures/internal";

import { REPEATABLE } from "@syncmesh/procedures/internal";
import { Result } from "@syncmesh/result";

import type { Ask } from "./asking.js";

/** An operation in any process: made where sync runs, whichever process asked for it. */
export const passedOperate =
  (ask: Ask): Operate =>
  async (operation, given) => {
    const asked = await Result.tryPromise({
      try: () => ask("operate", { operation, given }, { safe: REPEATABLE.has(operation) }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (asked.isErr()) return Result.err(asked.error);
    if ("error" in asked.value) return Result.err(asked.value.error);
    // SAFETY: the answer to an operation is that operation's own: both sides run one build
    return Result.ok(asked.value.value as never);
  };
