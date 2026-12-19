import "./checkout.js";
import type { Identity } from "@syncmesh/wire";

import { createMesh } from "@syncmesh/client/internal";
import { revokeDevice, workspaceAccess } from "@syncmesh/engine";
import { parsePartitionKey } from "@syncmesh/kernel";
import {
  decodeRelayFrame,
  joinFrame,
  secureLink,
  startRelay,
  webSocketDial,
} from "@syncmesh/relay";
import { partition, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, randomBytes } from "@syncmesh/wire";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A private, trusted filesystem stands in for an authenticated decision feed.
// Each relay reads only the allowed peer and version. Neither receives a signing seed.
async function serve(dir: string, name: string) {
  const snapshot = () => {
    try {
      return readFileSync(join(dir, "decision"), "utf8");
    } catch {
      return undefined;
    }
  };
  const host = await startRelay(0, {
    dataDir: join(dir, name),
    authorize(room, peer) {
      const version = snapshot();
      if (!version) return;
      if (room !== "main" || !version.startsWith(peer + "/")) return "denied";
      const expires = Number(version.split("/")[2]);
      const current = () => {
        const decision = snapshot();
        if (!decision || Date.now() >= expires) return;
        return decision === version;
      };
      return {
        current,
        subscribe(deny) {
          const timer = setInterval(() => {
            const decision = current();
            if (!decision) deny(decision === false ? undefined : "unavailable");
          }, 10);
          return () => clearInterval(timer);
        },
      };
    },
  });
  writeFileSync(join(dir, name + ".url"), host.url);
}

async function until(done: () => boolean) {
  const end = performance.now() + 5000;
  while (!done()) {
    assert(performance.now() < end, "timed out waiting for the relay");
    await Bun.sleep(10);
  }
}

async function probe(url: string, device: Identity, allowed: boolean) {
  const dial = await webSocketDial(url)();
  const link = secureLink(device);
  let answered = false;
  let joined = false;
  let closed = false;
  dial.onClose(() => {
    closed = true;
  });
  dial.onFrame((bytes) => {
    const frame = link.receive(bytes).unwrap();
    if (!frame) {
      answered = true;
      dial.send(link.hello!);
      dial.send(link.seal(joinFrame([3], device.peerId, new Map()))!);
    } else {
      assert(allowed, "unauthorized application frame");
      if (decodeRelayFrame(frame).unwrap().kind === "hello") joined = true;
    }
  });
  await until(() => joined || closed);
  assert(answered);
  assert.equal(joined, allowed);
  return () => closed;
}

async function exercise() {
  const dir = mkdtempSync(join(tmpdir(), "syncmesh-fleet-"));
  const decision = join(dir, "decision");
  const owner = createIdentity(randomBytes(32)).unwrap();
  const device = createIdentity(randomBytes(32)).unwrap();
  const scope = parsePartitionKey("workspace:test").unwrap();
  const trust = { issuer: owner.peerId, authority: owner.peerId };
  const schema = syncSchema({
    tables: {
      jobs: {
        columns: { id: t.text().primaryKey() },
        partition: partition("workspace"),
        allow: ({ allow }) => ({ $default: allow }),
      },
    },
  });
  const mesh = (
    await createMesh({
      identity: owner,
      schema,
      trust: { ...trust, issuerKey: owner },
      storage: { dialect: "sqlite", dir: join(dir, "authority") },
    })
  ).unwrap();
  const issue = (id: Identity) =>
    mesh.grants
      .issue({
        account: id.peerId,
        device: id.peerId,
        partitions: [scope],
        validFor: Temporal.Duration.from({ hours: 1 }),
      })
      .unwrap();
  function publish() {
    const grant = workspaceAccess(
      { ...trust, engine: mesh.engine, grants: mesh.grants },
      scope,
      device.peerId,
    )?.grant;
    writeFileSync(
      decision + ".next",
      grant
        ? [
            device.peerId,
            grant.issuedAt.epochMilliseconds,
            Math.min(grant.expiresAt.epochMilliseconds, Date.now() + 10000),
          ].join("/")
        : "denied",
    );
    renameSync(decision + ".next", decision);
  }
  const spawn = (name: string) =>
    Bun.spawn(
      [process.execPath, "--conditions=@syncmesh/source", import.meta.filename, dir, name],
      { stderr: "inherit" },
    );
  const hosts = new Map<string, ReturnType<typeof spawn>>();
  const start = async (name: string) => {
    const endpoint = join(dir, name + ".url");
    rmSync(endpoint, { force: true });
    hosts.set(name, spawn(name));
    await until(() => existsSync(endpoint) && readFileSync(endpoint, "utf8").startsWith("ws:"));
    return readFileSync(endpoint, "utf8");
  };
  try {
    issue(owner);
    issue(device);
    publish();
    const urls = await Promise.all([start("first"), start("second")]);
    const connect = (allowed: boolean) =>
      Promise.all(urls.map((url) => probe(url, device, allowed)));
    const live = await connect(true);
    (
      await revokeDevice(mesh.engine, {
        partition: scope,
        device: device.peerId,
        reason: "removed",
      })
    ).unwrap();
    publish();
    await until(() => live.every((closed) => closed()));
    await connect(false);
    const first = hosts.get("first")!;
    first.kill("SIGKILL");
    await first.exited;
    urls[0] = await start("first");
    await connect(false);
    issue(device);
    publish();
    const restored = await connect(true);
    rmSync(decision);
    await until(() => restored.every((closed) => closed()));
    await connect(false);
    console.log("Both relay processes blocked access after revocation, restart and authority loss");
  } finally {
    for (const host of hosts.values()) host.kill();
    await Promise.all([...hosts.values()].map((host) => host.exited));
    await mesh.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}
const [dir, name] = process.argv.slice(2);
if (dir && name) await serve(dir, name);
else await exercise();
