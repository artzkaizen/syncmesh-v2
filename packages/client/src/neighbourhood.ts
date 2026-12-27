import type { Cursors, Engine, Unsubscribe } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { Neighbourhood, Transport } from "@syncmesh/transport";

import { createHub } from "@syncmesh/engine";

import type { Direct } from "./direct.js";

/** What came this lately may be on its way to the others still. */
const SETTLES_MS = 8000;
/** A mark in the air is some seconds old, and one of this device's own then. */
const REMEMBERED_MS = 120_000;
/** A burst of notes is looked at once. */
const GATHER_MS = 500;

/** One number for how far one author is known, which nobody has to agree on but the arithmetic. */
const stamp = (author: PeerId, seq: number): number => {
  // FNV-1a, 32-bit
  let hash = 0x81_1c_9d_c5;
  const mix = (byte: number): void => {
    hash = Math.imul(hash ^ byte, 0x01_00_01_93) >>> 0;
  };
  for (let at = 0; at < 16; at += 1) mix(author.charCodeAt(at));
  for (let rest = seq; rest > 0; rest = Math.floor(rest / 256)) mix(rest % 256);
  return hash;
};

/** What is held, in one byte. The order in which it came makes no difference. */
export const readMark = (held: Cursors): number => {
  let sum = 0;
  for (const [author, seq] of held) sum = (sum + stamp(author, seq)) >>> 0;
  return (sum ^ (sum >>> 8) ^ (sum >>> 16) ^ (sum >>> 24)) & 0xff;
};

interface Running {
  readonly list: () => readonly Transport[];
  readonly onLinkEvent: (listener: () => void) => Unsubscribe;
}

export const createNeighbourhood = (
  engine: Pick<Engine, "coverage" | "onFoldBatch">,
  direct: Pick<Direct, "silent" | "onSilent">,
  now: () => number = () => performance.now(),
) => {
  /** What this device held, and since when. The first is what it began with. */
  const marks = [{ mark: readMark(engine.coverage().synced), since: -Infinity }];
  let gathering: ReturnType<typeof setTimeout> | undefined;
  const look = (): void => {
    gathering = undefined;
    const mark = readMark(engine.coverage().synced);
    if (marks.at(-1)?.mark !== mark) marks.push({ mark, since: now() });
    // one is forgotten once the one after it is old enough to have been the only one for a while
    while ((marks[1]?.since ?? Infinity) < now() - REMEMBERED_MS) marks.shift();
  };
  const off = engine.onFoldBatch(() => {
    gathering ??= setTimeout(look, GATHER_MS);
  });
  const links = createHub<void>();
  let running: Running | undefined;
  let offLinks = (): void => undefined;
  const others = (besides: string): readonly Transport[] =>
    (running?.list() ?? []).filter(({ name }) => name !== besides);
  /** Whom it reaches, without the ones that do not answer, or hardly: those are as good as gone. */
  const answers = (each: Transport): readonly PeerId[] => {
    const silent = direct.silent(each.name);
    return [...(each.reaches?.() ?? [])].filter((peer) => !silent.has(peer));
  };
  /**
   * On a network, and with more links there that answer than not. One that still does is no sign that
   * the others on it are reached: a network that gets slow is not equally slow for everybody.
   */
  const isNetwork = (each: Transport): boolean =>
    each.hears !== undefined && answers(each).length * 2 > (each.reaches?.().size ?? 0);
  const hood: Neighbourhood = {
    networked: (besides) => others(besides).some(isNetwork),
    elsewhere: (besides) =>
      new Set(
        others(besides).flatMap((each) => [
          ...answers(each),
          ...(isNetwork(each) ? (each.hears?.() ?? []) : []),
        ]),
      ),
    mark: () => marks.filter(({ since }) => since <= now() - SETTLES_MS).at(-1)?.mark ?? 0,
    sawMark: (mark) => marks.some((each) => each.mark === mark),
    onLinks: links.subscribe,
  };
  return {
    hood,
    /** The set runs: from here on it is known what is in it, and what becomes of its links. */
    follow: (radios: Running): void => {
      running = radios;
      const offs = [radios.onLinkEvent(() => links.emit()), direct.onSilent(links.emit)];
      offLinks = () => offs.forEach((each) => each());
    },
    stop: (): void => {
      off();
      offLinks();
      clearTimeout(gathering);
    },
  };
};
