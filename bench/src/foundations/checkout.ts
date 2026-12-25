import assert from "node:assert/strict";

// Source runs and the packaged CI run must both exercise this worktree.
const root = new URL("../../../", import.meta.url);
for (const name of [
  "client/internal",
  "drizzle",
  "engine",
  "kernel",
  "schema",
  "temporal",
  "transports",
  "relay",
  "storage",
  "wire",
  "postgres",
  "sqlite-bun",
]) {
  const resolved = import.meta.resolve("@syncmesh/" + name);
  const family = name === "postgres" || name === "sqlite-bun" ? "adapters" : "packages";
  const expected = new URL(family + "/" + name.split("/")[0] + "/", root);
  assert(resolved.startsWith(expected.href), "Unexpected Syncmesh checkout: " + resolved);
}
