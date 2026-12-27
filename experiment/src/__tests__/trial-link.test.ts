import { expect, test } from "bun:test";

import { readTrialLink, trialLink, type PhoneTrial } from "../trial-link.js";

const trial: PhoneTrial = {
  about: "relay silent measured 3",
  aheadMs: -1234,
  beginsAt: 1_798_000_000_000,
  everyMs: 500,
  name: "p01",
  ranking: "measured",
  relay: "ws://10.0.2.2:7001/venue",
  writeMs: 28_000,
};

test("a phone reads from its link what the computer wrote into it", () => {
  expect(readTrialLink(trialLink(trial))).toEqual(trial);
  expect(readTrialLink(trialLink({ ...trial, relay: undefined }))?.relay).toBeUndefined();
});

test("an app opened another way, or with a link that lacks something, runs no trial", () => {
  expect(readTrialLink(null)).toBeUndefined();
  expect(readTrialLink("syncmesh-radio-bench://")).toBeUndefined();
  expect(
    readTrialLink(trialLink(trial).replace("ranking=measured", "ranking=best")),
  ).toBeUndefined();
  expect(readTrialLink(trialLink(trial).replace("everyMs=500", "everyMs=0"))).toBeUndefined();
  expect(readTrialLink(trialLink(trial).replace(/&beginsAt=\d+/, ""))).toBeUndefined();
});
