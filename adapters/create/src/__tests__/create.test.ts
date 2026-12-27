import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";

/** The command as npm runs it, over the template made from `apps/notes` as it is now. */
const HERE = join(import.meta.dir, "../..");
let parent = "";
beforeAll(() => {
  expect(Bun.spawnSync(["bun", "scripts/template.ts"], { cwd: HERE }).exitCode).toBe(0);
  // inside this package, so the app it writes finds this workspace's installed packages
  parent = mkdtempSync(join(HERE, "written-"));
}, 60_000);
afterAll(() => rmSync(parent, { recursive: true, force: true }));

const create = (directory: string) =>
  Bun.spawnSync(["node", join(HERE, "dist/index.js"), directory], { cwd: parent });
const read = (path: string) => readFileSync(join(parent, "My Notes", path), "utf8");

test("it writes an app that builds, and that names nothing of this repository", () => {
  expect(create("My Notes").exitCode).toBe(0);
  const app = join(parent, "My Notes");
  expect(read("package.json")).toContain('"name": "my-notes"');
  for (const ours of ["workspace:", "catalog:", "@syncmesh/"])
    for (const file of ["package.json", "tsconfig.json", "vite.config.ts"])
      expect(read(file)).not.toContain(ours);
  expect(read(".gitignore")).toContain(".env");
  expect(read(".env")).toMatch(/^BETTER_AUTH_SECRET=[\da-f]{64}$/m);
  expect(readdirSync(join(app, "drizzle"))).toHaveLength(1);

  symlinkSync(join(HERE, "../../apps/notes/node_modules"), join(app, "node_modules"));
  const built = Bun.spawnSync(["node_modules/.bin/vp", "build"], { cwd: app });
  expect(built.exitCode).toBe(0);
  expect(existsSync(join(app, "dist/index.html"))).toBe(true);
}, 60_000);

test("it writes over nothing", () => {
  const again = create("My Notes");
  expect(again.exitCode).toBe(1);
  expect(again.stderr.toString()).toContain("is not empty");
});
