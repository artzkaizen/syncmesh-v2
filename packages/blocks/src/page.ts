import type { Result } from "@syncmesh/result";
import type { LoroText, LoroTree, TreeID } from "loro-crdt";

import type { Block, BlockError, Caret, Parent } from "./block.js";

import { Kind, META, isAtomic } from "./kinds.js";
import { kindIn, textIn } from "./tree.js";
import { Typing } from "./typing.js";

/**
 * The page's blocks over one Loro document, kept in a syncmesh `loro@1` doc column — a 1:1 port
 * of `crates/syncmesh-blocks`.
 *
 * Layout:
 * - the tree `blocks`; its roots are the page's top-level blocks in order, a node's children are
 *   the blocks indented under it;
 * - each node's meta map holds `md` (a `LoroText`, the block's inline Markdown source), `kind`
 *   (a {@link Kind} name) and, when they apply, `checked` (todo) and `ref` (an embedded record id).
 *
 * The kind lives beside the text, not in it: `# ` typed at the start of a paragraph turns the
 * block into a heading and the two characters are removed, as in Notion. The text holds only
 * inline Markdown (bold, links, record ids).
 *
 * Offsets are UTF-16 code units (a JS string's own). Every operation returns the {@link Caret}
 * the view should place next, so the view never guesses where the caret went.
 *
 * Nothing here commits: the caller commits each user step (`doc.commit()`), and the document
 * runtime (`@syncmesh/docs`) flushes it as an event.
 */
export class Page extends Typing {
  // ---- reading ----

  /** Every block, depth-first, as the view draws them. */
  blocks(): Block[] {
    const out: Block[] = [];
    const walk = (nodes: ReturnType<LoroTree["roots"]>, depth: number) => {
      let number = 0;
      for (const node of nodes) {
        const meta = node.data;
        const kind = kindIn(meta);
        number = kind === Kind.Number ? number + 1 : 0;
        const reference = meta.get(META.ref);
        out.push({
          id: node.id,
          kind,
          depth,
          md: textIn(meta)?.toString() ?? "",
          checked: meta.get(META.checked) === true,
          /* oxlint-disable-next-line anti-slop/no-runtime-typeof -- a meta value is read at its runtime shape */
          ...(typeof reference === "string" && { reference }),
          number: kind === Kind.Number ? number : 0,
        });
        walk(node.children() ?? [], depth + 1);
      }
    };
    walk(this.tree.roots(), 0);
    return out;
  }

  /** The block's text, for reading or for an edit the caller makes itself. */
  text(block: string): Result<LoroText, BlockError> {
    return this.op(() => this.textOf(this.id(block)));
  }

  kind(block: string): Result<Kind, BlockError> {
    return this.op(() => kindIn(this.meta(this.id(block))));
  }

  // ---- building ----

  /** Appends a top-level block (seeding, tests, "click below the last block"). */
  append(kind: Kind, md: string): Result<TreeID, BlockError> {
    return this.op(() => this.create(undefined, this.tree.roots().length, kind, md));
  }

  /** Appends a block as the last child of `parent` (seeding nested lists). */
  appendChild(parent: string, kind: Kind, md: string): Result<TreeID, BlockError> {
    return this.op(() => {
      const p = this.id(parent);
      return this.create(p, this.children(p).length, kind, md);
    });
  }

  /**
   * Inserts an atomic block (a rule, a record card) after `after`; the caret goes to a new empty
   * paragraph below it, as in Notion.
   */
  insertAtomicAfter(after: string, kind: Kind, reference?: string): Result<Caret, BlockError> {
    return this.op(() => this.atomicAfter(this.id(after), kind, reference));
  }

  // ---- structure ----

  /** Tab: the block becomes the last child of the sibling above it. No sibling above: unchanged. */
  indent(block: string): Result<boolean, BlockError> {
    return this.op(() => {
      const id = this.id(block);
      const prev = this.previousSibling(id);
      if (prev === undefined) return false;
      this.tree.move(id, prev, this.children(prev).length);
      return true;
    });
  }

  /**
   * Shift-Tab: the block moves out to just after its parent; the siblings below it come along as
   * its children, so the visible order never changes.
   */
  outdent(block: string): Result<boolean, BlockError> {
    return this.op(() => {
      const id = this.id(block);
      if (this.depth(id) === 0) return false;
      this.outdentId(id);
      return true;
    });
  }

  setKind(block: string, kind: Kind): Result<void, BlockError> {
    return this.op(() => this.setKindId(this.id(block), kind));
  }

  setChecked(block: string, checked: boolean): Result<void, BlockError> {
    return this.op(() => this.meta(this.id(block)).set(META.checked, checked));
  }

  /**
   * Replaces the UTF-16 range `from..to` of the block's text with `with`; the caret lands after
   * it. What a menu choice does to the `/query` or `@query` that opened it.
   */
  replace(block: string, from: number, to: number, withText: string): Result<Caret, BlockError> {
    return this.op(() => this.replaceId(this.id(block), from, to, withText));
  }

