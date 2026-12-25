import { interestText } from "@syncmesh/engine";
import { createHoldback } from "@syncmesh/transport";
import { expect, test } from "bun:test";

import { scopedCoverage } from "../scoped.js";
import { ACME, decodeTestEntry, peer, write } from "./fixtures.js";

test("a pass-over cannot cover a quarantined write and one fresh join can request signed rows", async () => {
  const author = peer(41, "acct_a");
  const reader = peer(81, "acct_b");
  const other = peer(121, "acct_c");
  const { engine } = reader;
  const entry = decodeTestEntry(await write(author, "n1", "one", ACME));
  // The reader has no grant for this author. Even a verified event must wait.
  (await engine.receiveBatch([entry])).unwrap();
  expect(engine.quarantine()).toHaveLength(1);
  const scope = { partitions: [ACME] };
  const joined = () => ({ sent: scope, entitled: undefined });
  let fresh = 0;
  let done = Promise.resolve();
  const last = scopedCoverage({
    engine,
    holdback: createHoldback(engine, 512),
    joined,
    after: (work) => {
      done = done.then(work);
    },
    release: async () => {},
    answering: () => true,
    reentitled: () => {
      fresh++;
    },
    repaged: async () => {},
  });
  const synced = new Map([
    [author.identity.peerId, entry.event.seqNum],
    [other.identity.peerId, entry.event.seqNum],
  ]);
  const position = { synced, local: new Map(), scope: interestText(scope) };
  last(position, false, joined());
  await done;
  expect(fresh).toBe(1);
  expect(engine.coverage().synced.has(author.identity.peerId)).toBe(false);
  last(position, true, joined());
  await done;
  expect(fresh).toBe(1);
  expect(engine.coverage().synced).toEqual(new Map([[other.identity.peerId, entry.event.seqNum]]));
});
