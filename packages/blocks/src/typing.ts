import type { Result } from "@syncmesh/result";
import type { TreeID } from "loro-crdt";

import type { BlockError, Caret } from "./block.js";

import { Kind, META, PREFIXES, continued, isAtomic, isList } from "./kinds.js";
import { spliceTo } from "./splice.js";
import { BlockTree, kindIn } from "./tree.js";

/** What a keystroke does to a block: typing, Enter, Backspace and Delete at its edges. */
export class Typing extends BlockTree {
  /**
   * The text field's whole new value: applied as the smallest splice (common prefix and suffix
   * kept), so a concurrent edit elsewhere in the block survives. Then the Markdown shortcuts.
   * Returns the caret only when a shortcut moved it.
   */
  typed(block: string, value: string): Result<Caret | undefined, BlockError> {
    return this.op(() => {
      const id = this.id(block);
      spliceTo(this.textOf(id), value);
      return this.shortcut(id);
    });
  }

  /**
   * `# `, `## `, `### `, `- `, `* `, `1. `, `[] `, `[ ] `, `[x] `, `> `, ` ``` ` (or ` ``` ` alone) at
   * the start of a paragraph turn it into that kind and the prefix goes; `---` alone becomes a rule.
   */
  protected shortcut(id: TreeID): Caret | undefined {
    const meta = this.meta(id);
    if (kindIn(meta) !== Kind.Paragraph) return undefined;
    const text = this.textOf(id);
    const s = text.toString();
    if (s === "---") {
      text.delete(0, text.length);
      meta.set(META.kind, Kind.Divider);
      const [parent, index] = this.slotAfter(id);
      return { block: this.create(parent, index, Kind.Paragraph, ""), at: 0 };
    }
    if (s === "```") {
      text.delete(0, text.length);
      meta.set(META.kind, Kind.Code);
      return { block: id, at: 0 };
    }
    for (const [prefix, kind, checked] of PREFIXES) {
      if (!s.startsWith(prefix)) continue;
      text.delete(0, prefix.length);
      meta.set(META.kind, kind);
      if (checked) meta.set(META.checked, true);
      return { block: id, at: 0 };
    }
    return undefined;
  }

  // ---- Enter ----

  /**
   * Enter at `at`. An empty list item or quote stops being one (outdenting first when nested);
   * otherwise the text after the caret moves into a new block below, and the caret follows it.
   */
  enter(block: string, at: number): Result<Caret, BlockError> {
    return this.op(() => {
      const id = this.id(block);
      const meta = this.meta(id);
      const kind = kindIn(meta);
      const text = this.textOf(id);
      const len = text.length;
      const caret = Math.min(Math.max(0, at), len);

      if (len === 0 && (isList(kind) || kind === Kind.Quote)) {
        if (this.depth(id) > 0) this.outdentId(id);
        else {
          meta.set(META.kind, Kind.Paragraph);
          meta.delete(META.checked);
        }
        return { block: id, at: 0 };
      }

      // Enter at the very start of a non-empty block: a new empty block above, the caret stays
      // with this text (Notion's behaviour; the text keeps its id, links and comments).
      if (caret === 0 && len > 0) {
        const [parent, index] = this.slotOf(id);
        this.create(parent, index, isList(kind) ? kind : Kind.Paragraph, "");
        return { block: id, at: 0 };
      }

      const tail = text.slice(caret, len);
      if (caret < len) text.delete(caret, len - caret);
      // A block with children: the new block becomes their first sibling inside, so Enter in a
      // list item with sub-items lands where the eye expects (a toggle's title is the exception).
      const hasChildren = this.children(id).length > 0;
      const created =
        hasChildren && kind !== Kind.Toggle
          ? this.create(id, 0, continued(kind), tail)
          : this.create(...this.slotAfter(id), continued(kind), tail);
      return { block: created, at: 0 };
    });
  }

  // ---- Backspace at the start ----

  /**
   * Backspace with the caret at offset 0. In order: a styled block becomes a paragraph; an
   * indented one moves out a level; otherwise it joins the previous block's text and the caret
   * sits at the join. `undefined` at the very top of the page (nothing to do).
   */
  backspaceAtStart(block: string): Result<Caret | undefined, BlockError> {
    return this.op(() => this.backspace(this.id(block)));
  }

  protected backspace(id: TreeID): Caret | undefined {
    const meta = this.meta(id);
    const kind = kindIn(meta);
    if (kind !== Kind.Paragraph && !isAtomic(kind)) {
      meta.set(META.kind, Kind.Paragraph);
      meta.delete(META.checked);
      return { block: id, at: 0 };
    }
    if (this.depth(id) > 0 && this.nextSibling(id) === undefined) {
      this.outdentId(id);
      return { block: id, at: 0 };
    }
    const prev = this.previousInOrder(id);
    if (prev === undefined) return undefined;
    if (isAtomic(kindIn(this.meta(prev)))) {
      // the rule or card above goes; the text stays where it is
      this.tree.delete(prev);
      return { block: id, at: 0 };
    }
    const prevText = this.textOf(prev);
    const join = prevText.length;
    const moved = this.textOf(id).toString();
    if (moved.length > 0) prevText.insert(join, moved);
    // the joined block's children keep their place: they move up to where it was
    const [parent, start] = this.slotOf(id);
    let index = start;
    for (const child of this.children(id)) {
      this.tree.move(child, parent, index + 1);
      index += 1;
    }
    this.tree.delete(id);
    return { block: prev, at: join };
  }

  /** Delete with the caret at the end: the next block's text joins this one. */
  deleteAtEnd(block: string): Result<Caret | undefined, BlockError> {
    return this.op(() => {
      const id = this.id(block);
      const next = this.nextInOrder(id);
      if (next === undefined) return undefined;
      const at = this.textOf(id).length;
      return this.backspace(next) === undefined ? undefined : { block: id, at };
    });
  }
}
