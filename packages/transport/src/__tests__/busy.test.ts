import { describe, expect, jest, test } from "bun:test";

import type { CursorsFrame } from "../frame.js";

import { createOffered } from "../offered.js";
import { peer, write } from "./fixtures.js";

describe("what is under way while a link is at work", () => {
  test("is not sent again, and is once the link is silent", async () => {
    const ada = peer(40, "acct_a");
    const event = (await write(ada, "n1", "a large one")).unwrap();
    jest.useFakeTimers();
    let again = 0;
    const offered = createOffered(() => (again += 1));
    // SAFETY: a fixture; who stands where is no part of this
    offered.heard({
      cursors: new Map(),
      from: ada.identity.peerId,
      kind: "cursors",
    } as CursorsFrame);
    offered.sent(event, 150_000);
    // a frame that takes six seconds over a radio, of which a part leaves every half second
    for (let ms = 0; ms < 6000; ms += 500) {
      offered.busy();
      jest.advanceTimersByTime(500);
    }
    expect(again).toBe(0);
    jest.advanceTimersByTime(2100);
    expect(again).toBe(1);
    offered.close();
    jest.useRealTimers();
  });
});
