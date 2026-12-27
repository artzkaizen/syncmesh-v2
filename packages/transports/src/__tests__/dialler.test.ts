import { createBackoff } from "@syncmesh/transport";
import { createIdentity } from "@syncmesh/wire";
import { expect, test } from "bun:test";

import type { LanStream } from "../lan/network.js";

import { createDialler } from "../lan/dialler.js";

test("a dial nobody answers is given up, so the device can be dialled again, and a late stream is closed", async () => {
  const { peerId } = createIdentity(new Uint8Array(32).fill(3)).unwrap();
  const late = Promise.withResolvers<LanStream>();
  const why: (string | undefined)[] = [];
  let isClosed = false;
  const dialler = createDialler({
    backoff: createBackoff(),
    connect: () => late.promise,
    failed: (_peer, cause) => void why.push(cause),
    mayDial: async () => true,
    opened: () => void why.push("opened"),
    patienceMs: 10,
  });
  void dialler.dial(peerId, { host: "10.0.0.2", port: 1 });
  await Bun.sleep(1);
  expect(dialler.busy(peerId)).toBe(true);
  await Bun.sleep(30);
  expect(dialler.busy(peerId)).toBe(false);
  expect(why).toHaveLength(1);
  expect(why[0]).toContain("nobody answered");
  late.resolve({
    close: () => void (isClosed = true),
    onClose: () => () => undefined,
    onData: () => () => undefined,
    write: () => undefined,
  });
  await Bun.sleep(1);
  expect(isClosed).toBe(true);
  expect(why).toHaveLength(1);
});
