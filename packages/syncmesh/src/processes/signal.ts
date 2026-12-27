import type { Temporal } from "@syncmesh/temporal";

export const ms = (length: Temporal.Duration): number => length.total("milliseconds");

/** Something that happens once, and can be asked about or waited for. */
export const createSignal = () => {
  const waiting = new Set<() => void>();
  let raised = false;
  return {
    raised: () => raised,
    waiting,
    raise: () => {
      raised = true;
      for (const wake of waiting) wake();
    },
  };
};
export type Signal = ReturnType<typeof createSignal>;

/** Resolves once any of these is raised, or after `within`. */
export const rest = (within: Temporal.Duration, ...signals: readonly Signal[]): Promise<void> =>
  new Promise((resolve) => {
    const wake = (): void => {
      clearTimeout(timer);
      for (const signal of signals) signal.waiting.delete(wake);
      resolve();
    };
    const timer = setTimeout(wake, ms(within));
    for (const signal of signals) signal.waiting.add(wake);
    if (signals.some((signal) => signal.raised())) wake();
  });

/** `asked`, or a failure once it has taken `most`: a connection that went without a word never answers. */
export const within = async <T>(
  asked: Promise<T>,
  most: Temporal.Duration,
  what: string,
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} took longer than ${most.toString()}`)),
      ms(most),
    );
  });
  try {
    return await Promise.race([asked, late]);
  } finally {
    clearTimeout(timer);
  }
};
