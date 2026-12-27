import type { MediumLink, TransportDefinition } from "../create-transport.js";
import type { LinkFacts } from "../link-facts.js";
import type { Search } from "../search.js";

import { createTransport } from "../create-transport.js";

const BEACON = 0;
/** What a radio sends that is not an announcement. */
export const AIR_BYTES = 1;

/** Radios that hear each other by address, lose some of what is sent, and can be out of reach. */
export const createAir = (lost = 0, bitsPerSecond = Infinity) => {
  let dropping = 0;
  const radios = new Map<number, (from: number, kind: number, bytes: Uint8Array) => void>();
  const away = new Set<number>();
  /** When each radio is done with what it has to send. */
  const free = new Map<number, number>();
  let largest = 0;
  /** Packets on their way, and how many ever were, without the announcements. */
  let [flying, flown] = [0, 0];
  const send = (from: number, to: number, kind: number, bytes: Uint8Array): void => {
    largest = Math.max(largest, bytes.length);
    const now = performance.now();
    const done = Math.max(free.get(from) ?? 0, now) + (bytes.length * 8000) / bitsPerSecond;
    if (done - now > 300) throw new Error("the radio is full");
    free.set(from, done);
    if (away.has(from) || away.has(to) || Math.random() < lost) return;
    if (kind === AIR_BYTES && dropping > 0) return void (dropping -= 1);
    const copy = bytes.slice();
    const counts = kind === AIR_BYTES ? 1 : 0;
    flying += counts;
    flown += counts;
    setTimeout(
      () => {
        flying -= counts;
        radios.get(to)?.(from, kind, copy);
      },
      done - now + 1,
    );
  };
  return {
    radios,
    away,
    send,
    largest: () => largest,
    /** Once nobody has said anything for a while: a busy computer makes the while longer. */
    quiet: async (): Promise<void> => {
      for (let still = 0; still < 10; still += 1) {
        const before = flown;
        await new Promise((resolve) => setTimeout(resolve, 15));
        if (flying > 0 || flown !== before) still = -1;
      }
    },
    /** The next packets that are not announcements are lost. */
    drop: (count: number): void => void (dropping += count),
  };
};
export type Air = ReturnType<typeof createAir>;

export interface AirOptions extends Omit<TransportDefinition, "name" | "open"> {
  readonly name?: string;
  /** The addresses it announces itself to; every radio there is, where nothing is said. */
  readonly hears?: readonly number[];
  /** Leaves the search to be switched on and off as a whole. */
  readonly onlyOnOrOff?: boolean;
}

/** A transport as an app writes it, over one of those radios. */
export const airTransport = (
  air: Air,
  me: number,
  facts: LinkFacts = {},
  { name = "air", hears, onlyOnOrOff = false, ...more }: AirOptions = {},
) => {
  const links = new Map<number, MediumLink>();
  const searched: Search[] = [];
  let opened = 0;
  const transport = createTransport({
    ...more,
    name,
    open: (medium) => {
      if (air.radios.has(me)) throw new Error("this radio is in use");
      opened += 1;
      const connect = (to: number): MediumLink => {
        const link = medium.link({
          send: (bytes) => air.send(me, to, AIR_BYTES, bytes),
          close: () => void links.delete(to),
        });
        link.report(facts);
        links.set(to, link);
        return link;
      };
      air.radios.set(me, (from, kind, bytes) => {
        if (kind === BEACON) medium.found(bytes, () => connect(from));
        else (links.get(from) ?? connect(from)).received(bytes);
      });
      let every = 1;
      if (!onlyOnOrOff)
        medium.onSearch((how) => {
          searched.push(how);
          every = { off: 0, wait: 10, look: 1 }[how];
        });
      let beat = 0;
      const beacon = setInterval(() => {
        beat += 1;
        if (every === 0 || beat % every !== 0) return;
        for (const to of hears ?? air.radios.keys())
          if (to !== me) air.send(me, to, BEACON, medium.announcement);
      }, 20);
      return () => {
        clearInterval(beacon);
        air.radios.delete(me);
      };
    },
  });
  return { transport, links, searched, opened: () => opened };
};
