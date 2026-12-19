import { Temporal } from "@syncmesh/temporal";

import type { ProbeEvent } from "./validate.js";

import { ClockAhead } from "./errors.js";

/**
 * The first rung, and the only one that reads a clock: a stamp further ahead of `now()` than
 * `maxDrift` is `ClockAhead`. A probe carries no stamp and is not judged — it has not happened
 * yet — and a validator given no bound judges nothing, so the rung costs one comparison and
 * changes no verdict a caller did not ask for. Ahead only: a stamp from the past is history, and
 * history is exactly what a device that was offline for a month has to be able to fold.
 */
export function checkClock(
  event: ProbeEvent,
  now: (() => Temporal.Instant) | undefined,
  maxDrift: Temporal.Duration | undefined,
): ClockAhead | undefined {
  if (event.hlc === undefined || now === undefined || maxDrift === undefined) return undefined;
  const at = event.hlc[0];
  const limit = now().add(maxDrift);
  if (Temporal.Instant.compare(at, limit) <= 0) return undefined;
  return new ClockAhead({
    peer: event.peerId,
    at: at.toString(),
    limit: limit.toString(),
    message: `stamped ${at.toString()}, past the ${limit.toString()} this device believes in`,
  });
}
