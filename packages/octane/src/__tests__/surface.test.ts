import { Glob } from "bun";
import { expect, test } from "bun:test";
import { basename, join } from "node:path";

const OWN = join(import.meta.dir, "..");
const REACT = join(OWN, "../../react/src");

/** Every source file of a package by name, without its tests. */
const sources = async (directory: string) => {
  const held = new Map<string, string>();
  for await (const file of new Glob("*.ts").scan({ cwd: directory, absolute: true }))
    held.set(basename(file), await Bun.file(file).text());
  return held;
};

/** A file of `@syncmesh/react` as this package holds it. */
const ported = (source: string): string =>
  source
    .replaceAll('from "react"', 'from "octane"')
    .replaceAll("ReactNode", "OctaneNode")
    // an Octane context is its own provider
    .replaceAll("FilesContext.Provider", "FilesContext")
    .replaceAll(/\bReact\b/g, "Octane");

test("the source is @syncmesh/react's, with react swapped for octane", async () => {
  const [react, octane] = await Promise.all([sources(REACT), sources(OWN)]);
  expect([...octane.keys()].sort()).toEqual([...react.keys()].sort());
  for (const [name, source] of react) expect(octane.get(name)).toBe(ported(source));
});
