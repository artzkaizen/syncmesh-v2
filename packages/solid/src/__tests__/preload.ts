import { mock } from "bun:test";

/**
 * Solid's reactive build under `bun test`.
 *
 * Bun resolves `solid-js` under the `node` condition, which is Solid's server build: signals
 * there are static and effects never re-run, so a test of a live query would pass vacuously or
 * fail for the wrong reason. `bun test --conditions=browser` fixes it on the command line, but
 * the workspace runs plain `bun test` and bunfig has no key for it, so this preload swaps the two
 * entry points this package imports for the browser build — the build an app actually runs.
 * `solid-js/store` imports `solid-js` itself, so both must be the same build or the store tracks
 * through a second, inert runtime.
 */
const browser = (path: string) => Bun.resolveSync(path, import.meta.dir);
const solid = await import(browser("solid-js/dist/solid.js"));
void mock.module("solid-js", () => solid);
const store = await import(browser("solid-js/store/dist/store.js"));
void mock.module("solid-js/store", () => store);
