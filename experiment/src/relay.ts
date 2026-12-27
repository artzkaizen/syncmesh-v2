import { startRelay } from "@syncmesh/relay";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What the process that is the relay is started with: this, its port and where it keeps its log. */
const IS_RELAY = "--relay";
/** How long a relay that starts again is gone. */
const DOWN_MS = 3000;

/** A relay in a process of its own. */
export interface OwnRelay {
  readonly url: string;
  readonly port: string;
  readonly stop: () => void;
  /** Stops it where it stands: its sockets stay open, and nothing on them is answered. */
  readonly freeze: () => void;
  /** Ends it, and starts it again a moment later: with what it held, or with nothing. */
  readonly restart: (keeps: boolean) => Promise<void>;
}

const emptyDirectory = (): string => mkdtempSync(join(tmpdir(), "relay-"));

/** Starts a relay in a process of its own, as it is one: the devices of a run are not to wait for it. */
export const startOwnRelay = async (): Promise<OwnRelay> => {
  const directories = [emptyDirectory()];
  const start = async (port: string, directory: string) => {
    const child = Bun.spawn(["bun", import.meta.path, IS_RELAY, port, directory], {
      stderr: "ignore",
      stdout: "pipe",
    });
    const { value } = await child.stdout.getReader().read();
    return { child, port: new TextDecoder().decode(value).trim() };
  };
  let running = await start("0", directories[0] ?? "");
  const { port } = running;
  return {
    restart: async (keeps) => {
      running.child.kill();
      await running.child.exited;
      await Bun.sleep(DOWN_MS);
      if (!keeps) directories.push(emptyDirectory());
      running = await start(port, directories.at(-1) ?? "");
    },
    freeze: () => running.child.kill("SIGSTOP"),
    stop: () => {
      // one that is frozen hears no other signal
      running.child.kill("SIGCONT");
      running.child.kill();
      for (const each of directories) rmSync(each, { force: true, recursive: true });
    },
    port,
    url: `ws://localhost:${port}/venue`,
  };
};

if (import.meta.main && Bun.argv.includes(IS_RELAY)) {
  const [asked, dataDir] = Bun.argv.slice(-2);
  process.on("SIGTERM", () => process.exit(0));
  const { port } = await startRelay(Number(asked), { dataDir: dataDir ?? emptyDirectory() });
  console.log(port);
  // whoever started it was stopped, and nobody is left to stop this one
  const parent = process.ppid;
  setInterval(() => process.ppid !== parent && process.exit(0), 1000);
}
