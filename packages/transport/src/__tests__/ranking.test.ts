import type { PeerId } from "@syncmesh/kernel";

import { describe, expect, jest, test } from "bun:test";

import type { FrameLink } from "../link.js";
import type { LinkRanking } from "../ranking.js";

import { KIND } from "../frame-parts.js";
import { eventFrame } from "../frame.js";
import { arrivedFrame, readAlive } from "../link-health.js";
import { createPeerSessions } from "../peer-session.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- test fixtures */
const PEER = "ab".repeat(32) as PeerId;
const NO_BRIDGE = { close: () => undefined, resync: () => undefined } as never;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

/** Two links to one peer, the first stated to be the faster one, and what went over each. */
const twoLinks = (ranking: LinkRanking) => {
  const counted = new Map<string, { bytes: number; measuring: number }>();
  const sessions = createPeerSessions(undefined, undefined, undefined, {
    ranking,
    watch: {
      sent: (_peer, link, bytes, measuring) => {
        const held = counted.get(link) ?? { bytes: 0, measuring: 0 };
        counted.set(link, {
          bytes: held.bytes + bytes,
          measuring: held.measuring + (measuring ? bytes : 0),
        });
      },
    },
  });
  const went: string[] = [];
  const gone: string[] = [];
  let mux: FrameLink | undefined;
  for (const [id, bandwidthBps] of [
    ["fast", 10_000_000],
    ["slow", 100_000],
  ] as const)
    sessions.join(
      PEER,
      {
        id,
        link: {
          onFrame: () => () => undefined,
          send: (frame) => void (readAlive(frame) === undefined && went.push(id)),
        },
        onGone: () => void gone.push(id),
        route: () => ({ bandwidthBps, direct: true }),
      },
      (link) => {
        mux = link;
        return NO_BRIDGE;
      },
    );
  return {
    counted,
    gone,
    went,
    send: () => mux?.send(eventFrame(new Uint8Array(200).fill(KIND.event))),
    close: () => sessions.closeAll(),
  };
};

describe("the two ways to rank links", () => {
  test("fixed goes by what a medium states, however silent it is, for 12.5 seconds", () => {
    jest.useFakeTimers();
    const { send, went, gone, counted, close } = twoLinks("fixed");
    for (let second = 0; second < 12; second += 1) {
      send();
      jest.advanceTimersByTime(1000);
    }
    expect(new Set(went)).toEqual(new Set(["fast"]));
    expect(gone).toEqual([]);
    jest.advanceTimersByTime(3000);
    expect(gone).toContain("fast");
    // a prod now and then to tell quiet from dead, and nothing that measures
    expect(counted.get("fast")?.measuring).toBeLessThan(50);
    close();
    jest.useRealTimers();
  });

  test("the one it states to be best is chosen in both, until something is known", () => {
    for (const ranking of ["fixed", "measured"] as const) {
      const { send, went, close } = twoLinks(ranking);
      send();
      expect(went).toEqual(["fast"]);
      close();
    }
  });
});

describe("a link that takes longer and longer", () => {
  test("is left while it still answers, and not taken again for one answer", async () => {
    const lag = { fast: 1, slow: 30 };
    const went: string[] = [];
    const sessions = createPeerSessions();
    let mux: FrameLink | undefined;
    for (const [id, bandwidthBps] of [
      ["fast", 10_000_000],
      ["slow", 1_000_000],
    ] as const) {
      const readers = new Set<(frame: Uint8Array) => void>();
      sessions.join(
        PEER,
        {
          id,
          link: {
            onFrame: (reader) => {
              readers.add(reader);
              return () => void readers.delete(reader);
            },
            send: (frame) => {
              const said = readAlive(frame);
              if (said === undefined) return void went.push(id);
              if (said.kind !== "ask") return;
              const back = arrivedFrame(said.about);
              setTimeout(() => readers.forEach((reader) => reader(back)), lag[id]);
            },
          },
          route: () => ({ bandwidthBps, direct: true }),
        },
        (link) => {
          mux = link;
          return NO_BRIDGE;
        },
      );
    }
    const send = async (times: number): Promise<ReadonlySet<string>> => {
      went.length = 0;
      for (let time = 0; time < times; time += 1) {
        mux?.send(eventFrame(new Uint8Array(200)));
        await Bun.sleep(100);
      }
      return new Set(went.slice(-5));
    };
    expect(await send(15)).toEqual(new Set(["fast"]));
    lag.fast = 350;
    // it answers every question well before that is overdue
    expect(await send(25)).toEqual(new Set(["slow"]));
    expect(await send(15)).toEqual(new Set(["slow"]));
    sessions.closeAll();
  }, 15_000);
});

