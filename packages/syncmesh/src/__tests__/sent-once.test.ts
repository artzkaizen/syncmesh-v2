import { expect, test } from "bun:test";

import { twoPhones } from "./two-phones.js";

test("a hundred notes written at once cross a link once each, and not again at every confirmation", async () => {
  const phones = await twoPhones(1000);
  const link = await phones.link("lan", { said: 100_000_000, real: 100_000_000 });
  await phones.here();
  const before = link.moved();
  await Promise.all(Array.from({ length: 100 }, (_, i) => phones.note(`m${i}`)));
  await Bun.sleep(300);
  // sent again at each confirmation it was 1.2 MB; a note and what answers it is under a kilobyte
  expect(link.moved() - before).toBeLessThan(150_000);
  await phones.close();
});
