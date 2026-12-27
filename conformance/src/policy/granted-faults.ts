import type { Authors, Step } from "./changes.js";

import { insert, update } from "./changes.js";
import { ACME, ADMIN, AUTHORITY, ENDED, MEMBER, MINUTE, NOW_MS } from "./schema.js";

const takeover = ({ by }: Authors): Step => ({
  description: "naming yourself in a write does not make you the owner of a row that has one",
  events: [
    by(ADMIN, [insert("notes", "theirs", { title: "x", ownerId: "acct_admin" })]),
    by(MEMBER, [update("notes", "theirs", { title: "mine", ownerId: "acct_member" })]),
    by(MEMBER, [insert("notes", "theirs", { title: "mine", ownerId: "acct_member" })]),
    // the owner may hand it on: judged by who held it
    by(ADMIN, [insert("notes", "given", { title: "x", ownerId: "acct_admin" })]),
    by(ADMIN, [update("notes", "given", { ownerId: "acct_member" })]),
    by(MEMBER, [update("notes", "given", { title: "mine now" })]),
  ],
});

const endedGrant = ({ sign }: Authors): Step => ({
  description:
    "a grant that has ended is read against the write's own time, not the time it arrives",
  events: [
    // written half an hour before the grant ended, and only now received
    sign(ENDED, [insert("notes", "e1", { title: "in time", ownerId: "acct_ended" })], {
      partition: ACME,
      atMs: NOW_MS - 150 * MINUTE,
    }),
    // written half an hour after it ended: held until a newer grant for its author arrives
    sign(ENDED, [insert("notes", "e2", { title: "after", ownerId: "acct_ended" })], {
      partition: ACME,
      atMs: NOW_MS - 90 * MINUTE,
    }),
  ],
});

/** A write the server made for a member, who no more than anybody may insert the ranks below. */
const forMember = { partition: ACME, user: { id: "acct_member", role: "member", claims: {} } };

const corrections = ({ by, sign }: Authors): Step => ({
  description: "the authority's correction overwrites a row whoever it writes for could not write",
  events: [
    // no role may insert this rank: the rule reads the score and the title, and both fail
    sign(AUTHORITY, [insert("ranks", "fix1", { title: "abc", score: 1 })], forMember),
    // the same write, as the overwrite a correction carries
    sign(
      AUTHORITY,
      [
        insert("ranks", "fix1", { title: "abc", score: 1 }),
        insert("_corrections", "e:ranks:fix1", {
          eventId: "e",
          table: "ranks",
          key: "fix1",
          reason: "PolicyDenied",
          detail: null,
        }),
      ],
      forMember,
    ),
    // a correction names one row, and covers no other
    sign(
      AUTHORITY,
      [
        insert("ranks", "fix2", { title: "abc", score: 1 }),
        insert("_corrections", "e:ranks:other", {
          eventId: "e",
          table: "ranks",
          key: "other",
          reason: "PolicyDenied",
          detail: null,
        }),
      ],
      forMember,
    ),
    // and nobody but the authority writes one
    by(ADMIN, [
      insert("ranks", "fix3", { title: "abc", score: 1 }),
      insert("_corrections", "e:ranks:fix3", {
        eventId: "e",
        table: "ranks",
        key: "fix3",
        reason: "PolicyDenied",
        detail: null,
      }),
    ]),
  ],
});

/** The faults D52 closed, each as the verdict every runtime must reach. */
export const faultSteps = (authors: Authors): readonly Step[] => [
  takeover(authors),
  endedGrant(authors),
  corrections(authors),
];
