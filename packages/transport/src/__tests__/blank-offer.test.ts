import { seed } from "@syncmesh/kernel/test-fixtures";
import { createIdentity, issueBlank, signEvent } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { blanksBelow } from "../hand-over.js";
import {
  ACME,
  BODY,
  CREATE,
  NOTES,
  connect,
  createPeerGrant,
  key,
  peer,
  peerNoteBody,
  write,
} from "./fixtures.js";

/**
 * A blank between two devices (plan/api-redesign.md, 15.0 part 3): whoever holds a blank hands it
 * over in place of the event, and a device that does hold the event removes it. The device that
 * holds the write has its position past the blank, so an exchange of positions alone offers it
 * nothing: the holder of the blank offers it whatever the positions say.
 */
const HOLDER = createIdentity(seed(90)).unwrap();
const device = (n: number) => peer(n, `acct_${n}`, 100 + n * 1_000, { keyHolder: HOLDER.peerId });

/** `author` writes a row and an edit of it; `holder` is handed both, as a device beside it would be. */
const handed = async (author: ReturnType<typeof device>, holder: ReturnType<typeof device>) => {
  await write(author, "n1", "kept");
  const edit = (
    await author.engine.mutate(
      CREATE,
      (tx) => tx.update(NOTES, key("n1"), new Map([[BODY, "refused"]])),
      { partition: ACME },
    )
  ).unwrap();
  holder.grants.register(createPeerGrant(author.identity, "acct_author")).unwrap();
  for (const entry of (await author.engine.eventsSince(new Map())).unwrap()) {
    const { core, sig } = signEvent(entry.event, author.identity);
    (await holder.engine.receive({ event: entry.event, core, sig })).unwrap();
  }
  const { event, core, sig } = issueBlank(HOLDER, edit, { reason: "refused", tag: "NotAllowed" });
  return { event, core, sig };
};

describe("a blank between two devices", () => {
  test("a device that holds a refused write is handed its blank by a device that holds the blank", async () => {
    const author = device(31);
    const withWrite = device(32);
    const withBlank = device(33);
    const blank = await handed(author, withWrite);
    // the second device was sent the first write and the blank, never the refused write
    withBlank.grants.register(createPeerGrant(author.identity, "acct_author")).unwrap();
    const [first] = (await author.engine.eventsSince(new Map())).unwrap();
    if (first === undefined) throw new Error("fixture: no first write");
    const signed = signEvent(first.event, author.identity);
    (
      await withBlank.engine.receive({ event: first.event, core: signed.core, sig: signed.sig })
    ).unwrap();
    (await withBlank.engine.receiveJudged([blank])).unwrap();
    expect(peerNoteBody(withWrite, "n1")).toBe("refused");
    expect(peerNoteBody(withBlank, "n1")).toBe("kept");

    // their positions for the author are the same: nothing but the blank's holder offering it helps
    const { settle } = connect(withWrite, withBlank);
    await settle();
    expect(peerNoteBody(withWrite, "n1")).toBe("kept");
    expect((await withWrite.engine.blanksHeld()).unwrap().map(({ event }) => event.id)).toEqual([
      blank.event.id,
    ]);
    // and the author itself, from the device that was handed it second
    const { settle: again } = connect(author, withWrite);
    await again();
    expect(peerNoteBody(author, "n1")).toBe("kept");
  });

  test("a blank is offered a peer once while the process runs, not at every meeting", async () => {
    const author = device(34);
    const withWrite = device(35);
    const withBlank = device(36);
    const blank = await handed(author, withWrite);
    (await withBlank.engine.receiveJudged([blank])).unwrap();
    const theirs = (await withWrite.engine.cursors()).unwrap();
    const first = await blanksBelow(withBlank.engine, withWrite.identity.peerId, theirs);
    expect(first.map(({ event }) => event.id)).toEqual([blank.event.id]);
    expect(await blanksBelow(withBlank.engine, withWrite.identity.peerId, theirs)).toEqual([]);
    // another peer is owed it still, and a peer whose position is below it is sent it as an event
    expect(await blanksBelow(withBlank.engine, author.identity.peerId, theirs)).toHaveLength(1);
    expect(await blanksBelow(withBlank.engine, HOLDER.peerId, new Map())).toEqual([]);
  });

  test("a device with no key holder keeps the write: a blank it cannot believe changes nothing", async () => {
    const author = device(37);
    const plain = peer(38, "acct_38", 38_000);
    const withBlank = device(39);
    const blank = await handed(author, plain);
    (await withBlank.engine.receiveJudged([blank])).unwrap();
    const { settle } = connect(plain, withBlank);
    await settle();
    expect(peerNoteBody(plain, "n1")).toBe("refused");
  });
});
