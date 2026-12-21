import type { PeerId, SeqNum } from "@syncmesh/kernel";
import type { OperationRow } from "@syncmesh/storage";

import { describe, expect, test } from "bun:test";

import { writeStatus } from "../device/status.js";
import { issuer, serverKey } from "./fixtures.js";

const server = serverKey.peerId;
const tablet = issuer.peerId;
// SAFETY: test fixture ids in the shapes the ledger stores
const row = {
  id: "w1",
  peer: "aa".repeat(32) as PeerId,
  seq: 1 as SeqNum,
  label: "rooms.add",
  atMs: 1,
  status: "applied",
} satisfies OperationRow;
const signed = (holder: PeerId) => ({ holder, incarnation: "i", atMs: 2 });

describe("a write's status, from its ledger record", () => {
  test("nothing is said for a server this device was not told of", () => {
    expect(writeStatus(undefined, server)).toEqual({
      server: "not-reached",
      heldBy: [],
      refusedBy: [],
    });
    // the server's receipt is then one more device holding the write, and no more
    expect(writeStatus({ row, vouches: [signed(server)] }, undefined)).toEqual({
      server: "not-reached",
      heldBy: [{ device: server }],
      refusedBy: [],
    });
  });

  test("accepted is the server's own receipt; another device's is heldBy", () => {
    expect(writeStatus({ row, vouches: [signed(tablet)] }, server)).toEqual({
      server: "not-reached",
      heldBy: [{ device: tablet }],
      refusedBy: [],
    });
    expect(writeStatus({ row, vouches: [signed(tablet), signed(server)] }, server)).toEqual({
      server: "accepted",
      heldBy: [{ device: tablet }],
      refusedBy: [],
    });
  });

  test("the server's refusal reads refused, with the app's tag and a sentence", () => {
    const refused = {
      ...row,
      refusals: [{ by: server, reason: "refused", verdict: "PolicyDenied" }],
    } satisfies OperationRow;
    expect(writeStatus({ row: refused, vouches: [] }, server)).toEqual({
      server: "refused",
      reason: {
        tag: "NotAllowed",
        message: "the server has this write, and a rule of the schema refused it",
      },
      heldBy: [],
      refusedBy: [],
    });
  });

  test("a write the server has and cannot judge yet reads waiting, never refused", () => {
    const waits = (reason: "refused" | "unknown-table", verdict: string) =>
      writeStatus(
        { row: { ...row, refusals: [{ by: server, reason, verdict }] }, vouches: [] },
        server,
      );
    expect(waits("refused", "GrantStale")).toMatchObject({
      server: "waiting",
      reason: { tag: "access" },
    });
    expect(waits("unknown-table", "UnknownTable")).toMatchObject({
      server: "waiting",
      reason: { tag: "unknown-table" },
    });
    expect(waits("refused", "ClockAhead")).toMatchObject({
      server: "waiting",
      reason: { tag: "clock-ahead" },
    });
  });

  test("another device's verdict is refusedBy, and says nothing for the server", () => {
    const parked = {
      ...row,
      refusals: [{ by: tablet, reason: "refused", verdict: "PolicyDenied" }],
    } satisfies OperationRow;
    expect(writeStatus({ row: parked, vouches: [signed(server)] }, server)).toEqual({
      server: "accepted",
      heldBy: [],
      refusedBy: [
        {
          device: tablet,
          tag: "NotAllowed",
          message: "that device has this write, and a rule of the schema refused it",
        },
      ],
    });
  });

  test("a write the server wrote over reads corrected, with its reason", () => {
    const corrected = {
      ...row,
      status: "superseded",
      correction: { by: "c1", reason: "conflict" },
    } satisfies OperationRow;
    expect(writeStatus({ row: corrected, vouches: [signed(server)] }, server)).toMatchObject({
      server: "corrected",
      reason: { tag: "conflict", message: "the server wrote over this write: conflict" },
    });
  });
});
