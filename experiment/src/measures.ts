import type { Line } from "./change-log.js";

/** After this a change is late, in milliseconds. */
export const DEADLINE_MS = 30_000;

export interface Measures {
  /** Changes times the devices each was to reach. */
  readonly due: number;
  /** The share of those that was applied, and that was within the deadline. */
  readonly delivered: number;
  readonly inTime: number;
  /** From written to applied, in milliseconds, of what was delivered. */
  readonly median: number | undefined;
  readonly p95: number | undefined;
  readonly slowest: number | undefined;
  /** From when a link was taken away until changes went over another one, on each device that did. */
  readonly switched: readonly number[];
  /** Bytes sent for each delivery, and how many of them only measured. */
  readonly bytesEach: number;
  readonly measuringEach: number;
  /** Of each device that was away or new: from when it was back until it had what was written before. */
  readonly caughtUp: readonly number[];
  /** Whether every device ended with the same changes, and whether their apps show the same. */
  readonly same: boolean;
  readonly alike: boolean;
}

/** The value below which this share of them lies: one of the values, and no mean of two. */
const quantile = (sorted: readonly number[], share: number): number | undefined =>
  sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)];

type Written = ReadonlyMap<string, { readonly at: number; readonly device: string }>;

/** How long each device that came back took for what the others had written by then. */
const catchUps = (lines: readonly Line[], written: Written): readonly number[] =>
  lines.flatMap((line) => {
    if (line.kind !== "act" || line.what !== "back") return [];
    const waits = new Set(
      [...written]
        .filter(([, each]) => each.at < line.at && each.device !== line.device)
        .map(([id]) => id),
    );
    let last = line.at;
    for (const each of lines) {
      if (each.device !== line.device || each.kind !== "applied") continue;
      if (waits.delete(each.change) && each.at > last) last = each.at;
    }
    // one that still lacks some is told by `same`
    return waits.size > 0 ? [] : [last - line.at];
  });

/** What each device ended up holding, and how long each change written since `began` took to it. */
const takenIn = (lines: readonly Line[], written: Written, began: number) => {
  const delays: number[] = [];
  const devices = new Set(lines.map(({ device }) => device));
  const held = new Map([...devices].map((device) => [device, new Set<string>()]));
  for (const [change, { device }] of written) held.get(device)?.add(change);
  for (const line of lines) {
    const from = line.kind === "applied" ? written.get(line.change) : undefined;
    const has = held.get(line.device);
    // applied again after a restart is applied once
    if (line.kind !== "applied" || from === undefined || has?.has(line.change) !== false) continue;
    has.add(line.change);
    if (from.at >= began) delays.push(line.at - from.at);
  }
  return { delays: delays.sort((one, other) => one - other), held };
};

/** What each device said last that its app shows: a phone says it more than once, as more comes in. */
const lastShown = (lines: readonly Line[]): ReadonlyMap<string, string> =>
  new Map(
    lines.flatMap((line) => (line.kind === "shows" ? [[line.device, line.sum] as const] : [])),
  );

/** On each device that did, how long after a link was harmed its changes went over another one. */
const switches = (
  lines: readonly Line[],
  devices: ReadonlySet<string>,
  harmed: { readonly at: number; readonly link: string },
): readonly number[] =>
  [...devices].flatMap((device) => {
    const next = lines.find(
      (line) =>
        line.kind === "route" &&
        line.device === device &&
        line.at >= harmed.at &&
        line.over !== harmed.link,
    );
    return next === undefined ? [] : [next.at - harmed.at];
  });

/**
 * Counts one run from the records of all its devices.
 *
 * @param harmed Which medium was taken away or began to get worse, and when, on the same clock.
 */
export const measure = (
  lines: readonly Line[],
  harmed?: { readonly at: number; readonly link: string },
): Measures => {
  const devices = new Set(lines.map(({ device }) => device));
  const written = new Map<string, { readonly at: number; readonly device: string }>();
  for (const line of lines) if (line.kind === "written") written.set(line.change, line);
  // what was there before they began is no part of what is measured
  // the first of them to begin: on phones each says so for itself
  const began = Math.min(
    Infinity,
    ...lines.flatMap((line) => (line.kind === "act" && line.what === "begin" ? [line.at] : [])),
  );
  const counts = (at: number): boolean => began === Infinity || at >= began;
  const counted = [...written.values()].filter(({ at }) => counts(at));
  const { delays, held } = takenIn(lines, written, began === Infinity ? -Infinity : began);
  const due = counted.length * (devices.size - 1);
  // what it took them to meet is no part of what a change costs
  const first = Math.min(...counted.map(({ at }) => at));
  const sent = lines.filter((line) => line.kind === "sent").filter(({ at }) => at > first);
  // what a relay sends on goes through the air a second time
  const over = sent.reduce((sum, { bytes, received = 0 }) => sum + bytes + received, 0);
  const each = (total: number): number => (delays.length === 0 ? 0 : total / delays.length);
  return {
    due,
    delivered: due === 0 ? 1 : delays.length / due,
    inTime: due === 0 ? 1 : delays.filter((delay) => delay <= DEADLINE_MS).length / due,
    median: quantile(delays, 0.5),
    p95: quantile(delays, 0.95),
    slowest: delays.at(-1),
    switched: harmed === undefined ? [] : switches(lines, devices, harmed),
    bytesEach: each(over),
    measuringEach: each(sent.reduce((sum, { measuring }) => sum + measuring, 0)),
    caughtUp: catchUps(lines, written),
    alike: new Set(lastShown(lines).values()).size <= 1,
    same: [...held.values()].every((has) => has.size === written.size),
  };
};
