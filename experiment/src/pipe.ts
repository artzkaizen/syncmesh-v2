/**
 * What is done to a medium. For good: it ends and says so (`cut`), it ends and nobody is told
 * (`silent`), it gets ever slower (`worse`) or slow and stays so
 * (`slow`), what half the devices send on what is open now is lost
 * while all the rest arrives (`oneway`), or it stops for a moment again and again (`stalls`). For a time: it does
 * nothing for 15 seconds and what was open is dead after (`returns`), or it holds everything back
 * for three seconds and hands it over in the next three, and so on (`flaps`). Or `none` of it.
 *
 * It may also take half a second longer for everything (`lags`). And a relay may start again, with
 * what it held (`restarts`) or with nothing (`wiped`), which is done to no other medium.
 */
export const HARMS = [
  "cut",
  "silent",
  "worse",
  "slow",
  "none",
  "oneway",
  "stalls",
  "flaps",
  "returns",
  "lags",
  "restarts",
  "wiped",
] as const;
export type Harm = (typeof HARMS)[number];

const SLOWEST = 60;
/** How much longer everything takes on a medium that lags. */
const LAG_MS = 500;
/** What a phone at the edge of its network is left with, in bytes a second. */
const SLOW = 4000;
/** How long it is gone where it comes back, and how long each half of a flap is. */
export const GONE_MS = 15_000;
const FLAP_MS = 3000;
/** One in so many of what is sent is held up, by up to so long, and everything behind it with it. */
const [STALLS, STALL_MS] = [0.05, 1500];
/** When a platform that nobody answers knocks again, after it began to dial; then it gives up. */
const KNOCKS_MS = [1000, 3000, 7000, 15_000, 31_000, 63_000];

/** What a device sends on one connection, one after the other; answers whether it arrives. */
export type Lane = (bytes: number) => Promise<boolean>;

export interface Pipe {
  /** @param from Who sends on it, and `to` whom, where that may be somebody who is away. */
  readonly lane: (from: string, to?: string) => Lane;
  /** Lets a dial through; fails as the platform does where the medium does not answer. */
  readonly dial: (from: string, to?: string) => Promise<void>;
  readonly harm: (how: Harm, half: (device: string) => boolean) => void;
  /** This device is out of reach of everybody, or is back. */
  readonly away: (device: string, isAway: boolean) => void;
  readonly isAway: (device: string) => boolean;
}

/** What carries bytes at some speed for each device and direction. */
export const createPipe = (bytesPerSecond: number, delayMs: number): Pipe => {
  let speed = bytesPerSecond;
  let stalls = false;
  let lag = 0;
  let isCut = false;
  /** Whether nothing gets through, and whether what was open before is dead for good. */
  let isDead = false;
  let age = 0;
  /** Whose sending is lost, on connections older than this. */
  let mute: (device: string) => boolean = () => false;
  let muteUntil = -1;
  let held: Promise<void> | undefined;
  const absent = new Set<string>();
  const after = (ms: number, act: () => void) => setTimeout(act, ms);

  const flap = (): void => {
    held = Bun.sleep(FLAP_MS).then(() => {
      held = undefined;
      after(FLAP_MS, flap);
    });
  };
  const worsen = (): void => {
    const timer = setInterval(() => {
      speed = Math.max(SLOWEST, speed / 2);
      if (speed === SLOWEST) clearInterval(timer);
    }, 1000);
  };

  return {
    lane: (from, to = from) => {
      let free = 0;
      let before = Promise.resolve(true);
      const [born, began] = [age, performance.now()];
      return (bytes) => {
        const now = performance.now();
        const stall = stalls && Math.random() < STALLS ? Math.random() * STALL_MS : 0;
        free = Math.max(free, now) + (bytes * 1000) / speed + stall;
        const arrived = Bun.sleep(free - now + delayMs + lag);
        // in the order it was sent, whatever the timers do
        before = Promise.all([before, arrived]).then(async () => {
          while (held !== undefined) await held;
          return (
            !isDead &&
            born === age &&
            !(began <= muteUntil && mute(from)) &&
            !absent.has(from) &&
            !absent.has(to)
          );
        });
        return before;
      };
    },
    dial: async (from, to = from) => {
      if (isCut || absent.has(from) || absent.has(to)) throw new Error("there is no network");
      while (held !== undefined) await held;
      let waited = 0;
      if (!isDead) return;
      for (const at of KNOCKS_MS) {
        await Bun.sleep(at - waited);
        waited = at;
        if (!isDead) return;
      }
      throw new Error("nobody answered");
    },
    harm: (how, half) => {
      if (how === "worse") worsen();
      if (how === "slow") speed = Math.min(speed, SLOW);
      if (how === "stalls") stalls = true;
      if (how === "lags") lag = LAG_MS;
      if (how === "oneway") [mute, muteUntil] = [half, performance.now()];
      if (how === "flaps") flap();
      if (how === "cut") isCut = true;
      if (how !== "cut" && how !== "silent" && how !== "returns") return;
      isDead = true;
      age += 1;
      if (how === "returns") after(GONE_MS, () => (isDead = false));
    },
    away: (device, isAway) => void (isAway ? absent.add(device) : absent.delete(device)),
    isAway: (device) => absent.has(device),
  };
};
