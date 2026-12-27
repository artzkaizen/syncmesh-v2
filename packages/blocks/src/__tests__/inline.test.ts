import { describe, expect, test } from "bun:test";

import { inline, type Segment } from "../inline.js";

/** Compact view: `text` for syntax as `‹text›`, marks and refs after a colon. */
const view = (segments: readonly Segment[]) =>
  segments.map((s) => {
    if (s.syntax) return `‹${s.text}›`;
    const tags = [
      ...s.marks,
      ...(s.link === undefined ? [] : [`link=${s.link}`]),
      ...(s.record === undefined
        ? []
        : [`record=${s.record.id}${s.record.block === undefined ? "" : `#${s.record.block}`}`]),
      ...(s.page === undefined
        ? []
        : [
            `page=${s.page.target}${s.page.block === undefined ? "" : `#${s.page.block}`}${s.page.alias === undefined ? "" : `|${s.page.alias}`}`,
          ]),
    ];
    return tags.length === 0 ? s.text : `${s.text}:${tags.join(",")}`;
  });

describe("inline", () => {
  test("segments cover the source exactly, with offsets in UTF-16", () => {
    for (const md of ["", "plain", "a **b** _c_ ~~d~~ `e` [f](g) DOC-7K3F9M [[P|q]] 😀 ==h=="]) {
      const s = inline(md);
      expect(s.map((x) => x.text).join("")).toBe(md);
      let at = 0;
      for (const x of s) {
        expect(x.from).toBe(at);
        expect(x.to).toBe(at + x.text.length);
        at = x.to;
      }
    }
  });

  test("bold, italic, strike, highlight and code", () => {
    expect(view(inline("a **b** *c* _d_ ~~e~~ ==f== `g`"))).toEqual([
      "a ",
      "‹**›",
      "b:bold",
      "‹**›",
      " ",
      "‹*›",
      "c:italic",
      "‹*›",
      " ",
      "‹_›",
      "d:italic",
      "‹_›",
      " ",
      "‹~~›",
      "e:strike",
      "‹~~›",
      " ",
      "‹==›",
      "f:highlight",
      "‹==›",
      " ",
      "‹`›",
      "g:code",
      "‹`›",
    ]);
  });

  test("marks nest, and code keeps its inside literal", () => {
    expect(view(inline("**bold _both_**"))).toEqual([
      "‹**›",
      "bold :bold",
      "‹_›",
      "both:bold,italic",
      "‹_›",
      "‹**›",
    ]);
    expect(view(inline("`**not** DOC-7K3F9M`"))).toEqual(["‹`›", "**not** DOC-7K3F9M:code", "‹`›"]);
  });

  test("an unclosed or space-padded delimiter is just text", () => {
    expect(view(inline("2 * 3 * 4"))).toEqual(["2 * 3 * 4"]);
    expect(view(inline("**open"))).toEqual(["**open"]);
    expect(view(inline("snake_case_name"))).toEqual(["snake_case_name"]);
  });

  test("links", () => {
    expect(view(inline("see [the **docs**](https://x.dev) now"))).toEqual([
      "see ",
      "‹[›",
      "the :link=https://x.dev",
      "‹**›",
      "docs:bold,link=https://x.dev",
      "‹**›",
      "‹](https://x.dev)›",
      " now",
    ]);
  });

  test("record ids become references, with an optional block anchor", () => {
    expect(view(inline("Fix TCK-4HX9R2QM7BZK1VNA per DOC-7K3F9M#12@3."))).toEqual([
      "Fix ",
      "TCK-4HX9R2QM7BZK1VNA:record=TCK-4HX9R2QM7BZK1VNA",
      " per ",
      "DOC-7K3F9M#12@3:record=DOC-7K3F9M#12@3",
      ".",
    ]);
    // inside a word, lower case, a counted number, or a letter Crockford never writes: not an id
    expect(view(inline("xTCK-4HX9R2 tck-4hx9r2 TCK-201 TCK-4HU9R2"))).toEqual([
      "xTCK-4HX9R2 tck-4hx9r2 TCK-201 TCK-4HU9R2",
    ]);
  });

  test("wiki links: page, block and alias", () => {
    expect(view(inline("[[Onboarding]] [[Runbook#3@1|the runbook]]"))).toEqual([
      "‹[[›",
      "Onboarding:page=Onboarding",
      "‹]]›",
      " ",
      "‹[[›",
      "Runbook#3@1|the runbook:page=Runbook#3@1|the runbook",
      "‹]]›",
    ]);
  });
});
