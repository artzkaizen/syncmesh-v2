import type { LinkFacts, MediumLink } from "../create-transport.js";

import { createTransport } from "../create-transport.js";

const BEACON = 0;
/** What a radio sends that is not an announcement. */
export const AIR_BYTES = 1;

/** Radios that hear each other by address, lose some of what is sent, and can be out of reach. */
export const createAir = (lost = 0) => {
  let dropping = 0;
  const radios = new Map<number, (from: number, kind: number, bytes: Uint8Array) => void>();
  const away = new Set<number>();
  let largest = 0;
  const send = (from: number, to: number, kind: number, bytes: Uint8Array): void => {
    largest = Math.max(largest, bytes.length);
    if (away.has(from) || away.has(to) || Math.random() < lost) return;
    if (kind === AIR_BYTES && dropping > 0) return void (dropping -= 1);
    const copy = bytes.slice();
    setTimeout(() => radios.get(to)?.(from, kind, copy), 1);
  };
  return {
    radios,
    away,
    send,
    largest: () => largest,
    /** The next packets that are not announcements are lost. */
    drop: (count: number): void => void (dropping += count),
  };
};
export type Air = ReturnType<typeof createAir>;

/**
 * A transport as an app writes it, over one of those radios.
 *
 * @param hears The addresses it announces itself to; every radio there is, where nothing is said.
 */
export const airTransport = (
  air: Air,
  me: number,
  facts: LinkFacts = {},
  { name = "air", hears }: { readonly name?: string; readonly hears?: readonly number[] } = {},
) => {
  const links = new Map<number, MediumLink>();
  let opened = 0;
  const transport = createTransport({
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
      const beacon = setInterval(() => {
        for (const to of hears ?? air.radios.keys())
          if (to !== me) air.send(me, to, BEACON, medium.announcement);
      }, 20);
      return () => {
        clearInterval(beacon);
        air.radios.delete(me);
      };
    },
  });
  return { transport, links, opened: () => opened };
};
