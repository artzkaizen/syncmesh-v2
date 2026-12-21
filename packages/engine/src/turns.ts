/**
 * Work taken in turns between lanes, one batch at a time: what lets one process write a log one
 * transaction at a time without one lane's burst holding every other lane behind it
 * (plan/api-redesign.md, 15.1 part 9).
 *
 * @module
 */

/** How one lane's work is queued. */
export interface TurnOptions {
  /**
   * Taken only when no ordinary work is waiting in any lane: an import, an adoption. Ordinary
   * work that arrives while bulk work is queued goes ahead of it.
   */
  readonly bulk?: boolean;
}

export interface Turns<T, R> {
  /** Queues one item in `lane` and answers with what its batch made of it. */
  readonly take: (lane: string, item: T, options?: TurnOptions) => Promise<R>;
  /** How many items are waiting, in every lane. */
  readonly waiting: () => number;
}

export interface TurnsOptions<T, R> {
  /**
   * Runs one batch of one lane's items, in the order they were queued, and answers one result
   * per item in that order. A rejection is every item's.
   */
  readonly run: (lane: string, items: readonly T[]) => Promise<readonly R[]>;
  /** The most items one turn takes from a lane before the next lane has its turn. Default 64. */
  readonly most?: number;
}

interface Waiting<T, R> {
  readonly item: T;
  readonly resolve: (result: R) => void;
  readonly reject: (cause: unknown) => void;
}

/** The lanes of one class of work, in the order each next has a turn. */
const createLanes = <T, R>() => {
  const queues = new Map<string, Waiting<T, R>[]>();
  return {
    queue: (lane: string, waiting: Waiting<T, R>): void => {
      const queue = queues.get(lane) ?? [];
      queue.push(waiting);
      // a lane with nothing waiting joins at the back: the others have their turn first
      queues.set(lane, queue);
    },
    /** The lane at the front and up to `most` of its items; the lane goes to the back if it has more. */
    next: (most: number): readonly [string, Waiting<T, R>[]] | undefined => {
      const first = queues.entries().next().value;
      if (first === undefined) return undefined;
      const [lane, queue] = first;
      const batch = queue.splice(0, most);
      queues.delete(lane);
      if (queue.length > 0) queues.set(lane, queue);
      return [lane, batch];
    },
    size: (): number => {
      let total = 0;
      for (const queue of queues.values()) total += queue.length;
      return total;
    },
  };
};

/**
 * One runner for every lane: lanes take turns, a turn is one batch, and one batch runs at a time.
 *
 * @example
 * const turns = createTurns({ run: (room, events) => storeBatch(room, events) });
 * await turns.take("organization:acme", event);
 */
export function createTurns<T, R>(options: TurnsOptions<T, R>): Turns<T, R> {
  const most = options.most ?? 64;
  const ordinary = createLanes<T, R>();
  const bulk = createLanes<T, R>();
  let running = false;

  const pump = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      // what is queued in the same tick is one batch: the first item does not run alone
      await Promise.resolve();
      for (;;) {
        const turn = ordinary.next(most) ?? bulk.next(most);
        if (turn === undefined) return;
        const [lane, batch] = turn;
        try {
          const results = await options.run(
            lane,
            batch.map((waiting) => waiting.item),
          );
          for (const [at, waiting] of batch.entries())
            // SAFETY: `run` answers one result per item, in order
            waiting.resolve(results[at] as R);
        } catch (cause) {
          for (const waiting of batch) waiting.reject(cause);
        }
      }
    } finally {
      running = false;
    }
  };

  return {
    take: (lane, item, { bulk: last = false } = {}) =>
      new Promise<R>((resolve, reject) => {
        (last ? bulk : ordinary).queue(lane, { item, resolve, reject });
        void pump();
      }),
    waiting: () => ordinary.size() + bulk.size(),
  };
}
