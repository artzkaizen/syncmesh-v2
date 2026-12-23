/**
 * Makes `template/` out of `apps/notes`: the same app without its tests and without what only this
 * repository's own checkout needs. What a new app starts from is then what is tested here.
 *
 * Run: bun scripts/template.ts
 */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HERE = join(import.meta.dir, "..");
const ROOT = join(HERE, "../..");
const APP = join(ROOT, "apps/notes");
const TO = join(HERE, "template");

interface Manifest {
  readonly version: string;
  readonly dependencies: Record<string, string>;
  readonly devDependencies: Record<string, string>;
  readonly scripts: Record<string, string>;
  readonly workspaces?: { readonly catalog: Record<string, string> };
}
interface CompilerConfig {
  readonly compilerOptions: { readonly customConditions?: readonly string[] };
  readonly include?: readonly string[];
}
const text = (path: string): string => readFileSync(join(ROOT, path), "utf8");
// SAFETY: this repository's own files, read by the script that copies them
const manifest = (path: string) => JSON.parse(text(path)) as Manifest;
// SAFETY: as above
const config = (path: string) => JSON.parse(text(path)) as CompilerConfig;
const write = (path: string, body: string): void => writeFileSync(join(TO, path), body);
const json = <T>(value: T): string => `${JSON.stringify(value, null, 2)}\n`;

rmSync(TO, { recursive: true, force: true });
mkdirSync(TO);
for (const each of ["src", "index.html", ".env.example", "drizzle.config.ts"])
  cpSync(join(APP, each), join(TO, each), {
    recursive: true,
    filter: (from) => !from.includes("__tests__"),
  });
cpSync(join(HERE, "src/readme.md"), join(TO, "README.md"));
// npm leaves a `.gitignore` out of what it packs, so it travels under another name
write("_gitignore", "node_modules\ndist\n.env\n");

/** What this repository's tests of the app use, and the app itself does not. */
const OURS = new Set(["playwright"]);
const catalog = manifest("package.json").workspaces?.catalog ?? {};
const released = (name: string, version: string): string => {
  if (version.startsWith("workspace:")) return manifest(`packages/${name}/package.json`).version;
  return version === "catalog:" ? (catalog[name] ?? "latest") : version;
};
const versions = (names: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(names)
      .filter(([name]) => !name.startsWith("@syncmesh/") && !OURS.has(name))
      .map(([name, version]) => [name, released(name, version)]),
  );
const { dependencies, devDependencies, scripts } = manifest("apps/notes/package.json");
write(
  "package.json",
  json({
    name: "app",
    version: "0.0.0",
    private: true,
    type: "module",
    scripts: { ...scripts, build: "vp build", server: "bun src/server/index.ts" },
    dependencies: versions(dependencies),
    devDependencies: versions(devDependencies),
  }),
);

const page = text("apps/notes/vite.config.ts");
write("vite.config.ts", page.replace(/\n {2}\/\/ how this workspace builds[\s\S]*$/, "\n});\n"));

const { customConditions: _ours, ...own } = config("apps/notes/tsconfig.json").compilerOptions;
write(
  "tsconfig.json",
  json({
    compilerOptions: { ...config("tooling/config/tsconfig.base.json").compilerOptions, ...own },
    include: config("apps/notes/tsconfig.json").include ?? ["src"],
  }),
);

// one migration that makes the tables as they are, and none of how this repository got there
const made = Bun.spawnSync(
  ["bun", "x", "--no-install", "drizzle-kit", "generate", "--name", "tables"],
  { cwd: TO, stderr: "inherit" },
);
if (made.exitCode !== 0) throw new Error(`drizzle-kit: ${made.stdout.toString()}`);
