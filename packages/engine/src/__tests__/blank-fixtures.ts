import type { Change, CellValue, SyncEvent } from "@syncmesh/kernel";

import { eventId } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { createIdentity, issueBlank, signEvent } from "@syncmesh/wire";

import type { Engine } from "../engine.js";
import type { StoredEvent } from "../store.js";

import { tableDigests } from "../digest.js";
import { CREATE, NOTES, column, hlcAt, key, row, seq } from "./fixtures.js";

/** The key holder, two authors and a stranger: who signs what in a test of blanks. */
export const HOLDER = createIdentity(seed(1)).unwrap();
export const ADA = createIdentity(seed(2)).unwrap();
export const BOB = createIdentity(seed(3)).unwrap();
export const STRANGER = createIdentity(seed(4)).unwrap();

/** One signed write by `author`, its `n`th, stamped at `ms`. */
export const write = (
  author: typeof ADA,
  n: number,
  ms: number,
  changes: readonly Change[],
): StoredEvent => {
  const event: SyncEvent = {
    v: 1,
    id: eventId(author.peerId, seq(n)),
    peerId: author.peerId,
    seqNum: seq(n),
    hlc: hlcAt(ms),
    procedure: CREATE,
    changes,
  };
  const { core, sig } = signEvent(event, author);
  return { event, core, sig };
};

export const insert = (id: string, values: Record<string, CellValue>): Change => ({
  kind: "insert",
  table: NOTES,
  key: key(id),
  row: row({ id, ...values }),
});
export const update = (id: string, values: Record<string, CellValue>): Change => ({
  kind: "update",
  table: NOTES,
  key: key(id),
  patch: row(values),
});
export const remove = (id: string): Change => ({ kind: "delete", table: NOTES, key: key(id) });

/** The blank of `entry`, signed by the key holder unless a test forges one. */
export const ruleOut = (entry: StoredEvent, by = HOLDER): StoredEvent => {
  const { event, core, sig } = issueBlank(by, entry.event, {
    reason: "refused",
    tag: "NotAllowed",
  });
  return { event, core, sig };
};

export const body = (engine: Engine, id: string) => engine.row(NOTES, key(id))?.get(column("body"));

/** Every table's digest as one line: two devices that show the same rows print the same. */
export const digest = (engine: Engine) =>
  [...tableDigests(engine.state())].map(([table, sum]) => `${table}:${sum}`).join();
