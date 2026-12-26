import { startRelay } from "@syncmesh/relay";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What the process that is the relay is started with. */
const IS_RELAY = "--relay";

/** Starts a relay in a process of its own, as it is one: the devices of a run are not to wait for it. */
export const startOwnRelay = async (): Promise<{
  readonly url: string;
  readonly stop: () => void;
}> => {
  const child = Bun.spawn(["bun", import.meta.path, IS_RELAY], {
    stderr: "ignore",
    stdout: "pipe",
  });
  const { value } = await child.stdout.getReader().read();
  const port = new TextDecoder().decode(value).trim();
  return { stop: () => child.kill(), url: `ws://localhost:${port}/venue` };
};

if (import.meta.main && Bun.argv.includes(IS_RELAY)) {
  const dataDir = mkdtempSync(join(tmpdir(), "relay-"));
  process.on("exit", () => rmSync(dataDir, { force: true, recursive: true }));
  process.on("SIGTERM", () => process.exit(0));
  const { port } = await startRelay(0, { dataDir });
  console.log(port);
  // whoever started it was stopped, and nobody is left to stop this one
  const parent = process.ppid;
  setInterval(() => process.ppid !== parent && process.exit(0), 1000);
}
