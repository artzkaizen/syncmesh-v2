import { describe, expect, test } from "bun:test";

import { runChaos } from "./run-chaos.js";

/**
 * One small seeded run per schedule switch (gap audit №11, №12), each asserting the thing its
 * switch exists to exercise actually happened — a grant minted mid-run, a blob read back, a
 * retention refusal recorded — and not only that the run came back green.
 *
 * The radio draws from its own stream. A historical seed can now exercise a different
 * schedule, so the retention cases check which device slept and how it recovered.
 */

const small = (seed: number, ...flags: string[]) => [
  "--seed",
  `${seed}`,
  "--devices",
  "4",
  "--ticks",
  "8",
  ...flags,
];

describe("--grants fault", () => {
  test("a device granted mid-run by the issuer is admitted everywhere, and its writes with it", async () => {
    const { code, out, entries } = await runChaos(small(8, "--grants", "fault"));
    const granted = entries.flatMap((entry) => (entry.kind === "granted" ? [entry.device] : []));
    expect(granted).toEqual(["b"]);
    // the late device wrote after its grant, and every replica holds what it wrote
    expect(entries.some((entry) => entry.kind === "authored" && entry.device === "b")).toBe(true);
    expect(out).toContain("converged");
    expect(out).toContain("0 violation(s); digests agree");
    expect(code).toBe(0);
  }, 60_000);

  /**
   * `--seed 1 --devices 4 --ticks 8 --grants fault` diverged on four causes, each with its own
   * deterministic replay: a neighbour's hello replacing a session (`ble` `link.test.ts`), a session
   * answering a fresh one with no hello of its own (`transport` `session.test.ts`), a peer turned
   * away for its backoff never dialled again (`ble` `sighting.test.ts`), and a device granted
   * mid-run refused by every neighbour that could have learned its grant only from it (`transport`
   * `upgrade.test.ts`).
   */
  test("seed 1: a device granted mid-run links over the radio its neighbours refused it on", async () => {
    const { code } = await runChaos(small(1, "--grants", "fault"));
    expect(code).toBe(0);
  }, 60_000);
});

describe("--blobs", () => {
  test("every referenced blob reads back byte-identical wherever a medium carries bytes", async () => {
    // With radio loss on its own random stream, the first eight ticks only try
    // puts on Bluetooth. Continue the same schedule until both relay devices put.
    const { code, out, entries } = await runChaos([
      "--seed",
      "5",
      "--devices",
      "4",
      "--ticks",
      "16",
      "--blobs",
    ]);
    const puts = entries.flatMap((entry) =>
      entry.kind === "blob" && entry.op === "put" && entry.outcome === "ok" ? [entry.hash] : [],
    );
    expect(puts.length).toBeGreaterThan(0);
    for (const hash of puts) {
      const reads = entries.flatMap((entry) =>
        entry.kind === "blob" && entry.op === "read" && entry.hash === hash
          ? [`${entry.device} ${entry.outcome}`]
          : [],
      );
      expect(new Set(reads)).toEqual(
        new Set(["a ok", "b ok", "c NoSuchCapability", "d NoSuchCapability"]),
      );
    }
    expect(out).toContain("0 failed read(s)");
    expect(code).toBe(0);
  }, 60_000);

  /**
   * `--seed 6 --devices 4 --ticks 8 --blobs` once failed two reads with `BlobTimeout`: a blob put
   * before the relay link was up was acknowledged and never uploaded. An upload that cannot leave
   * is now kept and sent on the next seat (`relay` `blob-channel.test.ts`).
   */
  test("seed 6: a blob put before the relay is up reaches every device that can read bytes", async () => {
    const { code } = await runChaos(small(6, "--blobs"));
    expect(code).toBe(0);
  }, 60_000);
});

/**
 * Wall-clock bound: the relay keeps events 400 ms, so whether the sleeper is refused depends on
 * how fast the rest of the run goes. Passes alone; under `vp run -r test`'s parallel load it
 * misses the refusal (measured 2026-11-07). So it runs where nothing shares the CPU: the nightly
 * job sets `SYNCMESH_CHAOS_TIMING=1`.
 */
