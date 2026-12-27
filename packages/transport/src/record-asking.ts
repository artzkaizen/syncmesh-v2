import { omitUndefined } from "@syncmesh/result";

import type { RecordsSaid } from "./records.js";

/** One asked for comes within this, or the next device that has it is asked. */
const COMES_WITHIN_MS = 2000;
/** So often it is asked again while nothing comes, after twice as long each time. */
const TIMES = 6;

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
  /** The last mention that was heard, which an answer goes by. */
  let to: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stillLacked = (mentioned: readonly string[]): readonly string[] => {
    const held = deps.holds();
    return mentioned.filter((name) => !held.has(name));
  };
  const answer = (mentioned: readonly string[], tries: number): void => {
    const now = performance.now();
    lacked = stillLacked(mentioned);
    const names = lacked.filter((name) => now - (asked.get(name) ?? -Infinity) > COMES_WITHIN_MS);
    const taken = new Set(names);
    for (const name of names) asked.set(name, now);
    const later = lacked.filter((name) => !taken.has(name));
    deps.say({ kind: "answer", later, names, ...omitUndefined({ to }) });
    watch(tries);
  };
  /** Asks again once nothing came for a while. Many records on a slow link take longer than that. */
  const watch = (tries: number): void => {
    clearTimeout(timer);
    if (lacked.length === 0 || tries === TIMES) return;
    const waits = COMES_WITHIN_MS * 2 ** tries + 100;
    timer = setTimeout(() => {
      const still = stillLacked(lacked);
      if (still.length === lacked.length) return answer(still, tries + 1);
      lacked = still;
      watch(0);
    }, waits);
  };
  return {
    mentioned: (names: readonly string[], id?: number): void => {
      to = id;
      answer([...new Set([...lacked, ...names])], 0);
    },
    close: (): void => clearTimeout(timer),
  };
};
