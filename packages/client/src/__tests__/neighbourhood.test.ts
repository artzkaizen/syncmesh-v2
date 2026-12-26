import type { PeerId } from "@syncmesh/kernel";
import type { Transport } from "@syncmesh/transport";

import { createHub } from "@syncmesh/engine";
import { createFrameTransport } from "@syncmesh/transport";
import { describe, expect, test } from "bun:test";

import { createNeighbourhood } from "../neighbourhood.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- test fixtures */
const [ADA, BOB] = ["a1".repeat(32) as PeerId, "b2".repeat(32) as PeerId];
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

const network = (reached: ReadonlySet<PeerId>): Transport => ({
  ...createFrameTransport({ name: "wifi", open: () => undefined }),
  hears: () => reached,
  reaches: () => reached,
});

describe("what a radio is told of the others", () => {
  test("a network on which nobody answers any more is none, before its links are closed", () => {
    const silent = new Set<PeerId>();
    const silences = createHub<void>();
    const { hood, follow, stop } = createNeighbourhood(
      {
        coverage: () => ({ local: new Map(), synced: new Map() }),
        onFoldBatch: () => () => undefined,
      },
      { onSilent: silences.subscribe, silent: () => silent },
    );
    follow({ list: () => [network(new Set([ADA, BOB]))], onLinkEvent: () => () => undefined });
    let told = 0;
    hood.onLinks(() => (told += 1));

    expect(hood.networked("bluetooth")).toBe(true);
    silent.add(ADA);
    silences.emit();
    expect(hood.networked("bluetooth")).toBe(true);
    silent.add(BOB);
    silences.emit();
    expect(hood.networked("bluetooth")).toBe(false);
    expect([...hood.elsewhere("bluetooth")]).toEqual([]);
    expect(told).toBe(2);
    stop();
  });
});
