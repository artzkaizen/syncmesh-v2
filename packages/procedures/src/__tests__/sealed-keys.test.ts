import type { PartitionKey } from "@syncmesh/kernel";

import { createLogger } from "@syncmesh/engine";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { expect, test } from "bun:test";

import { openSealedKeys } from "../keys/sealed-keys.js";
import { makeSecret, readSecret, replaceSecret } from "../keys/secret.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- partitions in their documented kind:id form */
const REPORT = "embargo:cve" as PartitionKey;
const PLAIN = "workspace:acme" as PartitionKey;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

const read = (secret: string) => {
  const held = readSecret(secret);
  if (held === undefined) throw new Error("the test's own secret cannot be read");
  return held;
};

test("a content key is made again from the secret, and the database holds none of them", async () => {
  const driver = bunSqliteDriver(":memory:");
  const { secret, words } = makeSecret();
  const open = (given: string) =>
    openSealedKeys({
      kinds: new Set(["embargo"]),
      sealing: read(given).sealing,
      driver,
      self: read(given).signing.peerId,
      log: createLogger(() => undefined),
    });
  const device = read(makeSecret().secret).signing.peerId;

  const first = await open(secret);
  expect(first?.wrap(device, [REPORT, PLAIN]).map((each) => each.partition)).toEqual([REPORT]);
  expect(first?.rotate(REPORT)).toBe(2);
  // the server's own node is handed none
  expect(first?.wrap(read(secret).signing.peerId, [REPORT])).toEqual([]);
  await Bun.sleep(5);
  const again = await open(secret);
  expect(again?.held()).toEqual(first?.held() ?? []);
  const tables = await driver.all("SELECT name FROM sqlite_master WHERE type = 'table'");
  const held = await Promise.all(tables.map(([name]) => driver.all(`SELECT * FROM "${name}"`)));
  const stored = JSON.stringify(held);
  expect(stored).toContain("embargo:cve");
  for (const { key } of again?.held() ?? [])
    expect(stored).not.toContain(Buffer.from(key).toString("hex"));

  const now = Temporal.Now.instant();
  const overlap = Temporal.Duration.from({ hours: 24 });
  const replaced = await open(replaceSecret(secret, words, { now, overlap }).unwrap());
  expect(replaced?.held()).toEqual(first?.held() ?? []);
  expect(replaced?.stale()).toEqual([]);
  // after a theft what was written stays readable, and what is written next has another key
  const stolen = await open(replaceSecret(secret, words, { now, overlap, stolen: true }).unwrap());
  expect(stolen?.held()).toEqual(first?.held() ?? []);
  expect(stolen?.stale()).toEqual([REPORT]);
  expect(stolen?.rotate(REPORT)).toBe(3);
  expect(stolen?.stale()).toEqual([]);
});

test("a schema with nothing sealed has no keys to keep", async () => {
  const { sealing, signing } = read(makeSecret().secret);
  const log = createLogger(() => undefined);
  const given = { kinds: new Set<string>(), sealing, driver: undefined, self: signing.peerId, log };
  expect(await openSealedKeys(given)).toBeUndefined();
});
