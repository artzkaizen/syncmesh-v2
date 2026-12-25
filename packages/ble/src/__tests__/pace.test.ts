import { expect, test } from "bun:test";

import type { Pace } from "../pace.js";

import { createPace } from "../pace.js";

test("two radios meet quickly for something big, and rarely once it is through", async () => {
  const said: Pace[] = [];
  const pace = createPace((how) => said.push(how));
  // a note is a few packets, and changes nothing
  for (let n = 0; n < 5; n += 1) pace.packet();
  expect(said).toEqual([]);
  for (let n = 0; n < 40; n += 1) pace.packet();
  expect(said).toEqual(["high"]);
  await Bun.sleep(2100);
  expect(said).toEqual(["high", "lowPower"]);
  pace.stop();
});