  /**
   * A `/` menu choice. The `/query` in `from..to` goes; then a block left empty becomes `kind`,
   * and one that still has text gets a new `kind` block below it. A rule takes no text, so the
   * caret goes to a paragraph after it.
   */
  slash(block: string, from: number, to: number, kind: Kind): Result<Caret, BlockError> {
    return this.op(() => this.slashId(this.id(block), from, to, kind));
  }

  protected slashId(id: TreeID, from: number, to: number, kind: Kind): Caret {
    const stay = this.replaceId(id, from, to, "");
    const empty = this.textOf(id).length === 0;
    if (kind === Kind.Divider) {
      if (!empty) return this.atomicAfter(id, kind, undefined);
      this.setKindId(id, kind);
      const [parent, index] = this.slotAfter(id);
      return { block: this.create(parent, index, Kind.Paragraph, ""), at: 0 };
    }
    // an embed is made from a record, not from the menu
    if (isAtomic(kind)) return stay;
    if (empty) {
      this.setKindId(id, kind);
      return { block: id, at: 0 };
    }
    const [parent, index] = this.slotAfter(id);
    return { block: this.create(parent, index, kind, ""), at: 0 };
  }

  /** A new empty `kind` block just below `block` (and what is nested under it): the `+` in the gutter. */
  insertAfter(block: string, kind: Kind): Result<Caret, BlockError> {
    return this.op(() => {
      const id = this.id(block);
      if (isAtomic(kind)) return this.atomicAfter(id, kind, undefined);
      const [parent, index] = this.slotAfter(id);
      return { block: this.create(parent, index, kind, ""), at: 0 };
    });
  }

  /** "Turn into": the block keeps its text and becomes `kind`. A rule drops the text. */
  turnInto(block: string, kind: Kind, at: number): Result<Caret, BlockError> {
    return this.op(() => {
      const id = this.id(block);
      if (isAtomic(kind)) return this.slashId(id, 0, Number.MAX_SAFE_INTEGER, kind);
      this.setKindId(id, kind);
      return { block: id, at: Math.min(at, this.textOf(id).length) };
    });
  }

  /** Copies a block and everything under it to just below it. Answers the copy's id. */
  duplicate(block: string): Result<TreeID, BlockError> {
    return this.op(() => {
      const id = this.id(block);
      const [parent, index] = this.slotAfter(id);
      return this.copyTo(id, parent, index);
    });
  }

  protected copyTo(from: TreeID, parent: Parent, index: number): TreeID {
    const meta = this.meta(from);
    const id = this.create(parent, index, kindIn(meta), this.textOf(from).toString());
    const to = this.meta(id);
    for (const key of [META.checked, META.ref]) {
      const v = meta.get(key);
      if (v !== undefined) to.set(key, v);
    }
    this.children(from).forEach((child, n) => this.copyTo(child, id, n));
    return id;
  }

  /** Moves a block (with its children) to just before `before`, or to the end when `undefined`. */
  moveBefore(block: string, before: string | undefined): Result<void, BlockError> {
    return this.op(() => {
      const id = this.id(block);
      if (before === undefined) {
        this.tree.move(id, undefined, this.rootsWithout(id));
        return;
      }
      const target = this.id(before);
      const node = this.tree.getNodeByID(id);
      const anchor = this.tree.getNodeByID(target);
      if (node !== undefined && anchor !== undefined) node.moveBefore(anchor);
    });
  }

  /** Moves a block to just after `after` (drag below a block). */
  moveAfter(block: string, after: string): Result<void, BlockError> {
    return this.op(() => {
      const node = this.tree.getNodeByID(this.id(block));
      const anchor = this.tree.getNodeByID(this.id(after));
      if (node !== undefined && anchor !== undefined) node.moveAfter(anchor);
    });
  }

  /**
   * Deletes blocks (a block selection's Backspace). The caret goes to the block before the first
   * one, at its end, or to a fresh paragraph when the page would be empty.
   */
  deleteBlocks(blocks: readonly string[]): Result<Caret, BlockError> {
    return this.op(() => {
      const ids = blocks.map((b) => this.id(b));
      const first = ids[0];
      const before = first === undefined ? undefined : this.previousInOrder(first);
      for (const id of ids) if (this.live(id)) this.tree.delete(id);
      if (before !== undefined && this.live(before) && !isAtomic(kindIn(this.meta(before))))
        return { block: before, at: this.textOf(before).length };
      const root = this.tree.roots()[0];
      return root === undefined
        ? { block: this.create(undefined, 0, Kind.Paragraph, ""), at: 0 }
        : { block: root.id, at: 0 };
    });
  }

  // ---- navigation (the view asks; nothing changes) ----

  /** The text block above or below in reading order, skipping rules and cards. */
  neighbour(block: string, down: boolean): Result<TreeID | undefined, BlockError> {
    return this.op(() => {
      let id = this.id(block);
      for (;;) {
        const next = down ? this.nextInOrder(id) : this.previousInOrder(id);
        if (next === undefined) return undefined;
        if (!isAtomic(kindIn(this.meta(next)))) return next;
        id = next;
      }
    });
  }
}
