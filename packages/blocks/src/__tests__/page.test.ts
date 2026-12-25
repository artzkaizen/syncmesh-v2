import { describe, expect, test } from "bun:test";
// The Rust crate's tests (crates/syncmesh-blocks/tests/page.rs), one for one: Enter, Backspace,
// Delete, Tab, the shortcuts, and that two replicas editing concurrently converge with the block
// structure intact.
import { LoroDoc } from "loro-crdt";

import { KINDS, Kind, Page, storedKind } from "../index.js";

const doc = (peer: number) => {
  const d = new LoroDoc();
  d.setPeerId(peer);
  return d;
};
const texts = (p: Page) => p.blocks().map((b) => b.md);
const outline = (p: Page) => p.blocks().map((b) => [b.md, b.kind, b.depth] as const);
const sync = (from: LoroDoc, to: LoroDoc) => {
  from.commit();
  to.import(from.export({ mode: "update", from: to.oplogVersion() }));
};

describe("Page (port of syncmesh-blocks)", () => {
  test("enter mid text splits and the caret follows the tail", () => {
    const p = new Page(doc(1));
    const a = p.append(Kind.Paragraph, "Hello brave new world").unwrap();
    const c = p.enter(a, 12).unwrap();
    expect(texts(p)).toEqual(["Hello brave ", "new world"]);
    expect(c.at).toBe(0);
    expect(c.block).toBe(p.blocks()[1]!.id);
  });

  test("enter at the end makes an empty block and lists continue", () => {
    const p = new Page(doc(1));
    const h = p.append(Kind.H1, "Title").unwrap();
    const c = p.enter(h, 5).unwrap();
    expect(p.kind(c.block).unwrap()).toBe(Kind.Paragraph); // a heading's next line is text
    const li = p.append(Kind.Bullet, "one").unwrap();
    const c1 = p.enter(li, 3).unwrap();
    expect(p.kind(c1.block).unwrap()).toBe(Kind.Bullet);
    // Enter on the empty bullet ends the list
    const c2 = p.enter(c1.block, 0).unwrap();
    expect(c2.block).toBe(c1.block);
    expect(p.kind(c1.block).unwrap()).toBe(Kind.Paragraph);
  });

  test("enter at the start opens a block above and keeps the text id", () => {
    const p = new Page(doc(1));
    const a = p.append(Kind.Paragraph, "text").unwrap();
    const c = p.enter(a, 0).unwrap();
    expect(texts(p)).toEqual(["", "text"]);
    expect(c).toEqual({ block: a, at: 0 });
    expect(p.blocks()[1]!.id).toBe(a);
  });

  test("backspace at the start merges and the caret sits at the join", () => {
    const p = new Page(doc(1));
    const a = p.append(Kind.Paragraph, "Hello ").unwrap();
    const b = p.append(Kind.Paragraph, "world").unwrap();
    const c = p.backspaceAtStart(b).unwrap();
    expect(texts(p)).toEqual(["Hello world"]);
    expect(c).toEqual({ block: a, at: 6 });
  });

  test("backspace unstyles first, then outdents, then merges", () => {
    const p = new Page(doc(1));
    const a = p.append(Kind.Paragraph, "above").unwrap();
    const li = p.appendChild(a, Kind.Bullet, "item").unwrap();
    p.backspaceAtStart(li).unwrap();
    expect(outline(p)).toEqual([
      ["above", "p", 0],
      ["item", "p", 1],
    ]);
    p.backspaceAtStart(li).unwrap();
    expect(outline(p)).toEqual([
      ["above", "p", 0],
      ["item", "p", 0],
    ]);
    const c = p.backspaceAtStart(li).unwrap();
    expect(texts(p)).toEqual(["aboveitem"]);
    expect(c?.at).toBe(5);
  });

  test("backspace on the first block does nothing", () => {
    const p = new Page(doc(1));
    const a = p.append(Kind.Paragraph, "first").unwrap();
    expect(p.backspaceAtStart(a).unwrap()).toBeUndefined();
    expect(texts(p)).toEqual(["first"]);
  });

  test("merging keeps the merged block's children in view order", () => {
    const p = new Page(doc(1));
    p.append(Kind.Paragraph, "a").unwrap();
    const b = p.append(Kind.Paragraph, "b").unwrap();
    p.appendChild(b, Kind.Bullet, "b1").unwrap();
    p.append(Kind.Paragraph, "c").unwrap();
    p.backspaceAtStart(b).unwrap();
    expect(texts(p)).toEqual(["ab", "b1", "c"]);
  });

  test("delete at the end pulls the next block up", () => {
    const p = new Page(doc(1));
    const a = p.append(Kind.Paragraph, "one ").unwrap();
    p.append(Kind.Paragraph, "two").unwrap();
    const c = p.deleteAtEnd(a).unwrap();
    expect(texts(p)).toEqual(["one two"]);
    expect(c).toEqual({ block: a, at: 4 });
  });

  test("tab and shift-tab keep the reading order", () => {
    const p = new Page(doc(1));
    p.append(Kind.Bullet, "1").unwrap();
    const two = p.append(Kind.Bullet, "2").unwrap();
    const three = p.append(Kind.Bullet, "3").unwrap();
    expect(p.indent(two).unwrap()).toBe(true);
    expect(p.indent(three).unwrap()).toBe(true);
    expect(outline(p).map((s) => s[2])).toEqual([0, 1, 1]);
    // outdent the middle one: "3" becomes its child, order stays 1, 2, 3
    expect(p.outdent(two).unwrap()).toBe(true);
    expect(outline(p).map((s) => [s[0], s[2]])).toEqual([
      ["1", 0],
      ["2", 0],
      ["3", 1],
    ]);
  });

  test("markdown shortcuts set the kind and drop the prefix", () => {
    const p = new Page(doc(1));
    for (const [typed, kind] of [
      ["# ", Kind.H1],
      ["## ", Kind.H2],
      ["- ", Kind.Bullet],
      ["1. ", Kind.Number],
      ["[] ", Kind.Todo],
      ["> ", Kind.Quote],
      ["``` ", Kind.Code],
    ] as const) {
      const b = p.append(Kind.Paragraph, "").unwrap();
      const c = p.typed(b, typed).unwrap();
      expect(c).toBeDefined(); // a shortcut moves the caret
      expect([p.kind(b).unwrap(), c?.at, p.text(b).unwrap().toString()]).toEqual([kind, 0, ""]);
    }
    // inside a heading, "# " is just text
    const h = p.append(Kind.H1, "").unwrap();
    expect(p.typed(h, "# ").unwrap()).toBeUndefined();
    // a rule makes a paragraph below for the caret
    const r = p.append(Kind.Paragraph, "").unwrap();
    const c = p.typed(r, "---").unwrap();
    expect(p.kind(r).unwrap()).toBe(Kind.Divider);
    expect(c?.block).not.toBe(r);
  });

  test("numbered items count within their run", () => {
    const p = new Page(doc(1));
    for (const s of ["a", "b"]) p.append(Kind.Number, s).unwrap();
    p.append(Kind.Paragraph, "break").unwrap();
    p.append(Kind.Number, "c").unwrap();
    expect(p.blocks().map((b) => b.number)).toEqual([1, 2, 0, 1]);
  });

  test("typing is a minimal splice, so concurrent edits in one block survive", () => {
    const a = doc(1);
    const pa = new Page(a);
    const id = pa.append(Kind.Paragraph, "the quick fox").unwrap();
    const b = doc(2);
    sync(a, b);
    const pb = new Page(b);
    pa.typed(id, "the quick brown fox").unwrap();
    pb.typed(id, "the quick fox jumps").unwrap();
    sync(a, b);
    sync(b, a);
    expect(texts(pa)).toEqual(["the quick brown fox jumps"]);
    expect(texts(pa)).toEqual(texts(pb));
  });

  test("UTF-16 offsets and emoji are respected", () => {
    const p = new Page(doc(1));
    const a = p.append(Kind.Paragraph, "a😀b").unwrap(); // 😀 is two UTF-16 units
    const c = p.enter(a, 3).unwrap();
    expect(texts(p)).toEqual(["a😀", "b"]);
    expect(c.at).toBe(0);
    p.typed(c.block, "b😀").unwrap();
    expect(texts(p)[1]).toBe("b😀");
  });

  test("concurrent split and edit converge with structure intact", () => {
    const a = doc(1);
    const pa = new Page(a);
    const id = pa.append(Kind.Paragraph, "Hello brave new world").unwrap();
    pa.append(Kind.Paragraph, "second").unwrap();
    const b = doc(2);
    sync(a, b);
    const pb = new Page(b);
    pa.enter(id, 12).unwrap(); // A splits
    const second = pb.blocks()[1]!.id;
    pb.typed(second, "second!").unwrap(); // B edits the next block
    pb.typed(id, "Oh. Hello brave new world").unwrap(); // and the start of the split one
    sync(a, b);
    sync(b, a);
    expect(texts(pa)).toEqual(["Oh. Hello brave ", "new world", "second!"]);
    expect(texts(pa)).toEqual(texts(pb));
  });

  test("neighbour skips rules and cards", () => {
    const p = new Page(doc(1));
    const a = p.append(Kind.Paragraph, "a").unwrap();
    const c = p.insertAtomicAfter(a, Kind.Embed, "TCK-4HX9R2QM7BZK1VNA").unwrap();
    expect(p.neighbour(a, true).unwrap()).toBe(c.block);
    expect(p.neighbour(c.block, false).unwrap()).toBe(a);
    expect(p.blocks()[1]!.reference).toBe("TCK-4HX9R2QM7BZK1VNA");
  });

  test("a slash choice turns an empty block, and opens one below a full one", () => {
    const p = new Page(new LoroDoc());
    const a = p.append(Kind.Paragraph, "/head").unwrap();
    const c = p.slash(a, 0, 5, Kind.H2).unwrap();
    expect([c.block, c.at]).toEqual([a, 0]);
    expect(p.kind(a).unwrap()).toBe(Kind.H2);
    expect(p.text(a).unwrap().toString()).toBe("");

    const b = p.append(Kind.Paragraph, "Kept /todo").unwrap();
    const d = p.slash(b, 5, 10, Kind.Todo).unwrap();
    expect(d.block).not.toBe(b);
    expect(p.text(b).unwrap().toString()).toBe("Kept ");
    expect(p.kind(b).unwrap()).toBe(Kind.Paragraph);
    expect(p.kind(d.block).unwrap()).toBe(Kind.Todo);
    expect(p.blocks().map((x) => x.id)).toEqual([a, b, d.block]);
  });

  test("a slash rule leaves a paragraph to type in", () => {
    const p = new Page(new LoroDoc());
    const a = p.append(Kind.Paragraph, "/div").unwrap();
    const c = p.slash(a, 0, 4, Kind.Divider).unwrap();
    expect(p.blocks().map((x) => x.kind)).toEqual([Kind.Divider, Kind.Paragraph]);
    expect(p.blocks()[1]!.id).toBe(c.block);
  });

  test("replace puts text in a range and the caret after it", () => {
    const p = new Page(new LoroDoc());
    const a = p.append(Kind.Paragraph, "Ask @mar about it").unwrap();
    const c = p.replace(a, 4, 8, "@DOC-7K3F9M ").unwrap();
    expect(p.text(a).unwrap().toString()).toBe("Ask @DOC-7K3F9M  about it");
    expect(c.at).toBe(16); // 4 + "@DOC-7K3F9M ".length;
  });

  test("turn into keeps the text, and duplicate copies the subtree", () => {
    const p = new Page(new LoroDoc());
    const a = p.append(Kind.Todo, "Parent").unwrap();
    p.setChecked(a, true).unwrap();
    p.appendChild(a, Kind.Bullet, "Child").unwrap();
    const z = p.append(Kind.Paragraph, "Last").unwrap();
    const copy = p.duplicate(a).unwrap();
    expect(p.blocks().map((x) => [x.md, x.depth, x.checked])).toEqual([
      ["Parent", 0, true],
      ["Child", 1, false],
      ["Parent", 0, true],
      ["Child", 1, false],
      ["Last", 0, false],
    ]);
    expect(copy).not.toBe(a);
    const c = p.turnInto(z, Kind.Callout, 2).unwrap();
    expect([p.kind(z).unwrap(), c.at]).toEqual([Kind.Callout, 2]);
    expect(p.text(z).unwrap().toString()).toBe("Last");
  });

  test("every kind in the registry has a label and its own words", () => {
    for (const k of KINDS) {
      expect(k.label.length).toBeGreaterThan(0);
      expect(storedKind(k.kind)).toBe(k.kind);
      expect(k.words).toBe(k.words.toLowerCase());
    }
    expect(KINDS.every((k) => k.kind !== Kind.Embed)).toBe(true);
  });
});

