/** How a file stands on this device, as a screen draws it. */
export interface FileStanding {
  readonly status:
    | "here"
    | "fetching"
    | "not-fetched"
    /** In reach of a device that has it, over a link too slow for a file this large. */
    | "slow-link"
    /** Nobody in reach has it. */
    | "unavailable"
    /** No row names it any longer, and it is not on this device. */
    | "removed";
  /** The share of its bytes on this device, from 0 to 1. */
  readonly progress: number;
  readonly error: Error | undefined;
  /** Whether the server has it, for a row this device can see. */
  readonly onServer: boolean;
}

/** What is found of a file while it is not here. */
export type FoundStanding = Omit<FileStanding, "onServer">;

export const HERE: FoundStanding = { status: "here", progress: 1, error: undefined };
export const NOT_FETCHED: FoundStanding = {
  status: "not-fetched",
  progress: 0,
  error: undefined,
};
export const REMOVED: FoundStanding = { status: "removed", progress: 0, error: undefined };

/**
 * What was last found of each file that is not here, who is following, and which files somebody is
 * looking at or asked for: those are fetched whatever their column and the budget say.
 */
export function createStandings() {
  const standings = new Map<string, FoundStanding>();
  const listeners = new Set<() => void>();
  const asking = new Map<string, number>();
  const tell = (): void => {
    for (const listener of listeners) listener();
  };
  return {
    tell,
    of: (hash: string): FoundStanding | undefined => standings.get(hash),
    stand: (hash: string, standing: FoundStanding): void => {
      standings.set(hash, standing);
      tell();
    },
    clear: (hash: string): void => {
      standings.delete(hash);
      tell();
    },
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    asked: (hash: string): boolean => asking.has(hash),
    /** Asks for a file until what this answers is called. */
    ask: (hash: string): (() => void) => {
      asking.set(hash, (asking.get(hash) ?? 0) + 1);
      let over = false;
      return () => {
        if (over) return;
        over = true;
        const count = (asking.get(hash) ?? 1) - 1;
        if (count === 0) asking.delete(hash);
        else asking.set(hash, count);
      };
    },
  };
}

export type Standings = ReturnType<typeof createStandings>;
