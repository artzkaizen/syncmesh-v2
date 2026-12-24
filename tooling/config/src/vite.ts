import { defineConfig } from "vite-plus";

type Platform = "neutral" | "node" | "browser";

const tasks = (testEnv: readonly string[]) => ({
  build: {
    command: "vp pack",
    dependsOn: [{ task: "build", from: "dependencies" as const }],
    output: ["dist/**"],
  },
  typecheck: {
    command: "tsc -p tsconfig.json",
    dependsOn: [{ task: "build", from: "dependencies" as const }],
  },
  test: {
    // bun's own five seconds are too few on a shared runner, where a case that signs hundreds of
    // writes or opens a Postgres takes four times what it does here; one that hangs still ends
    command: "bun test --timeout 30000",
    dependsOn: [{ task: "build", from: "dependencies" as const }],
    env: [...testEnv],
  },
});

export interface PresetOptions {
  /** Extra entries beside `src/index.ts`, one per subpath export (e.g. `src/driver-tests/index.ts`). */
  readonly entries?: readonly string[];
  /**
   * Variables the test task may read, such as a server URL. Vite Task passes none it is not
   * told about, and each one is part of the cache key, so a run against a server is never
   * replayed for a run without one.
   */
  readonly testEnv?: readonly string[];
}

const RESULT = "@syncmesh/result";

/**
 * Has built types name errors through `@syncmesh/result`, which every package depends on, and not
 * through the library behind it, which only that package does. A name an app's own compiler cannot
 * resolve is no error there: each error just loses its `message` and its `_tag`.
 */
const resultTypes = {
  name: "syncmesh:result-types",
  generateBundle(
    _options: { readonly dir?: string },
    bundle: Record<string, { code?: string }>,
  ): void {
    if (process.cwd().endsWith("packages/result")) return;
    for (const [file, chunk] of Object.entries(bundle))
      if (file.endsWith(".d.ts") && chunk.code !== undefined)
        chunk.code = chunk.code.replaceAll('import("better-result")', `import("${RESULT}")`);
  },
};

const preset = (platform: Platform, options: PresetOptions = {}) =>
  defineConfig({
    pack: {
      entry: ["src/index.ts", ...(options.entries ?? [])],
      format: ["esm"],
      platform,
      dts: true,
      clean: true,
      fixedExtension: false,
      deps: { neverBundle: [/^(bun|node|cloudflare):/] },
      plugins: [resultTypes],
    },
    run: { tasks: tasks(options.testEnv ?? []) },
  });

/** Vite+ preset for a runtime-neutral library in `packages/*`. */
export const library = (options?: PresetOptions) => preset("neutral", options);

/** Vite+ preset for a runtime adapter in `adapters/*`, built for one platform. */
export const adapter = (platform: Exclude<Platform, "neutral">, options?: PresetOptions) =>
  preset(platform, options);
