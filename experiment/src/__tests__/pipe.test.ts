import { describe, expect, test } from "bun:test";

import { createPipe } from "../pipe.js";

const FAST = 1_000_000;
const isA = (device: string): boolean => device === "a";

describe("what is done to a medium", () => {
  test("silent loses what is sent, and tells nobody", async () => {
    const pipe = createPipe(FAST, 0);
    const pass = pipe.lane("a");
    expect(await pass(10)).toBe(true);
    pipe.harm("silent", isA);
    expect(await pass(10)).toBe(false);
  });

  test("one way loses what half of them send on what was open, and a new connection works", async () => {
    const pipe = createPipe(FAST, 0);
    const [a, b] = [pipe.lane("a"), pipe.lane("b")];
    pipe.harm("oneway", isA);
    await Bun.sleep(1);
    expect(await Promise.all([a(10), b(10), pipe.lane("a")(10)])).toEqual([false, true, true]);
  });

  test("who is away neither sends nor is sent to, and is back after", async () => {
    const pipe = createPipe(FAST, 0);
    const [out, back] = [pipe.lane("a"), pipe.lane("the relay", "a")];
    pipe.away("a", true);
    expect(await Promise.all([out(10), back(10)])).toEqual([false, false]);
    expect(pipe.dial("a")).rejects.toThrow("no network");
    pipe.away("a", false);
    expect(await Promise.all([out(10), back(10)])).toEqual([true, true]);
  });

  test("a flap holds back and hands over in order, and loses nothing", async () => {
    const pipe = createPipe(FAST, 0);
    const pass = pipe.lane("a");
    const came: number[] = [];
    const began = performance.now();
    pipe.harm("flaps", isA);
    await Promise.all([1, 2, 3].map((n) => pass(n).then((there) => there && came.push(n))));
    expect(came).toEqual([1, 2, 3]);
    expect(performance.now() - began).toBeGreaterThan(2900);
  });

  test("slow is slow and stays so", async () => {
    const pipe = createPipe(FAST, 0);
    pipe.harm("slow", isA);
    const began = performance.now();
    await pipe.lane("a")(1000);
    expect(performance.now() - began).toBeGreaterThan(240);
  });
});
