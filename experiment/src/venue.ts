/** Somebody of the staff: where they stand, and when they write something, in milliseconds. */
export interface Member {
  readonly name: string;
  /** Whom their Bluetooth reaches. */
  readonly near: readonly string[];
  readonly writes: readonly number[];
  readonly place: Place;
}
/** Where somebody stands, in metres. */
export interface Place {
  readonly x: number;
  readonly y: number;
}

/** A venue of so many metres, and how far Bluetooth reaches between two phones in it. */
const [WIDE, DEEP, REACH] = [60, 40, 18];

/** The same numbers for the same seed, between 0 and 1. */
const seeded = (seed: number) => {
  let state = seed * 0x9e3779b9;
  return (): number => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x297a2d39;
    state ^= state >>> 13;
    return (state >>> 0) / 2 ** 32;
  };
};

const isNear = (one: Place, other: Place): boolean =>
  Math.hypot(other.x - one.x, other.y - one.y) <= REACH;

const isWhole = (staff: readonly Pick<Member, "name" | "near">[]): boolean => {
  const [first] = staff;
  const reached = new Set(first === undefined ? [] : [first.name]);
  for (const name of reached)
    for (const next of staff.find((each) => each.name === name)?.near ?? []) reached.add(next);
  return reached.size === staff.length;
};

/**
 * The staff of an event, the same for the same seed: so each situation is played in both rankings.
 * Everybody can be reached over Bluetooth from phone to phone, or no ranking could deliver.
 *
 * @param everyMs How long somebody is quiet between two writes, on average.
 */
export const createStaff = (
  seed: number,
  size: number,
  { everyMs, forMs }: { readonly everyMs: number; readonly forMs: number },
): readonly Member[] => {
  const random = seeded(seed);
  for (;;) {
    const places = Array.from({ length: size }, (_, at) => ({
      name: `p${String(at + 1).padStart(2, "0")}`,
      x: random() * WIDE,
      y: random() * DEEP,
    }));
    const staff = places.map(({ name, x, y }) => ({
      name,
      place: { x, y },
      near: places
        .filter((other) => other.name !== name && isNear(other, { x, y }))
        .map((other) => other.name),
    }));
    if (!isWhole(staff)) continue;
    return staff.map((each) => {
      const writes: number[] = [];
      for (let at = random() * everyMs; at < forMs; at += everyMs * (0.5 + random()))
        writes.push(Math.round(at));
      return { ...each, writes };
    });
  }
};

/** How far somebody who walks gets in a second, in metres: briskly. */
const PACE = 2;

/**
 * Everybody walks to one corner after the other of the venue, and is out of reach of some and in
 * reach of others all the time.
 */
export const createWalk = (staff: readonly Pick<Member, "name" | "place">[], seed: number) => {
  const random = seeded(seed + 0.5);
  const somewhere = (): Place => ({ x: random() * WIDE, y: random() * DEEP });
  const walkers = staff.map(({ name, place }) => ({ name, at: place, to: somewhere() }));
  return {
    /** So many seconds went by. */
    step: (seconds: number): void => {
      for (const each of walkers) {
        const [x, y] = [each.to.x - each.at.x, each.to.y - each.at.y];
        const share = Math.min(1, (PACE * seconds) / Math.max(0.01, Math.hypot(x, y)));
        each.at = { x: each.at.x + share * x, y: each.at.y + share * y };
        if (share === 1) each.to = somewhere();
      }
    },
    near: (name: string): readonly string[] => {
      const self = walkers.find((each) => each.name === name);
      return walkers
        .filter((each) => self !== undefined && each !== self && isNear(each.at, self.at))
        .map((each) => each.name);
    },
  };
};
