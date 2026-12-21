import type { LogEntry } from "@syncmesh/engine";

import { createLogger } from "@syncmesh/engine";
import { bytesToHex, createIdentity } from "@syncmesh/wire";
import { afterEach, describe, expect, test } from "bun:test";

import { SECRET_VARIABLE, resolveServerKey } from "../server-key.js";

const SEED = Uint8Array.from({ length: 32 }, (_, i) => 160 + i);
const SECRET = bytesToHex(SEED);
const expected = createIdentity(SEED).unwrap().peerId;

/** Everything a refused start says, however deep: the sentence, and every cause under it. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a thrown value is whatever was thrown
const everythingSaid = (thrown: unknown, depth = 0): string => {
  if (depth > 6 || thrown === null || thrown === undefined) return "";
  if (!(thrown instanceof Error)) return JSON.stringify(thrown) ?? "";
  const fields = JSON.stringify(Object.fromEntries(Object.entries(thrown)));
  return [thrown.message, thrown.stack ?? "", fields, everythingSaid(thrown.cause, depth + 1)].join(
    "\n",
  );
};

const env = process.env;
afterEach(() => {
  delete env[SECRET_VARIABLE];
});

describe("a server secret as an operator pastes it", () => {
  test("upper-case hex and a trailing newline are the same key", async () => {
    const entries: LogEntry[] = [];
    const log = createLogger((entry) => entries.push(entry));
    expect((await resolveServerKey({ secret: SECRET.toUpperCase(), log })).peerId).toBe(expected);
    expect((await resolveServerKey({ secret: `${SECRET}\n`, log })).peerId).toBe(expected);
    env[SECRET_VARIABLE] = `  ${SECRET.toUpperCase()}\r\n`;
    expect((await resolveServerKey({ log })).peerId).toBe(expected);
  });

  test("one that is not a key refuses the start and says nothing of its value", async () => {
    const entries: LogEntry[] = [];
    const log = createLogger((entry) => entries.push(entry));
    // 63 characters of a real key and one that is not hex: nearly the whole secret
    const nearly = `${SECRET.slice(0, 63)}g`;
    for (const secret of [nearly, SECRET.slice(0, 62), `${SECRET}00`]) {
      const thrown = await resolveServerKey({ secret, log }).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      const said = everythingSaid(thrown);
      expect(said).toContain("64 hexadecimal characters");
      expect(said).not.toContain(secret);
      expect(said).not.toContain(SECRET.slice(0, 16));
      expect(JSON.stringify(entries)).not.toContain(SECRET.slice(0, 16));
    }
  });
});
