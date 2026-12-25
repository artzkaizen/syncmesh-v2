/**
 * How often should a phone search for others? One day of 5,000 made-up people.
 * `bun plan/tool/battery-simulation.ts [seed]`
 *
 * Counted is how long the radio listens, which costs far more than announcing, and how long it
 * takes to find somebody who came near. No milliampere figures: I found none that were measured well.
 */
let state = Number(process.argv[2] ?? 1) * 7919 + 1;
const random = (): number => {
  state = (state * 48_271) % 2_147_483_647;
  return state / 2_147_483_647;
};
const between = (a: number, b: number): number => a + (b - a) * random();
const DAY = 86_400;

interface Meeting {
  readonly from: number;
  readonly to: number;
  /** Seconds between two announcements of the other phone; one in the background is slower. */
  readonly every: number;
}
interface Person {
  readonly meetings: readonly Meeting[];
  /** The app is opened, or something is written that has nobody to go to. */
  readonly moments: readonly number[];
}
const person = (): Person => ({
  meetings: Array.from({ length: Math.floor(between(1, 6)) }, () => {
    const from = between(7 * 3600, 21 * 3600);
    return { from, to: from + between(300, 7200), every: random() < 0.6 ? 1 : 0.25 };
  }),
  // most are opened while somebody is there, because that is what the app is for; the rest at random
  moments: Array.from({ length: Math.floor(between(5, 25)) }, () => between(7 * 3600, 23 * 3600)),
});

/** A search that listens `window` seconds of every `cycle`. */
interface Duty {
  readonly window: number;
  readonly cycle: number;
}
interface Rule {
  readonly rest: Duty;
  /** Listens without a break for this long at each moment. */
  readonly burst: number;
  /** Does not search while it is linked to somebody, but for one in four of its turns. */
  readonly restsWhenLinked: boolean;
}
const rules: Record<string, Rule> = {
  "all the time (Android today)": { rest: { window: 1, cycle: 1 }, burst: 0, restsWhenLinked: false },
  "a tenth of the time (Android's low power)": { rest: { window: 0.5, cycle: 5 }, burst: 0, restsWhenLinked: false },
  "10 s every 5 minutes (an interval)": { rest: { window: 10, cycle: 300 }, burst: 0, restsWhenLinked: false },
  "10 s every 15 minutes (an interval)": { rest: { window: 10, cycle: 900 }, burst: 0, restsWhenLinked: false },
  "a twentieth, and 10 s when there is a reason": { rest: { window: 0.5, cycle: 10 }, burst: 10, restsWhenLinked: false },
  "the same, and rests while linked": { rest: { window: 0.5, cycle: 10 }, burst: 10, restsWhenLinked: true },
};

/** Seconds until a meeting is noticed; undefined when it never was. */
const found = (rule: Rule, meeting: Meeting, moments: readonly number[]): number | undefined => {
  const { window, cycle } = rule.rest;
  // one announcement in the window is heard nine times in ten
  const chance = 0.9 * Math.min(1, window / meeting.every);
  const first = window === cycle ? meeting.from + between(0, meeting.every) : meeting.from + between(0, cycle);
  let at = first;
  while (at < meeting.to && random() > chance) at += cycle;
  const moment = moments.filter((m) => rule.burst > 0 && m >= meeting.from && m < meeting.to);
  const soonest = Math.min(at, ...moment.map((m) => m + between(0, meeting.every)));
  return soonest < meeting.to ? soonest - meeting.from : undefined;
};
const at = (all: readonly number[], share: number): number =>
  [...all].sort((a, b) => a - b)[Math.floor(all.length * share)] ?? 0;

console.log("listens a day | finds after: middle, worst tenth | with the app opened | meetings missed");
for (const [name, rule] of Object.entries(rules)) {
  const [listened, waits, opened]: [number[], number[], number[]] = [[], [], []];
  let [missed, meetings] = [0, 0];
  for (let i = 0; i < 5000; i += 1) {
    const { meetings: today, moments } = person();
    let linked = 0;
    for (const meeting of today) {
      meetings += 1;
      const wait = found(rule, meeting, moments);
      if (wait === undefined) missed += 1;
      else {
        waits.push(wait);
        linked += meeting.to - meeting.from - wait;
      }
      // somebody opens the app at a moment of the meeting: how long until the other is there
      const open = between(meeting.from, meeting.to);
      if (wait !== undefined && meeting.from + wait <= open) opened.push(0);
      else opened.push(rule.burst > 0 ? between(0, meeting.every) : Math.max(0, (wait ?? DAY) - (open - meeting.from)));
    }
    const share = rule.rest.window / rule.rest.cycle;
    const searching = rule.restsWhenLinked ? DAY - 0.75 * Math.min(linked, DAY) : DAY;
    listened.push(share * searching + rule.burst * moments.length);
  }
  const minutes = listened.reduce((a, b) => a + b, 0) / listened.length / 60;
  const seconds = (n: number): string => (n >= 90 ? `${(n / 60).toFixed(1)} min` : `${n.toFixed(0)} s`);
  console.log(
    `  ${name.padEnd(46)} ${minutes.toFixed(0).padStart(5)} min | ${seconds(at(waits, 0.5))}, ${seconds(at(waits, 0.9))} | ${seconds(at(opened, 0.95))} | ${((missed / meetings) * 100).toFixed(1)} %`,
  );
}
const keepalives = (every: number): number => (DAY / every) * 2;
console.log(`\nOne idle link: a check every 5 s is ${keepalives(5).toLocaleString("en")} messages a day; asked only after sending something, none.`);
