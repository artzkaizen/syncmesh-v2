/**
 * What the computer asks of one phone for one run, said in the link the app is opened with. Read by
 * the app and written by the computer, so both are this file.
 */
export interface PhoneTrial {
  /** What the phone is called in the record. */
  readonly name: string;
  readonly ranking: "measured" | "fixed";
  /** Which run it is. */
  readonly about: string;
  /** Where the relay is, as a `ws://` address with its room; none where the run has no relay. */
  readonly relay: string | undefined;
  /** By how many milliseconds this phone's clock is ahead of the computer's. */
  readonly aheadMs: number;
  /** When it begins to write, on the computer's clock, and how long and how often it writes. */
  readonly beginsAt: number;
  readonly writeMs: number;
  readonly everyMs: number;
}

export const TRIAL_SCHEME = "syncmesh-radio-bench";
const HOST = "trial";

/** The link a phone's app is opened with for a run. */
export const trialLink = (trial: PhoneTrial): string => {
  const said = Object.entries(trial).flatMap(([name, value]) =>
    value === undefined ? [] : [`${name}=${encodeURIComponent(String(value))}`],
  );
  return `${TRIAL_SCHEME}://${HOST}?${said.join("&")}`;
};

const whole = (text: string | undefined): number | undefined =>
  text !== undefined && /^-?\d+$/.test(text) ? Number(text) : undefined;

/** Reads such a link; nothing where the app was opened another way, or the link lacks something. */
export const readTrialLink = (link: string | null | undefined): PhoneTrial | undefined => {
  const [before, query] = (link ?? "").split("?");
  if (before !== `${TRIAL_SCHEME}://${HOST}` || query === undefined) return undefined;
  const said = new Map(
    query.split("&").map((pair) => {
      const [name = "", value = ""] = pair.split("=");
      return [name, decodeURIComponent(value)] as const;
    }),
  );
  const [name, ranking, about] = [said.get("name"), said.get("ranking"), said.get("about")];
  const numbers = (["aheadMs", "beginsAt", "writeMs", "everyMs"] as const).map((each) =>
    whole(said.get(each)),
  );
  const [aheadMs, beginsAt, writeMs, everyMs] = numbers;
  if (name === undefined || about === undefined) return undefined;
  if (ranking !== "measured" && ranking !== "fixed") return undefined;
  if (aheadMs === undefined || beginsAt === undefined) return undefined;
  if (writeMs === undefined || everyMs === undefined || everyMs <= 0) return undefined;
  return { about, aheadMs, beginsAt, everyMs, name, ranking, relay: said.get("relay"), writeMs };
};
