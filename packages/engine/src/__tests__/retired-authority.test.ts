import type { Change, SeqNum } from "@syncmesh/kernel";

import { syncSchema, t } from "@syncmesh/schema";
import { createIdentity } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { createValidator } from "../validate.js";
import { key, row, table } from "./fixtures.js";

/*
 * A rotated authority key: the history the old authority wrote stays valid on a device that replays it, judged by
 * sequence number, and nothing it signs afterwards is admitted, whatever stamp it carries. Without this a device joining
 * after a rotation refuses every global or authority-only row the old key wrote.
 */

const schema = syncSchema({
  tables: { catalog: { columns: { id: t.text().primaryKey(), code: t.text() } } },
});
const seed = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => n + i);
const old = createIdentity(seed(10)).unwrap();
const now = createIdentity(seed(60)).unwrap();
const device = createIdentity(seed(110)).unwrap();
const none = () => undefined;
const NONE = { row: none, partition: none };
const changes: readonly Change[] = [
  { kind: "insert", table: table("catalog"), key: key("c1"), row: row({ id: "c1", code: "x" }) },
];
const tag = (r: { isErr(): boolean; error?: { _tag: string } }) =>
  r.isErr() ? r.error?._tag : "ok";
// SAFETY: a sequence number is a branded positive integer; these are the ones the test names
const seq = (n: number) => n as SeqNum;

describe("a retired authority (key rotation)", () => {
  const validator = createValidator({
    schema,
    grantFor: null,
    authority: now.peerId,
    retired: [{ peer: old.peerId, through: seq(670) }],
  });

  test("its history up to the rotation is the authority's", () => {
    expect(tag(validator.validate({ peerId: old.peerId, seqNum: seq(1), changes }, NONE))).toBe(
      "ok",
    );
    expect(tag(validator.validate({ peerId: old.peerId, seqNum: seq(670), changes }, NONE))).toBe(
      "ok",
    );
  });

  test("anything it signs after, or unnumbered, is refused", () => {
    expect(tag(validator.validate({ peerId: old.peerId, seqNum: seq(671), changes }, NONE))).toBe(
      "GrantRevoked",
    );
    expect(tag(validator.validate({ peerId: old.peerId, changes }, NONE))).toBe("GrantRevoked");
  });

  test("the new authority writes as before; a device still doesn't", () => {
    expect(tag(validator.validate({ peerId: now.peerId, seqNum: seq(1), changes }, NONE))).toBe(
      "ok",
    );
    expect(tag(validator.validate({ peerId: device.peerId, seqNum: seq(1), changes }, NONE))).toBe(
      "ReadOnlyPartition",
    );
  });
});