test("a new link whose first answer never comes is left, though something trickles in over it", async () => {
  const went: string[] = [];
  let resynced = 0;
  const readers = new Map<string, (frame: Uint8Array) => void>();
  const sessions = createPeerSessions();
  let mux: FrameLink | undefined;
  for (const [id, bandwidthBps] of [
    ["works", 1_000_000],
    ["crawls", 10_000_000],
  ] as const)
    sessions.join(
      PEER,
      {
        id,
        link: {
          onFrame: (reader) => {
            readers.set(id, reader);
            return () => undefined;
          },
          send: (frame) => {
            const said = readAlive(frame);
            if (said === undefined) went.push(id);
            else if (said.kind === "ask" && id === "works")
              setTimeout(() => readers.get(id)?.(arrivedFrame(said.about)), 5);
          },
        },
        route: () => ({ bandwidthBps, direct: true }),
      },
      (link) => {
        mux = link;
        // SAFETY: a fixture; a session of peers asks no more of its bridge here
        return { close: () => undefined, resync: () => void (resynced += 1) } as never;
      },
    );
  const drip = setInterval(() => readers.get("crawls")?.(eventFrame(new Uint8Array(50))), 100);
  for (let time = 0; time < 45; time += 1) {
    mux?.send(eventFrame(new Uint8Array(200)));
    await Bun.sleep(100);
  }
  clearInterval(drip);
  sessions.closeAll();
  expect(went[0]).toBe("crawls");
  expect(new Set(went.slice(20))).toEqual(new Set(["works"]));
  expect(resynced).toBeGreaterThan(0);
}, 10_000);

test("two links over one medium that get slow send nothing again: neither is a better way", async () => {
  let resynced = 0;
  const readers = new Map<string, (frame: Uint8Array) => void>();
  const answered = new Set<string>();
  const sessions = createPeerSessions();
  let mux: FrameLink | undefined;
  // both over one medium, as two radios that dialled each other at once
  for (const id of ["one", "two"])
    sessions.join(
      PEER,
      {
        id: "radio",
        link: {
          onFrame: (reader) => {
            readers.set(id, reader);
            return () => undefined;
          },
          // each answers its first question, and then no more
          send: (frame) => {
            const said = readAlive(frame);
            if (said?.kind !== "ask" || answered.has(id)) return;
            answered.add(id);
            setTimeout(() => readers.get(id)?.(arrivedFrame(said.about)), 5);
          },
        },
        route: () => ({ bandwidthBps: 1_000_000, direct: true }),
      },
      (link) => {
        mux = link;
        // SAFETY: a fixture; a session of peers asks no more of its bridge here
        return { close: () => undefined, resync: () => void (resynced += 1) } as never;
      },
    );
  // something still comes in over both, so neither is lost: they are slow
  const drip = setInterval(() => {
    for (const reader of readers.values()) reader(eventFrame(new Uint8Array(50)));
  }, 100);
  for (let time = 0; time < 50; time += 1) {
    mux?.send(eventFrame(new Uint8Array(200)));
    await Bun.sleep(100);
  }
  clearInterval(drip);
  expect(sessions.silent("radio").size).toBe(1);
  expect(resynced).toBe(0);
  sessions.closeAll();
}, 10_000);
