import { parsePartitionKey } from "@syncmesh/kernel";
import { describe, expect, test } from "bun:test";

import { linkOver } from "../link.js";
import { remoteHandle } from "../remote-handle.js";
import { openWire } from "../wire.js";
import { ACME, book, meshOrigin, schema, settled } from "./origin-mesh.js";

describe("a write's receipt, when one tab named the same handle twice", () => {
  test("it comes back under the number the write was opened with, not the first one declared", async () => {
    const origin = await meshOrigin();
    const channel = new MessageChannel();
    origin.host.accept(channel.port2);
    const wire = openWire(linkOver(channel.port1, "follower"));
    // what a tab does when who the device acts as changed between two calls: the host knows one
    // handle for the pair, and the tab has given it two numbers
    await wire.ask({ kind: "handle", handle: 1, instance: ACME });
    await wire.ask({ kind: "handle", handle: 2, instance: ACME });
    const source = { onFoldBatch: () => () => undefined, onAcknowledge: () => () => undefined };
    const second = remoteHandle({
      wire,
      handle: 2,
      schema,
      source,
      partition: parsePartitionKey(ACME).unwrap(),
    });
    const receipts: number[] = [];
    second.onCommit((receipt) => receipts.push(receipt.changes?.length ?? 0));
    await second.under({}, async () => {
      await second.span().db.insert(book).values({ id: "b1", title: "Dune" });
    });
    await settled();
    expect(receipts).toEqual([1]);
    wire.close();
    await origin.stop();
  });
});
