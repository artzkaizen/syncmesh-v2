import { expect, test } from "bun:test";
import { LoroDoc } from "loro-crdt";

import { Kind, Page } from "../index.js";

/** The editor's budget is 16 ms a keystroke for everything; the model gets well under 1 ms of it. */
test("on a 300-block page, typed() + enter() average under 1 ms", () => {
  const doc = new LoroDoc();
  doc.setPeerId(1);
  const page = new Page(doc);
  for (let i = 0; i < 300; i++)
    page.append(Kind.Paragraph, `Block ${i} with some text in it`).unwrap();
  doc.commit();
  const middle = page.blocks()[150]!.id;

  const rounds = 200;
  let block = middle;
  const start = Bun.nanoseconds();
  for (let i = 0; i < rounds; i++) {
    const md = page.text(block).unwrap().toString();
    page.typed(block, `${md}x`).unwrap();
    block = page.enter(block, md.length + 1).unwrap().block;
    doc.commit();
  }
  const perStepMs = (Bun.nanoseconds() - start) / rounds / 1e6;
  console.log(
    `typed + enter: ${perStepMs.toFixed(3)} ms per step (${page.blocks().length} blocks)`,
  );
  expect(perStepMs).toBeLessThan(1);
});
