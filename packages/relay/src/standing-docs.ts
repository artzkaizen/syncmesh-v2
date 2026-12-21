import type { Coverage, Engine } from "@syncmesh/engine";
import type { KeyedRecord, PeerId } from "@syncmesh/kernel";
import type { TransportContext } from "@syncmesh/transport";
import type { PageCheckpoint } from "@syncmesh/wire";

import { Temporal } from "@syncmesh/temporal";
import { decodeCheckpoint, snapshotHash } from "@syncmesh/wire";

/** What taking the documents of rows as they stand reads of a session's context. */
type DocsContext = Pick<TransportContext, "engine" | "snapshotDocs" | "now">;

/**
 * Keeps one checkpoint on a device that cannot open it: no document runtime, so no adapter. The
 * snapshot is kept as the key holder signed it, under the floor it names, so the updates that
 * come after it as events land on the document the key holder held, and a later build with the
 * adapter opens the same document. Its bytes are checked against the hash the checkpoint names;
 * its version cannot be without the adapter. Nothing is written over a snapshot that already
 * covers it. Answers whether the device now holds the document that far.
 */
async function keepUnopened(
  engine: Engine,
  now: () => Temporal.Instant,
  { producer, checkpoint, snapshot }: PageCheckpoint,
): Promise<boolean> {
  const decoded = decodeCheckpoint(checkpoint, producer);
  if (decoded.isErr()) return false;
  const claim = decoded.value.checkpoint;
  if (claim.snapshot.size !== snapshot.length || claim.snapshot.hash !== snapshotHash(snapshot))
    return false;
  const read = await engine.docHead(claim);
  if (read.isErr()) return false;
  const head = read.value;
  const past =
    head?.version !== undefined &&
    head.lineage === claim.lineage &&
    [...claim.covers].every(([author, seq]) => (head.covers.get(author) ?? 0) >= seq);
  if (past) return true;
  const kept = await engine.coverDoc(claim, {
    adapter: claim.adapter,
    covers: claim.covers,
    version: claim.version,
    snapshot,
    mode: "checkpoint",
    ...(head?.version !== undefined && { base: head.version }),
    at: now(),
    covered: [],
    ...(claim.lineage !== undefined && { lineage: claim.lineage }),
  });
  return kept.isOk();
}

/**
 * Installs the documents rows as they stand came with (plan/api-redesign.md, 15.1 part 7), after
 * their rows. Every checkpoint must be the key holder's own: its signed statement names them, and
 * a device hands on nobody else's word under it. A device with a document runtime installs each
 * through it, the version re-derived from the bytes; one without keeps each as it is
 * ({@link keepUnopened}). Answers whether the device holds every document that far: only then
 * may it adopt the positions the rows stand for.
 */
async function installStandingDocs(
  context: DocsContext,
  holder: PeerId,
  rows: readonly KeyedRecord[],
  checkpoints: readonly PageCheckpoint[],
): Promise<boolean> {
  if (checkpoints.length === 0) return true;
  if (checkpoints.some(({ producer }) => producer !== holder)) return false;
  const { engine, snapshotDocs } = context;
  if (snapshotDocs !== undefined) return snapshotDocs.install(rows, checkpoints, true);
  const now = context.now ?? (() => Temporal.Now.instant());
  for (const carried of checkpoints) if (!(await keepUnopened(engine, now, carried))) return false;
  return true;
}

/** The sets a session gathered up to a closing one: their rows, their documents, and the positions they stand for. */
export interface GatheredStanding {
  readonly rows: readonly KeyedRecord[];
  readonly documents: readonly PageCheckpoint[];
  readonly adopted: Coverage;
}

/**
 * Installs rows as they stand and adopts the positions they stand for. With documents the rows
 * go in first under this device's own positions, since a checkpoint is checked against the
 * lineage its row names, then every document, and the positions last and only with all of them
 * held. Answers nothing when it was done, and otherwise why not: `unsound` when a document was
 * refused, so the pages behind it start from positions this device does not hold.
 */
export async function installStanding(
  context: DocsContext,
  holder: PeerId | undefined,
  { rows, documents, adopted }: GatheredStanding,
): Promise<{ readonly why: string; readonly unsound: boolean } | undefined> {
  const { engine } = context;
  const first = documents.length === 0 ? adopted : engine.coverage();
  const installed = await engine.installSnapshot({ rows, coverage: first });
  if (installed.isErr())
    return { why: `rows as they stand were refused: ${installed.error.message}`, unsound: false };
  if (documents.length === 0) return undefined;
  const held =
    holder !== undefined && (await installStandingDocs(context, holder, rows, documents));
  if (!held)
    return {
      why: "a document that came with rows as they stand was refused: no position is adopted",
      unsound: true,
    };
  const claimed = await engine.installSnapshot({ rows: [], coverage: adopted });
  return claimed.isErr()
    ? { why: `rows as they stand were refused: ${claimed.error.message}`, unsound: false }
    : undefined;
}
