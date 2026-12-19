import { expect, test } from "bun:test";
import { join } from "node:path";

test("the protected queue shows only dispatch jobs and clears on membership loss", async () => {
  const example = Bun.spawn(
    [
      process.execPath,
      "--conditions=@syncmesh/source",
      join(import.meta.dir, "..", "workspace.ts"),
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 4000 },
  );
  const [out, err, code] = await Promise.all([
    new Response(example.stdout).text(),
    new Response(example.stderr).text(),
    example.exited,
  ]);
  expect(code, err).toBe(0);
  expect(out.trim().split("\n")).toEqual([
    "dispatch Pack order",
    "dispatch Ship order",
    "Locked (access). Screen cleared.",
    "Membership denied on refresh. Signed grant still verifies.",
  ]);
});
