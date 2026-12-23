import { expect, test } from "bun:test";

import { healthWord } from "../health-word.js";

test("the pill says one word while there is something to say, and nothing otherwise", () => {
  expect(healthWord({ state: "up-to-date" })).toBeUndefined();
  expect(healthWord({ state: "opening" })).toBeUndefined();
  expect(healthWord({ state: "catching-up" })).toBe("Syncing…");
  expect(healthWord({ state: "offline" })).toBe("Offline");
  expect(healthWord({ state: "update-needed" })).toBe("Update the app");
  expect(healthWord({ state: "blocked" })).toBe("Needs attention");
});
