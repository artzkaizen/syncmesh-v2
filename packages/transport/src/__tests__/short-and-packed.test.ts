import type { PeerId, SeqNum } from "@syncmesh/kernel";

import { encodeCbor } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import { deflateSync } from "fflate";

import { KIND } from "../frame-parts.js";
import { decodeFrame, grantFrame } from "../frame.js";
import { movedFrame } from "../moved.js";
import { packedGrants, unpackedGrants } from "../packed.js";
import { createShortNames, shortName } from "../short-names.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- test fixtures */
const ADA = "a1".repeat(32) as PeerId;
const BOB = "b2".repeat(32) as PeerId;
/** Begins as Ada does. */
const EVE = `${"a1".repeat(6)}${"e5".repeat(26)}` as PeerId;
const seq = (n: number) => n as SeqNum;

const namesOf = (held: readonly PeerId[], heard: readonly PeerId[] = []) =>
  createShortNames(
    { all: () => held.map((device) => ({ device })) as never },
    { peerId: BOB, coverage: () => ({ synced: new Map() }) as never },
    () => heard,
  );
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

describe("who a position is of, said shortly", () => {
  const moved = new Map([[ADA, seq(7)]]);
  const above = new Map([[ADA, [seq(9)]]]);

  test("somebody both ends know goes by the start of their name, and is read in full", () => {
    const whole = movedFrame(moved, above, "all");
    const short = movedFrame(moved, above, "all", () => true);
    expect(whole.length - short.length).toBe(2 * 27);
    expect(decodeFrame(short, namesOf([ADA])).unwrap()).toEqual(decodeFrame(whole).unwrap());
    // a peer that was only ever named on this link is known by that
    expect(decodeFrame(short, namesOf([], [ADA])).unwrap()).toMatchObject({ cursors: moved });
  });

  test("one this device never heard of, or that two begin with, is left out and said to be", () => {
    const short = movedFrame(new Map([...moved, [BOB, seq(3)]]), new Map(), undefined, () => true);
    for (const held of [[], [ADA, EVE]])
      expect(decodeFrame(short, namesOf(held)).unwrap()).toMatchObject({
        cursors: new Map([[BOB, seq(3)]]),
        unknown: true,
      });
  });

  test("whom it asks for is said the same way", () => {
    const asks = new Set([ADA, BOB]);
    const short = movedFrame(new Map(), undefined, asks, () => true);
    expect(decodeFrame(short, namesOf([ADA])).unwrap()).toEqual({
      kind: "moved",
      cursors: new Map(),
      asks,
    });
    expect(decodeFrame(short, namesOf([])).unwrap()).toMatchObject({
      asks: new Set([BOB]),
      unknown: true,
    });
  });

  test("somebody learned of later is known then", () => {
    const held: PeerId[] = [];
    const full = namesOf(held);
    expect(full(shortName(ADA))).toBeUndefined();
    held.push(ADA);
    expect(full(shortName(ADA))).toBe(ADA);
  });
});

describe("access records that go together", () => {
  const records = Array.from({ length: 40 }, (_, at) =>
    encodeCbor([at, "organization:acme", "member", crypto.getRandomValues(new Uint8Array(64))]),
  );
  const opened = (frames: readonly Uint8Array[]) =>
    frames.flatMap((frame) => unpackedGrants(frame) ?? [frame]);

  test("arrive as they were, in fewer bytes", () => {
    const frames = packedGrants(records, grantFrame);
    expect(frames).toHaveLength(3);
    expect(opened(frames).map((each) => [...each])).toEqual(records.map((each) => [...each]));
    const size = (all: readonly Uint8Array[]) => all.reduce((sum, each) => sum + each.length, 0);
    expect(size(frames)).toBeLessThan(0.85 * size(records));
  });

  test("one alone is the frame it always was", () => {
    const [only] = packedGrants(records.slice(0, 1), grantFrame);
    expect(only).toEqual(grantFrame(records[0] ?? new Uint8Array()));
    expect(only && unpackedGrants(only)).toBeUndefined();
  });

  test("what is no such thing, or claims to be larger than any, holds nothing", () => {
    const zeros = deflateSync(new Uint8Array(4_000_000));
    for (const [length, packed] of [
      [4_000_000, zeros],
      [1000, zeros],
      [10, new Uint8Array([1, 2, 3])],
      [-1, zeros],
    ] as const)
      expect(unpackedGrants(encodeCbor([KIND.grant, length, packed]))).toEqual([]);
  });
});
