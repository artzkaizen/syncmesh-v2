import type { RecordsSaid } from "./records.js";

/** One asked for comes within this, or the next device that has it is asked. */
const COMES_WITHIN_MS = 2000;
const TIMES = 3;

/** What each device asked for, over all of its links, and when. */
const asking = new WeakMap<object, Map<string, number>>();

/**
 * Asks for the access records a peer mentions and this device lacks: each of one peer, and not of
 * everybody who has it.
 */
export const createRecordAsking = (deps: {
  /** What the asking is shared by: one for each device. */
  readonly of: object;
  readonly holds: () => ReadonlySet<string>;
  readonly say: (said: RecordsSaid) => void;
}) => {
  const asked = asking.get(deps.of) ?? new Map<string, number>();
  asking.set(deps.of, asked);
  let lacked: readonly string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answer = (mentioned: readonly string[], left: number): void => {
    clearTimeout(timer);
    const [held, now] = [deps.holds(), performance.now()];
    lacked = mentioned.filter((name) => !held.has(name));
    const names = lacked.filter((name) => now - (asked.get(name) ?? -Infinity) > COMES_WITHIN_MS);
    const taken = new Set(names);
    for (const name of names) asked.set(name, now);
    deps.say({ kind: "answer", later: lacked.filter((name) => !taken.has(name)), names });
    if (lacked.length === 0 || left === 0) return;
    timer = setTimeout(() => {
      const still = deps.holds();
      if (lacked.some((name) => !still.has(name))) answer(lacked, left - 1);
    }, COMES_WITHIN_MS + 100);
  };
  return {
    mentioned: (names: readonly string[]): void =>
      answer([...new Set([...lacked, ...names])], TIMES),
    close: (): void => clearTimeout(timer),
  };
};
