import { describe, expect, test } from "bun:test";

import { runChaos } from "./run-chaos.js";

/**
 * One small seeded run per schedule switch (gap audit №11, №12), each asserting the thing its
 * switch exists to exercise actually happened — a grant minted mid-run, a blob read back, a
 * retention refusal recorded — and not only that the run came back green.
 *
 * The seeds named after a bug are runs the switch once made fail on a real bug outside this
 * package; each bug has its own deterministic replay where it was fixed, and these say the seed
 * that found it passes on this build.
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
    // compaction ran and removed events, and the devices that removed them still count as holding them
    expect(entries.some((entry) => entry.kind === "compacted" && entry.removed > 0)).toBe(true);
    expect(out).toMatch(/[1-9]\d* held by floor or adopted state/);
    expect(out).toContain("0 violation(s); digests agree");
    expect(code).toBe(0);
  }, 60_000);

  /**
   * `--seed 1 --devices 4 --ticks 8 --retention` once left a relay-only device's writes absent
   * everywhere else: the refusal closed the socket, so nothing it wrote while away ever reached
   * the room. The room now takes what a refused device hands over before it hangs up, and a write
   * made while it waits for state dials once more to hand it over (`relay` `retention.test.ts`,
   * `crates/syncmesh-client/tests/relay_link.rs`).
   */
  test("seed 1: a refused relay-only device's own writes reach everyone else", async () => {
    const { code } = await runChaos(small(1, "--retention"));
    expect(code).toBe(0);
  }, 60_000);
});
