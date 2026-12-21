import type { DocAddress, DocHead } from "@syncmesh/engine";
import type { DocColumns, Hlc, KeyedRecord, PeerId } from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";
import type { Identity, PageCheckpoint, PageDocs } from "@syncmesh/wire";

import { docKey, docRow } from "@syncmesh/engine";
import { docLineage } from "@syncmesh/kernel";
import { decodeCheckpoint } from "@syncmesh/wire";

import type { DocsEngine, ProducedCheckpoint } from "./materialise.js";

/**
 * The documents behind snapshot pages (RFC-0023 §5.5, §8.4; E30 P5): a checkpoint for each
 * document of the rows a page carries, and the install of the ones a joiner takes, so a device
 * joining by state is handed its documents by the transport rather than by the app.
 *
 * @module
 */

/** What the pages are built and installed through: the runtime's own checkpoint and install. */
export interface PageDocsDeps {
  readonly engine: DocsEngine;
  readonly docs: DocColumns;
  /** Whether this device holds the adapter a head names, and so can checkpoint its document. */
  readonly canOpen: (head: DocHead) => boolean;
  readonly checkpoint: (
    address: DocAddress,
    producer: Identity,
    at: Hlc,
  ) => Promise<Result<ProducedCheckpoint, unknown>>;
  readonly install: (
    wire: Uint8Array,
    producer: PeerId,
    snapshot: Uint8Array,
    address: DocAddress,
  ) => Promise<Result<unknown, unknown>>;
  /** The stamp a checkpoint is signed at. */
  readonly at: () => Hlc;
}

/**
 * The two halves a join exchange takes (`SnapshotDocs` in `@syncmesh/transport`), signing as
 * `producer`.
 *
 * Serving checkpoints every document of the page's rows this device holds a head for — anything
 * folded at all — materialising it first, as {@link produceCheckpoint} does. One whose adapter is
 * missing here, or whose checkpoint fails (operations pending, a sealed partition with no key),
 * leaves the page `complete: false`.
 *
 * Installing runs each checkpoint whose producer may edit its row (`engine.mayEditDoc`, as for a
 * provisional install) through `install` — the full check of {@link installCheckpoint},
 * version re-derived from the bytes — and answers whether every document of the rows that names a
 * lineage came with a checkpoint, and every document's head now covers at least what its
 * checkpoint covers, on the lineage it was of. A checkpoint refused because this
 * device already holds a newer snapshot still counts: the head is past it.
 */
export function createPageDocs(deps: PageDocsDeps, producer: Identity) {
  const { engine, docs } = deps;
  return {
    serve: async (rows: readonly KeyedRecord[]): Promise<PageDocs> => {
      const checkpoints: PageCheckpoint[] = [];
      let complete = true;
      for (const { table, key } of rows)
        for (const column of docs.get(table)?.keys() ?? []) {
          // each document's head by its key: a page's rows, never every document held
          const read = await engine.docHead({ table, key, column });
          if (read.isErr()) return { checkpoints: [], complete: false };
          const head = read.value;
          if (head === undefined) continue;
          if (!deps.canOpen(head)) {
            complete = false;
            continue;
          }
          const made = await deps.checkpoint({ table, key, column }, producer, deps.at());
          if (made.isErr()) {
            complete = false;
            continue;
          }
          const { signed, snapshot } = made.value;
          checkpoints.push({ producer: producer.peerId, checkpoint: signed.wire, snapshot });
        }
      return { checkpoints, complete };
    },
    install: async (
      rows: readonly KeyedRecord[],
      checkpoints: readonly PageCheckpoint[],
    ): Promise<boolean> => {
      const claimed = checkpoints.flatMap(({ producer: by, checkpoint, snapshot }) => {
        const decoded = decodeCheckpoint(checkpoint, by);
        return decoded.isOk()
          ? [{ by, checkpoint, snapshot, claim: decoded.value.checkpoint }]
          : [];
      });
      // a producer that may not edit the row does not vouch for its document (§7.3, §11)
      const trusted: typeof claimed = [];
      for (const entry of claimed) {
        const may = await engine.read(
          () => engine.mayEditDoc(entry.by, entry.claim),
          docRow(entry.claim),
        );
        if (may.isOk()) trusted.push(entry);
      }
      for (const { by, checkpoint, snapshot, claim } of trusted) {
        const { table, key, column } = claim;
        await deps.install(checkpoint, by, snapshot, { table, key, column });
      }
      if (trusted.length < checkpoints.length) return false;
      // every document a row names a lineage for came with a checkpoint: a page's `complete` is
      // the sender's word, and one left out would lose the updates a floor removed
      const carried = new Set(claimed.map(({ claim }) => docKey(claim)));
      const named = rows.flatMap(({ table, key, record }) =>
        [...(docs.get(table)?.keys() ?? [])].flatMap((column) =>
          docLineage(record, column) === undefined ? [] : [docKey({ table, key, column })],
        ),
      );
      if (!named.every((doc) => carried.has(doc))) return false;
      for (const { claim } of claimed) {
        const head = (await engine.docHead(claim)).unwrapOr(undefined);
        if (head === undefined || head.version === undefined || head.lineage !== claim.lineage)
          return false;
        const behind = [...claim.covers].some(
          ([author, seq]) => (head.covers.get(author) ?? 0) < seq,
        );
        if (behind) return false;
      }
      return true;
    },
  };
}
