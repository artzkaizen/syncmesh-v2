import { MAX_TIMER_MS, Temporal, durationMs } from "@syncmesh/temporal";

/** One host-owned permission dependency, scoped to the affected account and workspace. */
export interface AccessVersion {
  /** The last authorized version, absent after invalidation or expiry. */
  readonly current: () => string | undefined;
  /** Observe invalidation of the current version until unsubscribed. */
  readonly subscribe: (invalidate: () => void) => () => void;
  /** Ends the current generation immediately, including any outstanding refresh. */
  readonly invalidate: () => void;
  /** Keeps an unexpired lease only across a successful, unchanged version check. */
  readonly refresh: () => Promise<boolean>;
}

/** Rechecks durable membership. A wakeup only invalidates, never authorizes. */
export function createAccessVersion(
  load: () => Promise<string | undefined>,
  options: {
    /** Maximum time from starting the membership request to local expiry. */
    readonly maxAge?: Temporal.Duration;
    readonly now?: () => Temporal.Instant;
  } = {},
): AccessVersion {
  const age = options.maxAge ? durationMs(options.maxAge) : undefined;
  const now = () => (options.now?.() ?? Temporal.Now.instant()).epochMilliseconds;
  if (age !== undefined && (!Number.isSafeInteger(age) || age < 1 || age > MAX_TIMER_MS))
    throw new RangeError("Invalid access lifetime");
  let expires = Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let version: string | undefined;
  let generation = 0;
  const listeners = new Set<() => void>();
  const clear = () => {
    clearTimeout(timer);
    version = undefined;
    const pending = Array.from(listeners);
    for (const listener of pending) listener();
  };
  const invalidate = () => {
    generation++;
    clear();
  };
  const expire = () => {
    const left = expires - now();
    if (left <= 0) clear();
    else timer = setTimeout(expire, Math.min(left, MAX_TIMER_MS));
  };
  return {
    current: () => (now() < expires ? version : undefined),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    invalidate,
    async refresh() {
      const started = ++generation;
      const deadline = age === undefined ? Infinity : now() + age;
      let next;
      try {
        next = await load();
      } catch (cause) {
        if (started === generation) invalidate();
        throw cause;
      }
      if (started !== generation) return false;
      if (next === undefined || now() >= deadline) {
        invalidate();
        return false;
      }
      if (version !== next || now() >= expires) clear();
      if (started !== generation) return false;
      clearTimeout(timer);
      expires = deadline;
      version = next;
      if (age !== undefined) expire();
      return version !== undefined;
    },
  };
}
