import { describe, expect, test } from "bun:test";

import { twoPhones } from "./two-phones.js";

const MB = 1_000_000;
/** What each medium says, and what it carries. */
const slow = { said: 2 * MB, real: 16 * MB };
const fast = { said: 20 * MB, real: 80 * MB };

describe("a file under way between two phones, and the links change under it", () => {
  test.concurrent("a better link turns up: it goes on there, and no byte is sent twice", async () => {
    const phones = await twoPhones(8 * MB);
    const first = await phones.link("lan", slow);
    await phones.reached(0.2);
    const before = first.moved();
    const better = await phones.link("wifi", fast);
    await phones.here();
    // what was asked for already still comes over the first, and the rest does not
    expect(first.moved() - before).toBeLessThan(3 * MB);
    expect(better.moved()).toBeGreaterThan(3 * MB);
    expect(first.moved() + better.moved()).toBeLessThan(8.6 * MB);
    await phones.close();
  });

  test.concurrent("a better link turns up that says it is slow: it is tried, and used", async () => {
    const phones = await twoPhones(8 * MB);
    await phones.link("lan", slow);
    const better = await phones.link("unknown", { said: MB, real: 160 * MB });
    await phones.here();
    expect(better.moved()).toBeGreaterThan(4 * MB);
    await phones.close();
  });

  test.concurrent("the link dies and says nothing: the other one takes over", async () => {
    const phones = await twoPhones(8 * MB);
    await phones.link("lan", slow);
    const wifi = await phones.link("wifi", fast);
    await phones.reached(0.3);
    wifi.cut();
    // at the slower link's speed the rest is under three seconds
    expect(await phones.note("n2")).toBeLessThan(3000);
    expect(await phones.here()).toBeLessThan(10_000);
    await phones.close();
  });
});
