/**
 * The key holder's acts and what is true of every row (plan/api-redesign.md, 15.5, 15.7, 15.14): a
 * partition within another, a table's `check` and its files, rows that go with their parent, rows
 * put out of use, requests to move one, and published rules this build cannot judge.
 */
import type { CellValue } from "@syncmesh/kernel";

import type { Authors, Mesh, Step } from "./changes.js";

import { createAuthors, insert, remove, update } from "./changes.js";
import {
  ACME,
  ADMIN,
  AUTHORITY,
  BETA,
  DESIGN,
  GAMMA,
  MEMBER,
  MINUTE,
  NOW_MS,
  OPS,
  OVERSEER,
  STRICT,
  VIEWER,
  WRITER,
  part,
} from "./schema.js";

const PHOTO = { hash: "ab".repeat(32), size: 1000, type: "image/png" };
const booking = (values: Readonly<Record<string, CellValue>> = {}) => ({
  title: "x",
  startsAt: NOW_MS,
  endsAt: NOW_MS + 60 * MINUTE,
  photo: null,
  ...values,
});

const nested = ({ by }: Authors): Step => ({
  description:
    "a partition within another: named by both ids, and covered by access to all of them",
  events: [
    by(WRITER, [insert("pages", "p1", { title: "x", authorId: "acct_writer" })], DESIGN),
    by(WRITER, [insert("pages", "p2", { title: "x", authorId: "acct_writer" })], OPS),
    by(WRITER, [insert("pages", "p3", { title: "x", authorId: "a" })], part("workspace:acme")),
    by(OVERSEER, [insert("pages", "p4", { title: "x", authorId: "acct_overseer" })], OPS),
    by(OVERSEER, [insert("pages", "p5", { title: "x", authorId: "a" })], part("workspace:beta/x")),
    // whoever is an admin of the organization around it may retitle any page, and nobody else's
    by(OVERSEER, [update("pages", "p1", { title: "y" })], DESIGN),
    by(WRITER, [update("pages", "p4", { title: "y" })], DESIGN),
  ],
});

const checked = ({ by }: Authors): Step => ({
  description: "a table's check and its files bind whoever writes",
  events: [
    by(MEMBER, [insert("bookings", "b1", booking({ photo: PHOTO }))]),
    by(MEMBER, [insert("bookings", "b2", booking({ endsAt: NOW_MS - MINUTE }))]),
    by(ADMIN, [update("bookings", "b1", { endsAt: NOW_MS - MINUTE })]),
    by(ADMIN, [update("bookings", "b1", { startsAt: NOW_MS - 30 * MINUTE })]),
    by(MEMBER, [insert("bookings", "b3", booking({ photo: { ...PHOTO, size: 2001 } }))]),
    by(MEMBER, [insert("bookings", "b4", booking({ photo: { ...PHOTO, type: "text/plain" } }))]),
    by(MEMBER, [insert("bookings", "b5", booking({ photo: { note: "no file" } }))]),
    // what the server wrote for itself was held to the check where it was made
    by(AUTHORITY, [insert("bookings", "b6", booking({ endsAt: NOW_MS - MINUTE }))]),
  ],
});

const follows = ({ by }: Authors): Step => ({
  description: "a row that follows another goes with it, whoever wrote it, and not by itself",
  events: [
    by(OVERSEER, [insert("blocks", "k1", { pageId: "p1", authorId: "acct_overseer" })], DESIGN),
    by(OVERSEER, [insert("blocks", "k2", { pageId: "p9", authorId: "acct_overseer" })], DESIGN),
    by(WRITER, [remove("blocks", "k1")], DESIGN),
    by(WRITER, [remove("pages", "p1"), remove("blocks", "k2")], DESIGN),
    by(WRITER, [remove("pages", "p1"), remove("blocks", "k1"), remove("blocks", "gone")], DESIGN),
  ],
});

const withheld = (key: string, atMs: number, values: Readonly<Record<string, CellValue>> = {}) =>
  insert("_withheld", key, {
    act: key,
    kind: "restricted",
    at: atMs,
    rows: {},
    whole: null,
    ended: null,
    destroyed: null,
    blanks: null,
    ...values,
  });

const outOfUse = ({ by, sign }: Authors): Step => ({
  description: "a row put out of use takes no write made since, and only the key holder says so",
  events: [
    by(MEMBER, [withheld("forged", NOW_MS, { rows: { bookings: ["b1"] } })]),
    by(AUTHORITY, [withheld("w1", NOW_MS - 5 * MINUTE, { rows: { bookings: ["b1"] } })]),
    by(AUTHORITY, [withheld("w2", NOW_MS - 5 * MINUTE, { whole: 1 })], STRICT),
    by(AUTHORITY, [withheld("w3", NOW_MS - 5 * MINUTE, { rows: { bookings: ["b6"] }, ended: 1 })]),
    sign(MEMBER, [insert("bookings", "s1", booking())], {
      partition: STRICT,
      atMs: NOW_MS - 6 * MINUTE,
    }),
  ],
});

