import type { Change, PeerId } from "@syncmesh/kernel";

import { parsePartitionKey } from "@syncmesh/kernel";
import { ranked, partition, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueGrant, verifyGrant, type Grant } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { createValidator, type StateLookup } from "../validate.js";
import { key, row, table } from "./fixtures.js";

const org = partition("org", { roles: ranked("admin", "member") });
const schema = syncSchema({
  tables: {
    posts: {
      columns: {
        id: t.text().primaryKey(),
        body: t.text(),
        status: t.text(),
        authorId: t.text(),
      },
      partition: org,
      allow: ({ role, owner, rowIs, all }) => ({
        $default: role("member"),
        // only its author edits a post, and only while it is a draft
        update: all(owner("authorId"), rowIs({ status: "draft" })),
      }),
    },
  },
});

const issuer = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 50 + i)).unwrap();
const ada = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 90 + i)).unwrap();
const mallory = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 130 + i)).unwrap();
const NOW = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const ACME = parsePartitionKey("org:acme").unwrap();
const POSTS = table("posts");
const P1 = key("p1");

const memberGrant = (account: string, device: PeerId): Grant =>
  verifyGrant(
    issueGrant(issuer, {
      account,
      device,
      role: "member",
      partitions: [ACME],
      validFor: Temporal.Duration.from({ hours: 1 }),
      now: NOW,
    }),
    issuer.peerId,
    NOW,
  ).unwrap();

const grants = new Map<PeerId, Grant>([
  [ada.peerId, memberGrant("acct_ada", ada.peerId)],
  [mallory.peerId, memberGrant("acct_mallory", mallory.peerId)],
]);
const validator = createValidator({ schema, getGrant: (peer) => grants.get(peer) });

/** A device that holds `held` as the post, in the organization it was born in. */
const holding = (held: ReturnType<typeof row> | undefined): StateLookup => ({
  row: (tbl, k) => (tbl === POSTS && k === P1 ? held : undefined),
  partition: (tbl, k) => (tbl === POSTS && k === P1 && held !== undefined ? ACME : undefined),
});

const ADAS = row({ id: "p1", body: "ada's", status: "draft", authorId: "acct_ada" });

const verdict = (peerId: PeerId, change: Change, held: ReturnType<typeof row> | undefined) => {
  const judged = validator.validate({ peerId, partition: ACME, changes: [change] }, holding(held));
  if (judged.isOk()) return "ok";
  return "op" in judged.error ? `${judged.error._tag}:${judged.error.op}` : judged.error._tag;
};

const update = (patch: Parameters<typeof row>[0]): Change => ({
  kind: "update",
  table: POSTS,
  key: P1,
  patch: row(patch),
});
const insert = (values: Parameters<typeof row>[0]): Change => ({
  kind: "insert",
  table: POSTS,
  key: P1,
  row: row(values),
});

describe("a row that has an author keeps it against a write that names another", () => {
  test("an edit by somebody else is refused", () => {
    expect(verdict(mallory.peerId, update({ body: "defaced" }), ADAS)).toBe("PolicyDenied:update");
  });

  test("the same edit is refused when it also writes the editor in as the author", () => {
    const takeover = update({ body: "defaced", authorId: "acct_mallory" });
    expect(verdict(mallory.peerId, takeover, ADAS)).toBe("PolicyDenied:update");
  });

  test("calling the write an insert does not get past the update rule", () => {
    const forged = insert({ id: "p1", body: "defaced", status: "draft", authorId: "acct_mallory" });
    expect(verdict(mallory.peerId, forged, ADAS)).toBe("PolicyDenied:update");
    // on a device that does not hold the row yet it is a first insert, and it is Mallory's row
    expect(verdict(mallory.peerId, forged, undefined)).toBe("ok");
  });

  test("the author edits it, and may hand it on", () => {
    expect(verdict(ada.peerId, update({ body: "better" }), ADAS)).toBe("ok");
    expect(verdict(ada.peerId, update({ authorId: "acct_mallory" }), ADAS)).toBe("ok");
  });

  test("an insert that arrives after an edit of the same row is still the row's first", () => {
    // the edit came first and left a row with no key and no author
    const partial = row({ body: "edited before it existed" });
    const first = insert({ id: "p1", body: "ada's", status: "draft", authorId: "acct_ada" });
    expect(verdict(ada.peerId, first, partial)).toBe("ok");
  });
});

describe("a rule on the state a row is in reads the state it is in", () => {
  test("a draft can be moved on, by a write that changes the very column the rule reads", () => {
    expect(verdict(ada.peerId, update({ status: "approved" }), ADAS)).toBe("ok");
  });

  test("once it has left draft it cannot be edited, or written back to draft", () => {
    const approved = row({ id: "p1", body: "ada's", status: "approved", authorId: "acct_ada" });
    expect(verdict(ada.peerId, update({ body: "late edit" }), approved)).toBe(
      "PolicyDenied:update",
    );
    expect(verdict(ada.peerId, update({ status: "draft" }), approved)).toBe("PolicyDenied:update");
  });
});
