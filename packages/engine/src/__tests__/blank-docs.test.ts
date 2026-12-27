import type { ColumnName, PeerId, SyncEvent } from "@syncmesh/kernel";

import { docLineage, getRecord, parseAdapterId } from "@syncmesh/kernel";
import { issueBlank } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import type { DocWrite } from "../tx.js";

import { HOLDER, digest } from "./blank-fixtures.js";
import { N1, NOTES, PEER_A, PEER_B, PEER_C, column, procedure, row, setup } from "./fixtures.js";

/**
 * A blank over a write that edited a document (plan/api-redesign.md, 15.0 part 3): the genesis
 * it made leaves the lineage cell, its updates leave the document's log, and the document is on
 * the lineage it has on a device that never saw the write.
 */
const CONTENT = column("content");
const LORO = parseAdapterId("loro@1").unwrap();
const DOCS = new Map([[NOTES, new Map<ColumnName, typeof LORO>([[CONTENT, LORO]])]]);
const EDIT = procedure("notes.edit");

const node = (peer: PeerId, ms: number) =>
  setup(peer, ms, { docs: DOCS, docAdapters: new Set([LORO]), keyHolder: HOLDER.peerId });
type Node = ReturnType<typeof node>;

const edit = (bytes: number): DocWrite => ({
  column: CONTENT,
  adapter: LORO,
  update: { bytes: Uint8Array.of(bytes) },
});
const write = async (n: Node, fn: Parameters<Node["engine"]["mutate"]>[1]) =>
  (await n.engine.mutate(EDIT, fn)).unwrap();
const lineage = (n: Node) => docLineage(getRecord(n.engine.state(), NOTES, N1), CONTENT);
const updates = async (n: Node) =>
  (await n.engine.docLog()).unwrap().map((entry) => [entry.author, entry.seq, entry.index].join());
const blankOf = (refused: SyncEvent) => {
  const { event, core, sig } = issueBlank(HOLDER, refused, {
    reason: "refused",
    tag: "NotAllowed",
  });
  return { event, core, sig };
};
/** Hands a device events as their author wrote them, and a blank as the key holder signed it. */
const take = async (n: Node, entries: readonly (SyncEvent | ReturnType<typeof blankOf>)[]) => {
  for (const entry of entries)
    (await n.engine.receiveJudged(["event" in entry ? entry : { event: entry }])).unwrap();
};

describe("a blank over a write that edited a document", () => {
  for (const kind of ["an update", "a replace"] as const)
    test(`${kind} that was refused leaves the document as on a device that never saw it`, async () => {
      const author = node(PEER_A, 100);
      const made = await write(author, (tx) => tx.insert(NOTES, N1, row({ id: "n1", title: "t" })));
      const kept = await write(author, (tx) => tx.doc(NOTES, N1, edit(1)));
      const refused = await write(author, (tx) =>
        tx.doc(NOTES, N1, kind === "a replace" ? { ...edit(2), genesis: true } : edit(2)),
      );
      const after = await write(author, (tx) => tx.update(NOTES, N1, row({ title: "t2" })));
      const blank = blankOf(refused);

      const never = node(PEER_C, 300);
      await take(never, [made, kept, blank, after]);
      const folded = node(PEER_B, 200);
      await take(folded, [made, kept, refused, after]);
      if (kind === "a replace") expect(lineage(folded)).not.toBe(lineage(never));
      expect(await updates(folded)).toHaveLength(2);
      await take(folded, [blank]);

      expect(lineage(folded)).toBe(lineage(never));
      expect(await updates(folded)).toEqual(await updates(never));
      expect(digest(folded.engine)).toBe(digest(never.engine));
    });
});