const refusedSince = ({ by, sign }: Authors): Step => ({
  description: "writes to rows out of use: the later refused, the earlier taken",
  events: [
    by(ADMIN, [update("bookings", "b1", { title: "later" })]),
    sign(ADMIN, [update("bookings", "b1", { title: "earlier" })], {
      partition: ACME,
      atMs: NOW_MS - 7 * MINUTE,
    }),
    by(MEMBER, [insert("bookings", "s2", booking())], STRICT),
    by(ADMIN, [update("bookings", "b6", { title: "in use again", endsAt: NOW_MS + MINUTE })]),
  ],
});

const asks = (key: string, row: string, to: string, table = "bookings") =>
  insert("_moves", key, { table, key: row, to, role: null, ended: null });

const requests = ({ by }: Authors): Step => ({
  description: "a request to move a row is a member's own write, held to the table's move rule",
  events: [
    by(MEMBER, [insert("bookings", "m1", booking())]),
    by(ADMIN, [asks("r1", "m1", BETA)]),
    by(ADMIN, [asks("r1", "m1", GAMMA)]),
    by(MEMBER, [asks("r2", "m1", BETA)]),
    by(ADMIN, [asks("r3", "m1", ACME)]),
    by(ADMIN, [asks("r4", "m1", "workspace:acme/design")]),
    by(ADMIN, [asks("r5", "m1", GAMMA)], BETA),
    by(ADMIN, [asks("r6", "x", BETA, "nowhere")]),
    by(ADMIN, [asks("r7", "n1", BETA, "ranks")]),
    by(VIEWER, [update("_moves", "r1", { ended: "moved" })]),
  ],
});

const placed = (key: string, to: string, row: string) =>
  insert("_placed", key, { to, rows: { bookings: [row] } });

const moves = ({ by, sign }: Authors): Step => ({
  description: "the key holder's word says where a row is, and nobody else's does",
  events: [
    by(ADMIN, [placed("forged", BETA, "m1"), insert("bookings", "m1", booking())], BETA),
    by(AUTHORITY, [placed("out", BETA, "m1")]),
    by(AUTHORITY, [placed("in", BETA, "m1"), insert("bookings", "m1", booking())], BETA),
    by(ADMIN, [update("bookings", "m1", { title: "there" })], BETA),
    sign(ADMIN, [update("bookings", "m1", { title: "not here" })], { partition: ACME }),
  ],
});

const unreadable = ({ by }: Authors): Step => ({
  description: "published rules this build cannot judge are not answered by the ones it bundles",
  events: [
    by(
      AUTHORITY,
      [
        insert("_policy", BETA, {
          rules: { bookings: { $default: { kind: "moonPhase" } } },
          version: 2,
          grace: null,
        }),
      ],
      BETA,
    ),
  ],
});

const waitsForUpdate = ({ by }: Authors): Step => ({
  description: "a write there waits for an update of the app",
  events: [by(ADMIN, [update("bookings", "m1", { title: "again" })], BETA)],
});

export function actsMesh(): Mesh {
  const authors = createAuthors();
  const { by } = authors;
  return {
    description: "the key holder's acts, nested partitions and what is true of every row",
    granted: true,
    accounts: false,
    steps: [
      nested,
      checked,
      follows,
      outOfUse,
      refusedSince,
      requests,
      moves,
      unreadable,
      waitsForUpdate,
    ].map((step) => step(authors)),
    probes: [
      {
        description: "the server's own write is held to the check where it is made",
        event: by(AUTHORITY, [insert("bookings", "z1", booking({ endsAt: NOW_MS - MINUTE }))]),
      },
      {
        description: "a row out of use refuses this device's own write",
        event: by(ADMIN, [update("bookings", "b1", { title: "now" })]),
      },
    ],
    can: [
      {
        description: "a read is still answered under rules this build cannot judge",
        principal: { account: "acct_admin", role: "admin" },
        what: "bookings.read",
        partition: BETA,
      },
      {
        description: "a write is not",
        principal: { account: "acct_admin", role: "admin" },
        what: "bookings.update",
        partition: BETA,
      },
      {
        description: "a move with no rule is nobody's",
        principal: { account: "acct_admin", role: "admin" },
        what: "ranks.move",
        partition: ACME,
      },
    ],
  };
}
