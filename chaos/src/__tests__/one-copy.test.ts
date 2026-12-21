import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * The chaos harness against a server that keeps one copy (plan/api-redesign.md, 15.1, trial T1):
 * the same schedule, faults and oracle, with the room's log answered from the server's database
 * and no room file on disk.
 */
const ROOT = join(import.meta.dir, "..", "..");

const run = async (topology: "sqlite" | "postgres", args: readonly string[]) => {
  const ran = Bun.spawn(["bun", "src/run.ts", ...args], {
    cwd: ROOT,
    env: { ...Bun.env, CHAOS_ONE_COPY: topology },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    ran.exited,
    new Response(ran.stdout).text(),
    new Response(ran.stderr).text(),
  ]);
  if (code !== 0) console.error(out, err);
  return { code, out };
};

describe("chaos against a one-copy server", () => {
  test("on SQLite: a small seeded run converges, and the room wrote no file", async () => {
    const { code, out } = await run("sqlite", ["--seed", "13", "--devices", "4", "--ticks", "8"]);
    expect(out).toContain("converged");
    expect(out).toContain("0 violation(s); digests agree");
    expect(code).toBe(0);
    const dir = join(ROOT, ".chaos/run-13-one-copy-sqlite");
    expect(existsSync(join(dir, "server.db"))).toBe(true);
    expect(existsSync(join(dir, "relay"))).toBe(false);
  }, 60_000);

  test("a Bluetooth neighbour can recover documents after the server trims history", async () => {
    const { code, out } = await run("sqlite", [
      "--seed",
      "4",
      "--ticks",
      "25",
      "--retention",
      "--docs",
      "--gated",
      "--accept-state",
    ]);
    expect(out).toContain("documents: 3 page(s)");
    expect(out).toContain("0 device/page mismatch(es)");
    expect(out).toContain("0 violation(s); digests agree");
    expect(code).toBe(0);
  }, 60_000);

  test.if((Bun.env["SYNCMESH_PG_URL"] ?? "") !== "")(
    "on Postgres: the same run converges with the log in a database of the server at SYNCMESH_PG_URL",
    async () => {
      const args = ["--seed", "13", "--devices", "4", "--ticks", "8"];
      const { code, out } = await run("postgres", args);
      expect(out).toContain("converged");
      expect(out).toContain("0 violation(s); digests agree");
      expect(code).toBe(0);
      expect(existsSync(join(ROOT, ".chaos/run-13-one-copy-postgres/relay"))).toBe(false);
    },
    60_000,
  );
});
