import type { OpLog } from "@syncmesh/docs/testing";
import type { PeerId, SyncEvent } from "@syncmesh/kernel";

import { append, oplog, values } from "@syncmesh/docs/testing";
import { eventStamp } from "@syncmesh/kernel";
import { Temporal } from "@syncmesh/temporal";

import type { RefusedEvent } from "./invariant.js";
import type { Ledger } from "./ledger.js";
import type { Device, World } from "./world.js";

import { column, key, row, table } from "./cells.js";
import { stampText } from "./ledger.js";
import { between, chance, pick } from "./random.js";
import { CONTENT, PAGE } from "./schema.js";

/**
 * The `docs` switch: a table with a document column, edited by every device while links fail.
 *
 * A page is made by one device and its document written into by any device that holds the row,
 * dark or not. Each write is in the ledger as an authored event, so the oracle holds every
 * device to it as it does to a row's. The check after heal is the document's own: a device whose
 * position covers a word's event reads that word, whether the event reached it or state did.
 */

/** A burst flushed at once: the schedule flushes each write itself. */
const PACING = {
  idle: Temporal.Duration.from({ milliseconds: 2 }),
  max: Temporal.Duration.from({ milliseconds: 10 }),
};

/** What a node of a `docs` run runs its documents with; nothing otherwise. */
export const documentsUnder = (docs: boolean) =>
  docs ? { documents: { adapters: [oplog()], pacing: PACING } } : {};

/** How many pages a run has: few, so several devices meet in each. */
const PAGES = 3;
const PAGES_TABLE = table(PAGE);
const address = (page: string) => ({ table: PAGES_TABLE, key: key(page), column: column(CONTENT) });

/** One word a device's flush said was written: the author and the sequence of the event that carries it. */
export interface WrittenWord {
  readonly author: PeerId;
  readonly seqNum: number;
  readonly eventId: string;
  /** This grow-only log depends on every word visible at append time. */
  readonly dependencies: readonly string[];
}

/** A page's event in the ledger, as a row's is: no cell to compare, and an event every device is held to. */
const authored = (device: Device, page: string, op: "insert" | "update", event: SyncEvent) =>
  ({
    kind: "authored",
    device: device.name,
    table: PAGE,
    key: page,
    op,
    values: {},
    stamp: stampText(eventStamp(event)),
    eventId: event.id,
    author: event.peerId,
    seqNum: event.seqNum,
  }) as const;

/** The words each page should hold: every one a device's flush said was written. */
export type Written = Map<string, Map<string, WrittenWord>>;

/** A page's row, made by the device that first writes into it. */
async function createPage(world: World, device: Device, page: string, ledger: Ledger) {
  const made = await device.mesh.engine.mutate(
    // SAFETY: a literal this package owns, as `schedule.ts` names its own
    "chaos.page" as never,
    (tx) => tx.insert(PAGES_TABLE, key(page), row({ id: page })),
    { partition: world.partition },
  );
  ledger.write(
    made.isOk()
      ? authored(device, page, "insert", made.value)
      : { kind: "note", text: `doc: ${device.name} could not make ${page}: ${made.error.message}` },
  );
  return made.isOk();
}

/**
 * One word written into one page's document, by a device chosen at random, as one doc change. A
 * device that does not hold the page's row yet makes nothing of it: a document lives on a row.
 */