describe("Page (added for the spec)", () => {
  test("the spec's other shortcuts: ###, *, [ ], [x], ``` alone", () => {
    const p = new Page(doc(1));
    for (const [typed, kind, checked] of [
      ["### ", Kind.H3, false],
      ["* ", Kind.Bullet, false],
      ["[ ] ", Kind.Todo, false],
      ["[x] ", Kind.Todo, true],
      ["```", Kind.Code, false],
    ] as const) {
      const b = p.append(Kind.Paragraph, "").unwrap();
      expect(p.typed(b, typed).unwrap()).toEqual({ block: b, at: 0 });
      expect(p.kind(b).unwrap()).toBe(kind);
      expect(p.blocks().find((x) => x.id === b)?.checked).toBe(checked);
      expect(p.text(b).unwrap().toString()).toBe("");
    }
  });

  test("a shortcut only fires at the start: text before it stays text", () => {
    const p = new Page(doc(1));
    const b = p.append(Kind.Paragraph, "").unwrap();
    expect(p.typed(b, "a # ").unwrap()).toBeUndefined();
    expect(p.kind(b).unwrap()).toBe(Kind.Paragraph);
  });

  test("an unknown block id is a value, not a throw", () => {
    const p = new Page(doc(1));
    const r = p.enter("99@1", 0);
    expect(r.isErr() && r.error._tag).toBe("UnknownBlock");
    expect(p.enter("not an id", 0).isErr()).toBe(true);
  });

  test("move before reorders, and to the end with no target", () => {
    const p = new Page(doc(1));
    const a = p.append(Kind.Paragraph, "a").unwrap();
    const b = p.append(Kind.Paragraph, "b").unwrap();
    p.append(Kind.Paragraph, "c").unwrap();
    p.moveBefore(b, a).unwrap();
    expect(texts(p)).toEqual(["b", "a", "c"]);
    p.moveBefore(b, undefined).unwrap();
    expect(texts(p)).toEqual(["a", "c", "b"]);
  });

  test("deleting every block leaves one empty paragraph to type in", () => {
    const p = new Page(doc(1));
    const a = p.append(Kind.Paragraph, "a").unwrap();
    const b = p.append(Kind.Paragraph, "b").unwrap();
    const c = p.deleteBlocks([a, b]).unwrap();
    expect(texts(p)).toEqual([""]);
    expect(c.block).toBe(p.blocks()[0]!.id);
  });
});
