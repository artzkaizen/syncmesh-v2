import type { LoroDoc, LoroMap, LoroTree, TreeID } from "loro-crdt";

import { Result } from "@syncmesh/result";
import { LoroText } from "loro-crdt";

import type { Caret, Parent } from "./block.js";

import { LoroRefused, Unknown, UnknownBlock, type BlockError } from "./block.js";
import { Kind, META, TREE, storedKind } from "./kinds.js";

export const kindIn = (meta: LoroMap): Kind => storedKind(meta.get(META.kind)) ?? Kind.Paragraph;

export const textIn = (meta: LoroMap): LoroText | undefined => {
  const v = meta.get(META.md);
  return v instanceof LoroText ? v : undefined;
};

/** The page's tree and the moves every edit is made of; {@link Page} is the surface over it. */
export class BlockTree {
  readonly doc: LoroDoc;
  protected readonly tree: LoroTree;

  constructor(doc: LoroDoc) {
    this.doc = doc;
    this.tree = doc.getTree(TREE);
    this.tree.enableFractionalIndex(0);
  }

  /** Runs one operation; an unknown block or a Loro refusal becomes a value. */
  protected op<T>(fn: () => Awaited<T>): Result<T, BlockError> {
    return Result.try({
      try: fn,
      catch: (cause) =>
        cause instanceof Unknown
          ? new UnknownBlock({ block: cause.block, message: `no block ${cause.block}` })
          : new LoroRefused({ message: cause instanceof Error ? cause.message : String(cause) }),
    });
  }

  protected live(id: TreeID): boolean {
    return Result.try(() => this.tree.has(id) && !this.tree.isNodeDeleted(id)).unwrapOr(false);
  }

  protected id(block: string): TreeID {
    if (!/^\d+@\d+$/.test(block)) throw new Unknown(block);
    // SAFETY: matched Loro's `counter@peer` shape; `live` checks it names a node of this tree
    const id = block as TreeID;
    if (!this.live(id)) throw new Unknown(block);
    return id;
  }

  protected meta(id: TreeID): LoroMap {
    const node = this.tree.getNodeByID(id);
    if (node === undefined) throw new Unknown(id);
    return node.data;
  }

  protected textOf(id: TreeID): LoroText {
    const meta = this.meta(id);
    return textIn(meta) ?? meta.setContainer(META.md, new LoroText());
  }

  protected create(parent: Parent, index: number, kind: Kind, md: string): TreeID {
    const node = this.tree.createNode(parent, index);
    const meta = node.data;
    meta.set(META.kind, kind);
    const text = meta.setContainer(META.md, new LoroText());
    if (md.length > 0) text.insert(0, md);
    return node.id;
  }

  protected atomicAfter(after: TreeID, kind: Kind, reference: string | undefined): Caret {
    const [parent, index] = this.slotAfter(after);
    const id = this.create(parent, index, kind, "");
    if (reference !== undefined) this.meta(id).set(META.ref, reference);
    return { block: this.create(parent, index + 1, Kind.Paragraph, ""), at: 0 };
  }

  protected children(parent: Parent): TreeID[] {
    const nodes =
      parent === undefined ? this.tree.roots() : this.tree.getNodeByID(parent)?.children();
    return (nodes ?? []).map((n) => n.id);
  }

  protected rootsWithout(id: TreeID): number {
    const roots = this.children(undefined);
    return roots.includes(id) ? roots.length - 1 : roots.length;
  }

  protected parent(id: TreeID): Parent {
    return this.tree.getNodeByID(id)?.parent()?.id;
  }

  protected depth(id: TreeID): number {
    let d = 0;
    let at = this.parent(id);
    while (at !== undefined) {
      d += 1;
      at = this.parent(at);
    }
    return d;
  }

  protected siblings(id: TreeID): TreeID[] {
    return this.children(this.parent(id));
  }

  /** The parent and index the block sits at. */
  protected slotOf(id: TreeID): [Parent, number] {
    const index = this.tree.getNodeByID(id)?.index();
    if (index === undefined || index === null) throw new Unknown(id);
    return [this.parent(id), index];
  }

  protected slotAfter(id: TreeID): [Parent, number] {
    const [p, i] = this.slotOf(id);
    return [p, i + 1];
  }

  protected previousSibling(id: TreeID): TreeID | undefined {
    const s = this.siblings(id);
    const i = s.indexOf(id);
    return i > 0 ? s[i - 1] : undefined;
  }

  protected nextSibling(id: TreeID): TreeID | undefined {
    const s = this.siblings(id);
    const i = s.indexOf(id);
    return i >= 0 ? s[i + 1] : undefined;
  }

  protected lastDescendant(id: TreeID): TreeID {
    let at = id;
    for (;;) {
      const last = this.children(at).at(-1);
      if (last === undefined) return at;
      at = last;
    }
  }

  /** The block drawn just above, depth-first. */
  protected previousInOrder(id: TreeID): TreeID | undefined {
    const prev = this.previousSibling(id);
    return prev === undefined ? this.parent(id) : this.lastDescendant(prev);
  }

  /** The block drawn just below, depth-first. */
  protected nextInOrder(id: TreeID): TreeID | undefined {
    const first = this.children(id)[0];
    if (first !== undefined) return first;
    let at: TreeID | undefined = id;
    while (at !== undefined) {
      const next = this.nextSibling(at);
      if (next !== undefined) return next;
      at = this.parent(at);
    }
    return undefined;
  }
  protected outdentId(id: TreeID) {
    const parent = this.parent(id);
    if (parent === undefined) return;
    const siblings = this.children(parent);
    const at = siblings.indexOf(id);
    const below = siblings.slice(at < 0 ? siblings.length : at + 1);
    const [grand, index] = this.slotAfter(parent);
    this.tree.move(id, grand, index);
    let n = this.children(id).length;
    for (const s of below) {
      this.tree.move(s, id, n);
      n += 1;
    }
  }

  protected setKindId(id: TreeID, kind: Kind) {
    const meta = this.meta(id);
    meta.set(META.kind, kind);
    if (kind !== Kind.Todo) meta.delete(META.checked);
  }

  protected replaceId(id: TreeID, from: number, to: number, withText: string): Caret {
    const text = this.textOf(id);
    const len = text.length;
    const start = Math.min(Math.max(0, from), len);
    const end = Math.min(Math.max(to, start), len);
    if (end > start) text.delete(start, end - start);
    if (withText.length > 0) text.insert(start, withText);
    return { block: id, at: start + withText.length };
  }
}
