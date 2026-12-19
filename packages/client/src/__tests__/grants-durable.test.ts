import { parsePartitionKey } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { ladder, partition, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueGrant } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMesh } from "../mesh.js";
import { sqlite } from "../options.js";

const org = partition("org", { roles: ladder("member") });
const schema = () =>
  syncSchema({
    tables: {
      notes: {
        columns: { id: t.text().primaryKey(), body: t.text() },
        partition: org,
        allow: ({ role }) => ({ $default: role("member") }),
      },
    },
  });

const ISSUER = createIdentity(seed(1)).unwrap();
const DEVICE = createIdentity(seed(90)).unwrap();
const PEER = createIdentity(seed(160)).unwrap();
const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const ACME = parsePartitionKey("org:acme").unwrap();

const mint = (device: typeof PEER, validFor: Temporal.Duration, now = T0) =>
  issueGrant(ISSUER, {
    account: "acct_a",
    device: device.peerId,
    role: "member",
    partitions: [ACME],
    validFor,
    now,
  });

const open = (dataDir: string, now = T0) =>
  createMesh({
    schema: schema(),
    identity: DEVICE,
    now: () => now,
    storage: sqlite({ dir: dataDir }),
    trust: { issuer: ISSUER.peerId },
  });

const HOUR = Temporal.Duration.from({ hours: 1 });

describe("grants survive a restart", () => {
  test("a peer met before a reboot is still known after it", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "syncmesh-grants-"));
    try {
      const first = (await open(dataDir)).unwrap();
      first.grants.register(mint(PEER, HOUR)).unwrap();
      expect(first.grants.get(PEER.peerId)?.account).toBe("acct_a");
      await first.stop();

      // a fresh process over the same file: without this the peer is an unknown author and
      // everything it wrote quarantines on NoGrant until it happens to reconnect and re-send
      const second = (await open(dataDir)).unwrap();
      expect(second.grants.get(PEER.peerId)?.account).toBe("acct_a");
      expect(second.grants.allWires()).toHaveLength(1);
      await second.stop();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("a re-issued grant replaces the stored one rather than joining it", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "syncmesh-grants-"));
    try {
      const first = (await open(dataDir)).unwrap();
      first.grants.register(mint(PEER, HOUR)).unwrap();
      first.grants.register(mint(PEER, HOUR, T0.add({ minutes: 5 }))).unwrap();
      await first.stop();

      const second = (await open(dataDir)).unwrap();
      expect(second.grants.allWires()).toHaveLength(1);
      expect(second.grants.get(PEER.peerId)?.issuedAt).toEqual(T0.add({ minutes: 5 }));
      await second.stop();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("a grant that ended while the device was off comes back as ended, never as live", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "syncmesh-grants-"));
    try {
      const first = (await open(dataDir)).unwrap();
      first.grants.register(mint(PEER, Temporal.Duration.from({ minutes: 10 }))).unwrap();
      await first.stop();

      // an hour later the grant has ended. It goes back through `register` like anything off the
      // wire and is held as ended: nothing that asks what the device may do now sees it, and a
      // write made before it ended is still judged by it, on this boot and the next
      const later = T0.add({ hours: 1 });
      const second = (await open(dataDir, later)).unwrap();
      expect(second.grants.get(PEER.peerId)).toBeUndefined();
      expect(second.grants.latest(PEER.peerId)?.expiresAt).toEqual(T0.add({ minutes: 10 }));
      await second.stop();

      const third = (await open(dataDir, later)).unwrap();
      expect(third.grants.get(PEER.peerId)).toBeUndefined();
      expect(third.grants.allWires()).toHaveLength(1);
      await third.stop();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("a locally revoked grant does not come back on the next boot", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "syncmesh-grants-"));
    try {
      const first = (await open(dataDir)).unwrap();
      first.grants.register(mint(PEER, HOUR)).unwrap();
      first.grants.revoke(PEER.peerId);
      await first.stop();

      const second = (await open(dataDir)).unwrap();
      expect(second.grants.get(PEER.peerId)).toBeUndefined();
      await second.stop();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
