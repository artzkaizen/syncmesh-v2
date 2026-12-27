import type { StoredEvent } from "@syncmesh/engine";
import type { EventCrypto } from "@syncmesh/wire";

import { decodeAndVerify } from "@syncmesh/wire";

import type { Custody } from "./custody.js";
import type { createHoldback } from "./holdback.js";
import type { createConfirming } from "./offered.js";
import type { BridgeError } from "./outbound.js";
import type { createRepage } from "./repage.js";

export interface IntakeDeps {
  readonly crypto: EventCrypto | undefined;
  readonly errors: (error: BridgeError) => void;
  readonly repage: Pick<ReturnType<typeof createRepage>, "direct">;
  readonly holdback: ReturnType<typeof createHoldback>;
  readonly custody: Pick<Custody, "refuse">;
  readonly confirming: ReturnType<typeof createConfirming>;
  /** Takes a batch in; whether it did. */
  readonly fold: (batch: readonly StoredEvent[]) => Promise<boolean>;
  /** Asks the far side for what is missing. */
  readonly ask: () => void;
  readonly queued: (take: () => Promise<void>) => void;
}

/** Takes in one event as it arrives, `ahead` of the ones it follows or in its turn: verified, put in its author's order, folded and confirmed. */
export function createIntake(deps: IntakeDeps): (wire: Uint8Array, ahead: boolean) => void {
  const { crypto, errors, repage, holdback, custody, confirming, fold, ask, queued } = deps;
  return (wire, ahead): void => {
    const verified = decodeAndVerify(wire, crypto);
    if (verified.isErr()) {
      errors(verified.error);
      return;
    }
    // a re-page's answer below the cursor: the holdback would drop it as already held (D40).
    // So it would a blank of a write this device holds, which stands at an id it has passed
    const { event } = verified.value;
    // one that comes ahead is taken in past the gap: the ones before it are on their way
    const early = ahead && !holdback.held(event);
    const direct = early || repage.direct(event) || event.blank !== undefined;
    if (!direct && holdback.put(verified.value)) {
      ask();
      return;
    }
    confirming.takes();
    const take = async (): Promise<void> => {
      const author = verified.value.event.peerId;
      const ready = direct ? [verified.value] : holdback.drain(author);
      if (ready.length === 0 && holdback.held(verified.value.event)) confirming.knew();
      if (ready.length === 0 || !(await fold(ready))) return;
      // durable now, so the claim can be signed: a cursor says this and proves none of it — and
      // a re-page's answer below the cursor vouches for no run
      if (!direct) confirming.took(author);
      // and what this batch parked, said back to whoever offered it (D32)
      custody.refuse(ready);
    };
    queued(() => take().finally(confirming.settled));
  };
}
