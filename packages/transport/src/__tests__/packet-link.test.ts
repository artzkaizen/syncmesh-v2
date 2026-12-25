import { describe, expect, test } from "bun:test";

import { createPacketLink } from "../packet-link.js";

/** Two ends over a radio with one speed and delay, which loses packets, or all of them for `burst` milliseconds. */
const air = (o: {
  readonly bitsPerSecond: number;
  readonly delay: number;
  readonly lost: number;
  readonly burst?: number;
  readonly packetBytes: number;
}) => {
  const { burst } = o;
  const from = performance.now();
  const loses = (): boolean => {
    if (burst === undefined) return Math.random() < o.lost;
    // noise goes on for its time, whether anybody sends or not
    return (performance.now() - from) % (burst / o.lost) < burst;
  };
  type End = ReturnType<typeof createPacketLink>;
  const end = (far: () => End): End => {
    let free = 0;
    return createPacketLink({
      packetBytes: () => o.packetBytes,
      send: (packet) => {
        const now = performance.now();
        if (free - now > 200) throw new Error("the radio is full");
        free = Math.max(free, now) + (packet.length * 8000) / o.bitsPerSecond;
        if (!loses()) setTimeout(() => far().received(packet), free - now + o.delay);
      },
    });
  };
  const a: End = end(() => b);
  const b: End = end(() => a);
  return { a, b, close: () => [a, b].forEach((each) => each.link.close?.()) };
};

const FRAME = 16_000;
/** Sends `count` frames, and a note once they are under way; says how long each took. */
const carry = async (o: Parameters<typeof air>[0], count: number) => {
  const { a, b, close } = air(o);
  const began = performance.now();
  const came: number[] = [];
  const noted = Promise.withResolvers<number>();
  const all = Promise.withResolvers<number>();
  let sentNote = 0;
  b.link.onFrame((frame) => {
    if (frame.length === 60) return noted.resolve(performance.now() - sentNote);
    expect(frame.every((byte) => byte === frame[0])).toBeTrue();
    came.push(frame[0] ?? -1);
    if (came.length === count) all.resolve(performance.now() - began);
  });
  for (let i = 0; i < count; i += 1) a.link.send(new Uint8Array(FRAME).fill(i));
  setTimeout(() => {
    sentNote = performance.now();
    a.link.send(new Uint8Array(60));
  }, 300);
  const [took, note] = await Promise.all([all.promise, noted.promise]);
  close();
  // nothing twice, nothing missing
  expect([...came].sort((x, y) => x - y)).toEqual(Array.from({ length: count }, (_, i) => i));
  return { took, note, best: (count * FRAME * 8000) / o.bitsPerSecond / (1 - o.lost) };
};

describe("frames over a radio that loses packets", () => {
  const radio = { bitsPerSecond: 4_000_000, delay: 25, packetBytes: 500 };
  for (const [name, lost, burst] of [
    ["nothing lost", 0, undefined],
    ["one in twenty lost", 0.05, undefined],
    ["one in five lost", 0.2, undefined],
    ["nothing gets through for 50 ms of every 500", 0.1, 50],
    ["nothing gets through for 300 ms of every second and a half", 0.2, 300],
  ] as const)
    test.concurrent(`${name}: every frame once, near the speed there is`, async () => {
      const { took, best } = await carry(
        { ...radio, lost, ...(burst !== undefined && { burst }) },
        60,
      );
      if (process.env["SHOW"]) console.log(name, took, best);
      expect(took).toBeLessThan(best * 2 + 500);
    });

  test.concurrent("a note does not wait for the file it was written behind", async () => {
    const { note, took } = await carry({ ...radio, lost: 0.05 }, 90);
    expect(note).toBeLessThan(took / 3);
  });

  test.concurrent("packets of 80 bytes", async () => {
    await carry({ bitsPerSecond: 1_000_000, delay: 10, lost: 0.1, packetBytes: 80 }, 10);
  });
});
