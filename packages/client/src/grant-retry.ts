import type { Engine } from "@syncmesh/engine";
import type { GrantRegistry } from "@syncmesh/wire";

import { Result } from "@syncmesh/result";

/**
 * Re-offers what a device's grant refused once that grant registers (gaps U42): an event that
 * arrived ahead of its author's grant is parked `NoGrant`, and the grant landing later is new
 * state no fold announces. Each retry queues behind the last, and `close` waits for them, so a
 * mesh never closes its log under one.
 *
 * A retry that fails is said, as a grant write that fails is: the events stay parked, and the
 * next batch that folds, the next grant for the author or `$recovery.run()` offers them again.
 */
export function createGrantRetry(engine: Engine, registry: GrantRegistry) {
  let retries: Promise<void> = Promise.resolve();
  const offForgotten = registry.onForgotten((device) =>
    engine.log.info("mesh.grant.revoked", "a grant this node held was withdrawn", {
      fields: { device },
    }),
  );
  const off = registry.onRegistered((grant) => {
    retries = retries.then(async () => {
      // a rejection is a panic, and it is said here: left on the chain it would skip every later
      // retry and reject `close`
      const tried = await Result.tryPromise(() => engine.retryAuthor(grant.device));
      const retried = tried.andThen((settled) => settled);
      if (retried.isErr())
        engine.log.warn(
          "mesh.recovery.failed",
          `events parked for ${grant.device} could not be retried`,
          { cause: retried.error },
        );
    });
  });
  return {
    /** Stops listening, and settles once every retry already queued has run. */
    close: async (): Promise<void> => {
      off();
      offForgotten();
      await retries;
    },
  };
}
