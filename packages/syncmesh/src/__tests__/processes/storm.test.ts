import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { Served, World } from "./world.js";

import { PG, createWorld, freePort, readLines, until } from "./world.js";

/**
 * Every device comes back at once, with what it wrote while no server was up: after an outage, or
 * a deploy that went wrong. The process that runs sync has to ask after its lock every few
 * seconds from the event loop all of that arrives on (D55), so a storm must not keep the loop.
 *
 * `SYNCMESH_STORM=<devices>x<writes>x<organizations>` runs another one.
 */
const [DEVICES = 0, WRITES = 0, ORGANIZATIONS = 0] = (Bun.env.SYNCMESH_STORM ?? "60x50x12")
  .split("x")
  .map(Number);
/** How many devices share a process: they check every signature they are sent, as real ones do. */
const TOGETHER = 10;

const crowd = (first: number, port: number) => {
  const given = [first, TOGETHER, WRITES, ORGANIZATIONS, port].map(String);
  const running = Bun.spawn(["bun", join(import.meta.dir, "crowd.ts"), ...given], {
    cwd: join(import.meta.dir, "../../.."),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const said: string[] = [];
  void readLines(running.stdout, (line) => void said.push(line));
  const hears = async (word: string, from = 0): Promise<string> => {
    const heard = () => said.slice(from).find((line) => line.startsWith(word));
    expect(await until(() => heard() !== undefined, 120_000)).toBe(true);
    return heard() ?? "";
  };
  return {
    joined: () => hears("joined"),
    tell: (word: "write" | "accepted", answer: string) => {
      const from = said.length;
      void running.stdin.write(`${word}\n`);
      void running.stdin.flush();
      return hears(answer, from);
    },
    stop: async () => {
      running.kill("SIGKILL");
      await running.exited;
    },
  };
};

/** The longest a process went without looking at its timers, by its own word, in milliseconds. */
const longestAway = ({ log }: Served): number =>
  Math.max(0, ...log.flatMap(({ event, fields }) => (event === "away" ? Number(fields?.ms) : [])));

const turns = (world: World): number =>
  world.processes
    .flatMap(({ log }) => log)
    .filter(({ message }) => message === "this process runs sync").length;

describe.if(PG !== "")("every device comes back at once", () => {
  test("the owner keeps its place, and everything they wrote is stored", async () => {
    const world = await createWorld();
    const crowds: ReturnType<typeof crowd>[] = [];
    try {
      for (let n = 0; n < DEVICES; n += 1)
        await world.member(`user${String(n)}`, `org${String(n % ORGANIZATIONS)}`);
      const ports = [freePort(), freePort()] as const;
      const boot = async () => [
        await world.start({ port: ports[0] }),
        await world.start({ port: ports[1] }),
      ];
      const before = await boot();
      for (let n = 0; n * TOGETHER < DEVICES; n += 1)
        crowds.push(crowd(n * TOGETHER, ports[n % 2 === 0 ? 0 : 1]));
      await Promise.all(crowds.map((each) => each.joined()));
      for (const { running } of before) {
        running.kill("SIGKILL");
        await running.exited;
      }
      await Promise.all(crowds.map((each) => each.tell("write", "written")));

      const started = turns(world);
      const back = await boot();
      const at = performance.now();
      const stored = async () => {
        const [row] = await world.sql`SELECT count(*)::int AS notes FROM notes`;
        return Number(row?.notes);
      };
      const total = crowds.length * TOGETHER * WRITES;
      expect(await until(async () => (await stored()) === total, 240_000)).toBe(true);
      const took = Math.round(performance.now() - at);
      const said = async () =>
        (await Promise.all(crowds.map((each) => each.tell("accepted", "accepted"))))
          .map((line) => Number(line.split(" ")[1]))
          .reduce((sum, each) => sum + each, 0);
      expect(await until(async () => (await said()) === total, 120_000)).toBe(true);
      const away = Math.max(...back.map(longestAway));
      process.stderr.write(
        `STORM ${String(crowds.length * TOGETHER)} devices of ${String(ORGANIZATIONS)} organizations with ${String(total)} writes: stored in ${String(took)} ms, the owner away from its timers for at most ${String(away)} ms\n`,
      );
      // one of the two took its place as they started, and nobody since
      expect(turns(world) - started).toBe(1);
      expect(away).toBeLessThan(2_000);
      expect(await world.audited()).toEqual({ refused: 0, unwatched: "members" });
    } finally {
      for (const each of crowds) await each.stop();
      await world.close();
    }
  }, 600_000);
});
