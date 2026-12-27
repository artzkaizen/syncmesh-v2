/**
 * A one-copy server as a process of its own, for the crash trial (plan/api-redesign.md, 15.1,
 * trial T6; `__tests__/crash.test.ts`): the harness's server over the Postgres database at
 * `CRASH_DATABASE`, listening on `CRASH_PORT`, believing grants from `CRASH_ISSUER`. It prints
 * `ready` once it listens and runs until it is killed, which is the point of it.
 */
import type { PeerId } from "@syncmesh/kernel";

import { panic } from "@syncmesh/result";

import { startOneCopyServer } from "./server.js";

const need = (name: string): string => {
  const value = Bun.env[name] ?? "";
  return value === "" ? panic(`the crash trial's server needs ${name}`) : value;
};

await startOneCopyServer({
  dir: need("CRASH_DIR"),
  topology: "postgres",
  // SAFETY: the trial passes the peer id of the key its devices' grants are signed with
  issuer: need("CRASH_ISSUER") as PeerId,
  database: need("CRASH_DATABASE"),
  port: Number(need("CRASH_PORT")),
  keepaliveMs: 1000,
});
const out = Bun.stdout.writer();
void out.write("ready\n");
void out.flush();