describe.if(process.env.SYNCMESH_CHAOS_TIMING === "1")("--retention", () => {
  /**
   * Seed 10's sleeper, `d`, is relay-only: it is dark from the first tick to heal, so the room
   * swept past it whatever the machine's speed, and it has no radio to catch up from first. Seed
   * 11's sleeper has no relay, so its refusal came from a device the schedule happened to take off
   * the relay; since the schedule knocks a device whose relay comes back (gaps U51), that device
   * re-joins before the floor passes it and nothing is refused.
   */
  test("a device below the relay's floor is refused as a value, and the invariant still holds", async () => {
    const { code, out, entries } = await runChaos(small(10, "--retention"));
    const sleeper = entries.flatMap((entry) =>
      entry.kind === "note" && entry.text.startsWith("sleeper: ") ? [entry.text.slice(9)] : [],
    );
    expect(sleeper).toEqual(["d"]);
    const refusals = entries.filter((entry) => entry.kind === "refused");
    expect(refusals.some((entry) => entry.kind === "refused" && entry.device === "d")).toBe(true);
    expect(refusals.every((entry) => entry.kind === "refused" && entry.code === "retention")).toBe(
      true,
    );
    // A refused relay-only sleeper can still hand over everything it wrote
    // while away. In this schedule d wrote four times before the refusal.
    const writes = entries.flatMap((e) => (e.kind === "authored" && e.device === "d" ? [e] : []));
    expect(writes.length).toBeGreaterThan(0);
    const others = entries.flatMap((e) => (e.kind === "snapshot" && e.device !== "d" ? [e] : []));
    expect(others).toHaveLength(3);
    for (const write of writes)
      for (const reader of others)
        expect(reader.cursors[write.author.slice(0, 8)] ?? 0).toBeGreaterThanOrEqual(write.seqNum);
    // Compaction removed events that still count as held.
    expect(entries.some((entry) => entry.kind === "compacted" && entry.removed > 0)).toBe(true);
    expect(out).toMatch(/[1-9]\d* held by floor or adopted state/);
    expect(out).toContain("0 violation(s); digests agree");
    expect(code).toBe(0);
  }, 60_000);

  // Seed 1 now puts c on Bluetooth alone, asleep until every neighbour has
  // trimmed history. Provisional rows can agree while every missing position
  // still needs consent. The ordinary durability check must flag each gap.
  test("seed 1: a nearby snapshot alone never retires missing history", async () => {
    const { code, out, entries } = await runChaos(small(1, "--retention"));
    const pending = entries.filter(
      (e) => e.kind === "below" && e.device === "c" && e.reason === "unvouched",
    );
    expect(pending.length).toBeGreaterThan(0);
    expect(entries.some((e) => e.kind === "above" && e.device === "c")).toBe(false);
    const missed = entries.flatMap((e) =>
      e.kind === "authored" && e.device !== "c" ? [e.eventId] : [],
    );
    const violations = entries.filter((e) => e.kind === "violation");
    expect(missed).toHaveLength(7);
    expect(violations).toHaveLength(missed.length);
    for (const id of missed)
      expect(
        violations.some((e) => e.check === "held" && e.device === "c" && e.detail.includes(id)),
      ).toBe(true);
    expect(out).toContain("digests agree");
    expect(code).toBe(1);
  }, 60_000);

  test("seed 1: explicit approval of the offered positions closes the same gaps", async () => {
    const { code, out, entries } = await runChaos(small(1, "--retention", "--accept-offer"));
    expect(
      entries.some((e) => e.kind === "below" && e.device === "c" && e.reason === "unvouched"),
    ).toBe(true);
    expect(entries.some((e) => e.kind === "above" && e.device === "c")).toBe(true);
    expect(out).toContain("0 violation(s); digests agree");
    expect(code).toBe(0);
  }, 60_000);
});
