// End to end: a page of blocks in a syncmesh doc column, edited on two engines through the
// document runtime, converging, with a revert taking back only this device's step.
import type { ColumnName, Procedure, RowKey, TableName } from "@syncmesh/kernel";
import type { LoroDoc } from "loro-crdt";

import { createDocuments } from "@syncmesh/docs";
import {
  createEngine,
  createLink,
  createMemoryEventStore,
  createMemoryStateStore,
  createValidator,
} from "@syncmesh/engine";
import { createHlcClock, parsePartitionKey, parsePeerId } from "@syncmesh/kernel";
import { LORO_ID, loro } from "@syncmesh/loro";
import { panic } from "@syncmesh/result";
import { partition, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import { expect, test } from "bun:test";

import { Kind, Page } from "../index.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- fixture names */
const PAGES = "pages" as TableName;
const BODY = "body" as ColumnName;
const ID = "id" as ColumnName;
const P1 = "p1" as RowKey;
const EDIT = "pages.edit" as Procedure;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
const W1 = parsePartitionKey("workspace:w1").unwrap();
const DOC = { table: PAGES, key: P1, column: BODY };
const DOCS = new Map([[PAGES, new Map([[BODY, LORO_ID]])]]);
const FAST = {
  idle: Temporal.Duration.from({ milliseconds: 5 }),
  max: Temporal.Duration.from({ milliseconds: 20 }),
};

const schema = syncSchema({
  tables: {
    pages: {
      columns: { id: t.text().primaryKey(), body: t.blob().nullable() },
      partition: partition("workspace"),
      allow: ({ allow }) => ({ $default: allow }),
    },
  },
});
const validate = createValidator({ schema, grantFor: null, docs: DOCS });

const node = (n: number) => {
  let ms = 1_700_000_000_000 + n * 1000;
  const now = () => Temporal.Instant.fromEpochMilliseconds((ms += 1));
  const engine = createEngine({
    peerId: parsePeerId(String(n).repeat(64)).unwrap(),
    clock: createHlcClock({ now }),
    store: createMemoryEventStore(),
    stateStore: createMemoryStateStore(),
    validate,
    docs: DOCS,
    docAdapters: new Set([LORO_ID]),
    undoDepth: 8,
  });
  const documents = createDocuments({
    engine,
    adapters: [loro()],
    docs: DOCS,
    procedure: EDIT,
    pacing: FAST,
    now,
  });
  return { engine, documents };
};

const until = async (check: () => boolean, ms = 3000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return check();
};

test("blocks edited through documents on two engines converge; a revert is per device", async () => {
  const a = node(1);
  const b = node(2);
  (
    await a.engine.mutate(EDIT, (tx) => tx.insert(PAGES, P1, new Map([[ID, "p1"]])), {
      partition: W1,
    })
  ).unwrap();
  const link = createLink(a.engine, b.engine);
  (await link.catchUp()).unwrap();

  const da = (await a.documents.open<LoroDoc>(DOC)).unwrap();
  const pa = new Page(da.value);
  const first = pa.append(Kind.Paragraph, "Hello brave new world").unwrap();
  da.value.commit();
  (await da.flush()).unwrap();
  await link.flush();
  const db = (await b.documents.open<LoroDoc>(DOC)).unwrap();
  const pb = new Page(db.value);
  expect(await until(() => pb.blocks().length === 1)).toBe(true);
  expect(pb.blocks().map((x) => x.md)).toEqual(["Hello brave new world"]);

  pa.enter(first, 12).unwrap(); // A splits
  da.value.commit();
  const split = (await da.flush()).unwrap();
  pb.typed(first, "# Hello brave new world").unwrap(); // B makes it a heading
  db.value.commit();
  (await db.flush()).unwrap();
  await link.flush();
  const outline = (p: Page) => p.blocks().map((x) => [x.md, x.kind]);
  expect(await until(() => JSON.stringify(outline(pa)) === JSON.stringify(outline(pb)))).toBe(true);
  expect(outline(pa)).toEqual([
    ["Hello brave ", Kind.H1],
    ["new world", Kind.Paragraph],
  ]);

  // A's split goes; B's heading stays
  (await a.documents.revert(split?.id ?? panic("the split was flushed as an event"))).unwrap();
  await link.flush();
  expect(await until(() => outline(pa).length === 1 && outline(pb).length === 1)).toBe(true);
  expect(outline(pa)).toEqual([["Hello brave new world", Kind.H1]]);
  expect(outline(pb)).toEqual(outline(pa));
  (await da.close()).unwrap();
  (await db.close()).unwrap();
  link.close();
});
