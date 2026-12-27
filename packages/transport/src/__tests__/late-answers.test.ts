import { expect, test } from "bun:test";

import { arrivedFrame, createLinkHealth, readAlive, upFrame } from "../link-health.js";

/** A link's health, on a link whose answers take `lagMs`, and how often it asked. */
const slowLink = (lagMs: number, loses = 0) => {
  let asks = 0;
  const health = createLinkHealth({
    onDead: () => undefined,
    onGone: () => undefined,
    onLost: () => undefined,
    onMissed: () => undefined,
    onUp: () => undefined,
    said: () => 1_000_000,
    send: (frame) => {
      const said = readAlive(frame);
      if (said?.kind !== "ask") return;
      asks += 1;
      if (asks <= loses) return;
      setTimeout(() => health.heard(arrivedFrame(said.about)), lagMs);
    },
  });
  return { asks: () => asks, health };
};

test("a link that answers later than it is first given is known to work, and is not asked without end", async () => {
  const { asks, health } = slowLink(700);
  await Bun.sleep(4000);
  health.close();
  expect(health.use()).toBe("some");
  expect(health.arrives()).toBeGreaterThan(500);
  // once it is known how long an answer takes, it is waited for
  expect(asks()).toBeLessThan(5);
}, 10_000);

test("a question that was lost is asked again, though what comes in holds up the wait for it", async () => {
  const { asks, health } = slowLink(5, 1);
  // SAFETY: a frame of the session as far as its tag tells, which is all a link's health reads
  const traffic = setInterval(() => health.heard(Uint8Array.of(0x82, 3, 1)), 100);
  await Bun.sleep(3000);
  clearInterval(traffic);
  health.close();
  expect(asks()).toBe(2);
  expect(health.use()).toBe("some");
}, 10_000);

test("asking the far side for a radio is not counted as something that got lost", async () => {
  let missed = 0;
  const far = { came: 0 };
  const health = createLinkHealth({
    onDead: () => undefined,
    onGone: () => undefined,
    onLost: () => undefined,
    onMissed: () => void (missed += 1),
    onUp: () => undefined,
    said: () => 1_000_000,
    // the far side counts what its session takes in, which a word about the link itself is not
    send: (frame) => {
      const said = readAlive(frame);
      if (said?.kind === "ask") health.heard(arrivedFrame(said.about, far.came));
    },
  });
  await Bun.sleep(300);
  health.sent(upFrame("wifi"));
  await Bun.sleep(600);
  health.close();
  expect(missed).toBe(0);
  expect(health.failing()).toBe(0);
});

test("a link on which a large frame is still coming in is busy, and neither lost nor let go of", async () => {
  const said: string[] = [];
  const answers: (() => void)[] = [];
  const health = createLinkHealth({
    onDead: () => undefined,
    onGone: () => void said.push("gone"),
    onLost: () => void said.push("lost"),
    onMissed: () => undefined,
    onUp: () => undefined,
    // a tenth of the usual patience, so that the test is over in a second
    quietMs: 500,
    said: () => 1_000_000,
    send: (frame) => {
      const asked = readAlive(frame);
      if (asked?.kind === "ask") answers.push(() => health.heard(arrivedFrame(asked.about)));
    },
  });
  // it is known to answer, and fast
  await Bun.sleep(300);
  answers.shift()?.();
  // the next answer waits behind a frame that takes 1.5 seconds to come in
  health.check();
  const coming = setInterval(() => health.busy(), 50);
  await Bun.sleep(1500);
  clearInterval(coming);
  expect(said).toEqual([]);
  expect(health.lost()).toBe(false);
  answers.at(-1)?.();
  // and that answer says nothing of how long a small frame takes
  expect(health.arrives()).toBeLessThan(200);
  health.close();
});
