import { SQL } from "bun";
import { expect } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The server, for real: a fresh Postgres database migrated by drizzle-kit, and the server
 * started as its own process over it, as a deploy would.
 */
export const root = Bun.env.NOTES_TEST_PG_URL ?? "";

export const until = async (holds: () => boolean | Promise<boolean>, ms = 15_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await Promise.resolve(holds()).catch(() => false)) return true;
    await Bun.sleep(40);
  }
  return false;
};

export async function startServer(port: number, options: { readonly address?: string } = {}) {
  const base = `http://localhost:${String(port)}`;
  const database = `notes_test_${Date.now().toString(36)}_${String(port)}`;
  // where the server runs: an empty directory, so anything it wrote beside itself is seen
  const workdir = mkdtempSync(join(tmpdir(), "notes-server-"));
  const appDir = join(import.meta.dir, "../..");
  const admin = new SQL(root);
  await admin.unsafe(`CREATE DATABASE "${database}"`);
  await admin.close();
  const url = new URL(root);
  url.pathname = `/${database}`;
  const environment = (at: number, internal?: string) => ({
    ...Bun.env,
    DATABASE_URL: url.toString(),
    BETTER_AUTH_URL: `http://localhost:${String(at)}`,
    BETTER_AUTH_SECRET: "a".repeat(64),
    // no key for syncmesh: outside production the server makes one and keeps it in this database
    WEB_DIR: join(appDir, "dist"),
    PORT: String(at),
    ...(internal !== undefined && { INTERNAL_URL: internal }),
  });
  // the app's own migrations, as a deploy runs them
  const migrated = Bun.spawnSync(["bunx", "--bun", "drizzle-kit", "migrate"], {
    cwd: appDir,
    env: environment(port),
  });
  expect(migrated.exitCode).toBe(0);
  const entry = join(appDir, "src/server/index.ts");
  const children: Bun.Subprocess[] = [];
  /** Starts one process of the server on its own port, and waits until it answers. */
  const run = async (at: number, internal?: string) => {
    const child = Bun.spawn(["bun", "--conditions=@syncmesh/source", entry], {
      cwd: workdir,
      env: environment(at, internal),
      stdout: "ignore",
      stderr: "inherit",
    });
    children.push(child);
    const own = `http://localhost:${String(at)}`;
    expect(await until(async () => (await fetch(`${own}/api/auth/ok`)).ok)).toBe(true);
    return { base: own, child };
  };
  const first = await run(port, options.address);
  const pg = new SQL(url.toString());
  return {
    base,
    port,
    first,
    /** Another process of the same server, on the same database. */
    run,
    /** The app's own database, read directly: what any other service would see. */
    pg,
    /** Every file the server has written where it runs: none, since Postgres is its only store. */
    written: (): readonly string[] => readdirSync(workdir, { recursive: true }).map(String),
    stop: async () => {
      await pg.close();
      for (const child of children) {
        child.kill("SIGTERM");
        await child.exited;
      }
      const dropper = new SQL(root);
      await dropper.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await dropper.close();
      rmSync(workdir, { recursive: true, force: true });
    },
  };
}
