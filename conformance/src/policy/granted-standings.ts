/** Who a write is judged as (plan/decisions/D54.md): a role per partition, and the user it names. */
import type { EventUser, PartitionKey } from "@syncmesh/kernel";

import type { Authors, Step } from "./changes.js";

import { insert, remove, update } from "./changes.js";
import {
  ACME,
  ADMIN,
  AUTHORITY,
  DELTA,
  GAMMA,
  LEFT,
  LOWERED,
  MEMBER,
  MINUTE,
  NOW_MS,
  RAISED,
  SPLIT,
  part,
} from "./schema.js";

const rolePerPartition = ({ by }: Authors): Step => ({
  description:
    "an admin of one organization is a member of another, and has no admin's right in it",
  events: [
    by(ADMIN, [insert("notes", "ra", { title: "x", ownerId: "acct_admin" })]),
    by(ADMIN, [insert("notes", "rg", { title: "x", ownerId: "acct_admin" })], GAMMA),
    by(SPLIT, [update("notes", "ra", { title: "as an admin" })]),
    by(SPLIT, [update("notes", "rg", { title: "as an admin" })], GAMMA),
    by(SPLIT, [insert("notes", "rs", { title: "x", ownerId: "acct_split" })], GAMMA),
  ],
});

const changedStandings = ({ by, sign }: Authors): Step => {
  const at = (partition: PartitionKey, ago: number) => ({
    partition,
    atMs: NOW_MS - ago * MINUTE,
  });
  return {
    description: "a write is judged by what its author was when it was made",
    events: [
      by(ADMIN, [insert("notes", "s1", { title: "x", ownerId: "acct_admin" })]),
      by(ADMIN, [insert("notes", "s2", { title: "x", ownerId: "acct_admin" })]),
      // an admin then, a member now
      sign(LOWERED, [update("notes", "s1", { title: "then" })], at(ACME, 40)),
      sign(LOWERED, [update("notes", "s2", { title: "since" })], at(ACME, 20)),
      // a member then and an admin now: a clock a little behind the server's strands nothing
      sign(RAISED, [update("notes", "s2", { title: "raised" })], at(ACME, 31)),
      // in acme then, out of it now, and in gamma all along
      sign(LEFT, [insert("notes", "s3", { title: "then", ownerId: "acct_left" })], at(ACME, 40)),
      sign(LEFT, [insert("notes", "s4", { title: "since", ownerId: "acct_left" })], at(ACME, 20)),
      sign(LEFT, [insert("notes", "s5", { title: "still", ownerId: "acct_left" })], at(GAMMA, 20)),
    ],
  };
};

const named = ({ by, sign }: Authors): Step => {
  const member = { id: "acct_member", role: "member", claims: {} } satisfies EventUser;
  const viewer = {
    id: "acct_viewer",
    role: "viewer",
    claims: { projects: ["p1"] },
  } satisfies EventUser;
  const admin = { id: "acct_admin", role: "admin", claims: {} } satisfies EventUser;
  const acme = (user: EventUser) => ({ partition: ACME, user });
  const delta = (ago: number) => ({
    partition: DELTA,
    user: member,
    atMs: NOW_MS - ago * MINUTE,
  });
  const task = (id: string, projectId: string) =>
    insert("tasks", id, { title: "x", done: false, projectId });
  const profile = (user: EventUser) => ({ partition: part("user:acct_member"), user });
  return {
    description: "a write the server made for a user is judged as that user's",
    events: [
      sign(
        AUTHORITY,
        [insert("notes", "u1", { title: "x", ownerId: "acct_member" })],
        acme(member),
      ),
      sign(
        AUTHORITY,
        [insert("notes", "u2", { title: "x", ownerId: "acct_viewer" })],
        acme(viewer),
      ),
      // the vouched fields that count are the ones in the write
      sign(AUTHORITY, [task("u3", "p1")], acme(viewer)),
      sign(AUTHORITY, [task("u4", "p2")], acme(viewer)),
      // nobody may delete this task, and the server's own write is not judged by who may
      sign(AUTHORITY, [remove("tasks", "u3")], acme(admin)),
      by(AUTHORITY, [remove("tasks", "u3")]),
      // a member's device cannot say its write was made for somebody else, or for itself
      sign(MEMBER, [update("notes", "u1", { title: "as an admin" })], acme(admin)),
      sign(MEMBER, [update("notes", "u1", { title: "as itself" })], acme(member)),
      // the server's grant does not name gamma, whoever the write is for
      sign(AUTHORITY, [insert("notes", "u5", { title: "x", ownerId: "acct_member" })], {
        partition: GAMMA,
        user: member,
      }),
      // and where that grant ended, a write it made for somebody stands only from before
      sign(
        AUTHORITY,
        [insert("notes", "u8", { title: "then", ownerId: "acct_member" })],
        delta(40),
      ),
      sign(
        AUTHORITY,
        [insert("notes", "u9", { title: "since", ownerId: "acct_member" })],
        delta(20),
      ),
      // what is a person's own is theirs, and nobody else's to be named in
      sign(AUTHORITY, [insert("profiles", "u6", { name: "x" })], profile(member)),
      sign(AUTHORITY, [insert("profiles", "u7", { name: "x" })], profile(viewer)),
    ],
  };
};

export const standingSteps = (authors: Authors): readonly Step[] => [
  rolePerPartition(authors),
  changedStandings(authors),
  named(authors),
];
