import type { Measures } from "./measures.js";

const percent = (share: number): string => `${(100 * share).toFixed(share > 0.995 ? 0 : 1)}%`;
const seconds = (ms: number): string => `${(ms / 1000).toFixed(2)} s`;
/** The middle of what several runs came to, and the least and the most where they differ. */
const spread = (values: readonly number[], say: (value: number) => string): string => {
  const sorted = [...values].sort((one, other) => one - other);
  const [least, middle, most] = [
    sorted[0],
    sorted[Math.floor((sorted.length - 1) / 2)],
    sorted.at(-1),
  ];
  if (least === undefined || middle === undefined || most === undefined) return "-";
  const said = say(middle);
  return say(least) === say(most) ? said : `${said} (${say(least)} to ${say(most)})`;
};

export const HEAD = [
  "| Setting | The link | Ranking | Runs | Delivered | In 30 s | Median | 95% within | Slowest | Switched after | Bytes each | Measuring | Caught up after | All the same | Show the same |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
].join("\n");

/** One line for the runs of one case in one ranking. */
export const row = (names: readonly string[], runs: readonly Measures[]): string => {
  const of = (read: (each: Measures) => number | undefined): readonly number[] =>
    runs.flatMap((each) => read(each) ?? []);
  const middle = (all: readonly number[]): number | undefined =>
    [...all].sort((one, other) => one - other)[Math.floor((all.length - 1) / 2)];
  const cells = [
    ...names,
    String(runs.length),
    spread(
      of(({ delivered }) => delivered),
      percent,
    ),
    spread(
      of(({ inTime }) => inTime),
      percent,
    ),
    spread(
      of(({ median }) => median),
      seconds,
    ),
    spread(
      of(({ p95 }) => p95),
      seconds,
    ),
    spread(
      of(({ slowest }) => slowest),
      seconds,
    ),
    // of the devices of a run the middle one
    spread(
      of(({ switched }) => middle(switched)),
      seconds,
    ),
    spread(
      of(({ bytesEach }) => bytesEach),
      (bytes) => bytes.toFixed(0),
    ),
    spread(
      of(({ measuringEach }) => measuringEach),
      (bytes) => bytes.toFixed(0),
    ),
    // of those that came back the last one
    spread(
      of(({ caughtUp }) => (caughtUp.length === 0 ? undefined : Math.max(...caughtUp))),
      seconds,
    ),
    `${String(runs.filter(({ same }) => same).length)} of ${String(runs.length)}`,
    `${String(runs.filter(({ alike }) => alike).length)} of ${String(runs.length)}`,
  ];
  return `| ${cells.join(" | ")} |`;
};