export async function writeDocument(
  world: World,
  tick: number,
  random: () => number,
  ledger: Ledger,
  written: Written,
): Promise<void> {
  if (!chance(random, 0.7)) return;
  const device = pick(random, world.devices);
  const page = `p${String(between(random, 0, PAGES - 1))}`;
  const docs = device?.mesh.docs;
  if (device === undefined || docs === undefined) return;
  if (!written.has(page)) {
    if (!(await createPage(world, device, page, ledger))) return;
    written.set(page, new Map());
  }
  if (device.mesh.engine.row(PAGES_TABLE, key(page)) === undefined) return;
  const opened = await docs.open<OpLog>(address(page));
  if (opened.isErr()) {
    ledger.write({ kind: "note", text: `doc: ${device.name} could not open ${page}` });
    return;
  }
  const word = `${device.name}${String(tick)}`;
  const dependencies = values(opened.value.value);
  append(opened.value.value, word);
  const flushed = await opened.value.flush();
  await opened.value.close();
  const event = flushed.unwrapOr(undefined);
  if (event !== undefined) {
    written
      .get(page)
      ?.set(word, { author: event.peerId, seqNum: event.seqNum, eventId: event.id, dependencies });
    ledger.write(authored(device, page, "update", event));
  }
  ledger.write({
    kind: "note",
    text: `doc: ${device.name} wrote ${word} into ${page}: ${flushed.isOk() ? "ok" : flushed.error.message}`,
  });
}

/** The words a replica shows and those actually present but still waiting for a dependency. */
async function wordsOn(device: Device, page: string) {
  const opened = await device.mesh.docs?.open<OpLog>(address(page));
  const held = new Set<string>();
  const pending = new Set<string>();
  if (opened?.isOk()) {
    for (const word of values(opened.value.value)) held.add(word);
    for (const op of opened.value.value.waiting.values()) pending.add(op.v);
    await opened.value.close();
  }
  return { held, pending };
}

/** A waiting word is accounted for only if the invariant independently reports a missing prerequisite. */
export function blockedWord(
  word: string,
  words: ReadonlyMap<string, WrittenWord>,
  { held, pending }: Awaited<ReturnType<typeof wordsOn>>,
  refused: ReadonlySet<string>,
): boolean {
  if (!pending.has(word)) return false;
  return (
    words.get(word)?.dependencies.some((prior) => {
      const dependency = words.get(prior);
      return dependency !== undefined && !held.has(prior) && refused.has(dependency.eventId);
    }) === true
  );
}

/**
 * After heal: every device reads, in every page, each word whose event its own position covers,
 * and no word that was never written. Whether the device holds that event is the oracle's
 * question, asked of every authored event; this asks the one thing only a document can answer:
 * a device that says it is past an edit, by the event or by state taken in its place, has the
 * edit in the document. Answers how many device-and-page pairs read otherwise, each a violation,
 * and the report's line; nothing to say in a run with no document.
 */
export async function checkDocuments(
  world: World,
  written: Written,
  ledger: Ledger,
  refused: readonly RefusedEvent[],
): Promise<{ readonly failures: number; readonly said: readonly string[] }> {
  let failures = 0;
  let blocked = 0;
  for (const [page, words] of written) {
    for (const device of world.devices) {
      const at = (await device.mesh.engine.cursors()).unwrapOr(new Map<PeerId, number>());
      const read = await wordsOn(device, page);
      const { held, pending } = read;
      const denied = new Set(refused.filter((r) => r.device === device.name).map((r) => r.eventId));
      const owed = [...words].filter(([, write]) => (at.get(write.author) ?? 0) >= write.seqNum);
      const missing: string[] = [];
      for (const [word] of owed) {
        if (held.has(word)) continue;
        if (!blockedWord(word, words, read, denied)) missing.push(word);
        else {
          blocked += 1;
          ledger.write({
            kind: "note",
            text: `${device.name} holds ${page}/${word} pending a refused dependency`,
          });
        }
      }
      const unwritten = [...held, ...pending].filter((word) => !words.has(word));
      if (missing.length === 0 && unwritten.length === 0) continue;
      failures += 1;
      ledger.write({
        kind: "violation",
        check: "document",
        device: device.name,
        detail: `${page}: lacks [${missing.join(",")}] of the ${owed.length} word(s) its position covers, and holds [${unwritten.join(",")}] that nobody wrote`,
      });
    }
  }
  if (written.size === 0) return { failures, said: [] };
  const words = [...written.values()].reduce((n, page) => n + page.size, 0);
  return {
    failures,
    said: [
      `documents: ${written.size} page(s), ${words} word(s), ${blocked} pending a refused dependency, ${failures} device/page mismatch(es)`,
    ],
  };
}
