import { omitUndefined } from "@syncmesh/result";

import type { LinkReport } from "./link-report.js";
import type { RelayTransportOptions } from "./transport.js";
import type { RelayDial } from "./transport.js";

import * as said from "./link-reasons.js";

/**
 * Dialling a relay, and dialling it again (RFC-0005).
 *
 * Its own unit because it is its own decision and the transport around it has enough of those: a
 * socket that will not open is not an error the mesh has anything to do about, it is a delay that
 * doubles. Keeping the timer and the delay here means the transport never reads `backoff` and can
 * never be the place that forgets to reset it.
 *
 * There is no "give up". A relay that has been down for an hour is a relay somebody will start,
 * and a device that stopped trying would need a reload to notice — so the delay is capped and the
 * attempts are not. The one permanent refusal, a protocol version the relay will not speak, is the
 * transport's to know and it says so through {@link RedialOptions.done}.
 */
export interface Redial {
  /** Dial now. */
  readonly attempt: () => void;
  /** Schedule another attempt after the current delay, then double it; replaces one already scheduled. */
  readonly again: () => void;
  /** A session came up: the next failure starts from the first delay again. */
  readonly settled: () => void;
  /**
   * The session that came up was refused its join: the delay {@link Redial.settled} reset is
   * back, so a room that keeps refusing is dialled on a delay that doubles, not on the first one.
   */
  readonly refused: () => void;
  /** Drop a scheduled attempt. It does not close anything — this unit holds no socket. */
  readonly cancel: () => void;
}

/** A dial that nobody answered for so long is given up: a platform may wait for minutes. */
const PATIENCE_MS = 20_000;

export interface RedialOptions {
  /** {@link PATIENCE_MS} but in a test. */
  readonly patienceMs?: number;
  readonly dial: () => Promise<RelayDial> | RelayDial;
  /** First reconnect delay; doubles per failure up to `maxReconnectMs`. Default 500. */
  readonly reconnectMs?: number;
  readonly maxReconnectMs?: number;
  /**
   * Whether another attempt is wanted at all — stopped, or permanently refused.
   *
   * Asked again *after* the dial resolves as well as before it, because a socket that opened into
   * a transport which has since stopped is a socket nobody will read: closing it is what keeps a
   * stopped mesh from holding a connection open.
   */
  readonly done: () => boolean;
  readonly onDialed: (dialed: RelayDial) => void;
  readonly onFailed: (cause: unknown) => void;
}

export function createRedial(options: RedialOptions): Redial {
  const baseMs = options.reconnectMs ?? 500;
  const maxMs = options.maxReconnectMs ?? 30_000;
  let backoff = baseMs;
  /** The delay before the last {@link Redial.settled}, which a refused join puts back. */
  let unsettled = baseMs;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const again = (): void => {
    // one attempt scheduled at a time: a second reason to dial again is the same attempt
    clearTimeout(timer);
    timer = setTimeout(attempt, backoff);
    backoff = Math.min(backoff * 2, maxMs);
  };

  /** Which attempt counts: a socket of one that was given up is closed as soon as it opens. */
  let current = 0;
  let patience: ReturnType<typeof setTimeout> | undefined;

  const attempt = (): void => {
    if (options.done()) return;
    current += 1;
    const mine = current;
    const failed = (cause: unknown): void => {
      if (mine !== current) return;
      current += 1;
      clearTimeout(patience);
      options.onFailed(cause);
      again();
    };
    clearTimeout(patience);
    patience = setTimeout(
      () => failed(new Error("the relay did not answer the dial")),
      options.patienceMs ?? PATIENCE_MS,
    );
    Promise.resolve()
      .then(() => options.dial())
      .then((dialed) => {
        if (options.done() || mine !== current) return dialed.close();
        clearTimeout(patience);
        options.onDialed(dialed);
      })
      .catch(failed);
  };

  return {
    attempt,
    again,
    settled: () => {
      unsettled = backoff;
      backoff = baseMs;
    },
    refused: () => void (backoff = Math.max(backoff, unsettled)),
    cancel: () => {
      clearTimeout(timer);
      clearTimeout(patience);
    },
  };
}

export function relayRedial(
  options: RelayTransportOptions,
  done: RedialOptions["done"],
  onDialed: RedialOptions["onDialed"],
  report: LinkReport,
) {
  return createRedial(
    omitUndefined({
      dial: options.dial,
      done,
      onDialed,
      // a dial that never opened is not a link that closed: nothing was ever there to end, and this
      // is the one ending a relay that is simply not running ever produces
      onFailed: (cause: unknown) => report.undialled(said.causeText(cause, said.UNDIALLED)),
      reconnectMs: options.reconnectMs,
      maxReconnectMs: options.maxReconnectMs,
    }),
  );
}
export function sendRaw(live: RelayDial | undefined, out: Uint8Array, report: LinkReport) {
  if (live === undefined) return false;
  try {
    live.send(out);
    return true;
  } catch (cause) {
    // the frame did not leave; the reconnect's fresh join re-requests everything it covered
    report.dropped(said.causeText(cause, said.UNSENT));
    return false;
  }
}
