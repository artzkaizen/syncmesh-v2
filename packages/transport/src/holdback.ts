import type { Engine, StoredEvent } from "@syncmesh/engine";
import type { PartitionKey, PeerId } from "@syncmesh/kernel";

/** Out-of-order holdback, per author: the gap rule. Max-based cursors would jump a lost frame. */
export function createHoldback(engine: Engine, gapLimit: number) {
  const held = new Map<PeerId, Map<number, StoredEvent>>();
  /** Blanks that arrived at a position already passed, per author, until the next drain. */
  const passed = new Map<PeerId, StoredEvent[]>();
  /**
   * Per author, the top of the run the buffer holds without a hole above {@link through}: events
   * that are ready and only wait for the next drain. Remembered so a long run costs one step per
   * put rather than a scan; dropped whenever a drain takes from the bottom.
   */
  const runTop = new Map<PeerId, number>();
  /**
   * How far this device **holds** an author's run without a hole: its contiguous cursor, then
   * every sequence above it `engine.holding()` names — folded past a gap, or parked below one (D13).
   *
   * The cursor alone is not that number. A parked event is held but never folded, so the cursor
   * stops below it for as long as the quarantine keeps it — which for a refusal no upgrade
   * reverses is forever. Draining from the cursor would hold back every later event from that
   * author permanently, overflow into a rejoin, and re-page the same run on every reconnect. The
   * cursor still stops below it on the wire, so peers keep offering the event itself.
   */
  const through = (author: PeerId): number => {
    let at = Number(engine.coverage().synced.get(author) ?? 0);
    const ahead = new Set((engine.holding().get(author) ?? []).map(Number));
    while (ahead.has(at + 1)) at += 1;
    return at;
  };

  return {
    /** Whether this device has it already, folded or parked. */
    held: (event: Pick<StoredEvent["event"], "peerId" | "seqNum">): boolean =>
      Number(event.seqNum) <= through(event.peerId),
    /**
     * Buffers the entry; `true` when the buffer overflowed and a resync must take over.
     *
     * Own events take the gap rule like everyone else's (RFC 0024 G7): a device only hears its own
     * back when its log lost them, and then they are the run it has to rebuild, in order. An
     * unsigned one cannot have come from a peer, and the engine skips it.
     *
     * Only what waits behind a hole counts against `gapLimit`. A relay page is buffered whole
     * before it is drained, and it carries up to `pageSize` events of one author in order; counting
     * that ready run as a gap overflowed on any author with more than `gapLimit` events, rejoined,
     * was paged the same run and overflowed again, for ever (cos-odb.60).
     */
    put: ({ event, core, sig }: StoredEvent): boolean => {
      const seq = Number(event.seqNum);
      const from = through(event.peerId);
      // a blank stands at the id of a write this device may hold: kept for the next drain, where
      // an event at a position already passed is dropped as held (plan/api-redesign.md, 15.0)
      if (seq <= from && event.blank !== undefined)
        passed.set(event.peerId, [...(passed.get(event.peerId) ?? []), { event, core, sig }]);
      if (seq <= from) return false;
      const buffer = held.get(event.peerId) ?? new Map<number, StoredEvent>();
      // the three fields a store keeps, and not the envelope they arrived in: a `VerifiedEvent`
      // carries `wire` as well, and holding that would keep every buffered event's bytes twice
      buffer.set(seq, { event, core, sig });
      held.set(event.peerId, buffer);
      let top = Math.max(runTop.get(event.peerId) ?? from, from);
      while (buffer.has(top + 1)) top += 1;
      runTop.set(event.peerId, top);
      if (buffer.size - (top - from) > gapLimit) {
        buffer.clear();
        runTop.delete(event.peerId);
        return true;
      }
      return false;
    },
    /**
     * Everything buffered for `author` at or below `at`, in run order — what a coverage about to
     * be adopted is going to claim this device holds (D23).
     *
     * A gap inside that range is not a reason to keep holding: the coverage is precisely the
     * statement that nothing will ever fill it, so the events either side of it are all that is
     * coming. They have to be folded *before* the cursor moves past them, or the claim outruns
     * what this device actually has — the failure `installSnapshot` orders its rows to avoid.
     * With a partition, release only its entries for folding ahead of a gap elsewhere.
     * The caller must leave the global cursor where it stands.
     */
    upTo: (author: PeerId, at: number, partition?: PartitionKey): readonly StoredEvent[] => {
      const buffer = held.get(author);
      if (buffer === undefined) return [];
      runTop.delete(author);
      const ready: StoredEvent[] = [];
      for (const seq of [...buffer.keys()].filter((s) => s <= at).sort((x, y) => x - y)) {
        const entry = buffer.get(seq);
        if (entry === undefined || (partition !== undefined && entry.event.partition !== partition))
          continue;
        buffer.delete(seq);
        ready.push(entry);
      }
      if (buffer.size === 0) held.delete(author);
      return ready;
    },
    /**
     * Whether no event this device was sent waits behind a hole, for any author.
     *
     * An entry the device already holds by another route — a second transport filled the hole —
     * is dropped first rather than counted: `drain` starts above it, so nothing would ever take it
     * out, and it would answer `false` here until the session ended.
     */
    empty: (): boolean => {
      for (const [author, buffer] of held) {
        const at = through(author);
        for (const seq of buffer.keys()) if (seq <= at) buffer.delete(seq);
        runTop.delete(author);
        if (buffer.size === 0) held.delete(author);
      }
      return held.size === 0;
    },
    /** The contiguous run above what the engine holds, in order. */
    drain: (author: PeerId): readonly StoredEvent[] => {
      const buffer = held.get(author);
      const ready: StoredEvent[] = passed.get(author) ?? [];
      passed.delete(author);
      if (buffer === undefined) return ready;
      runTop.delete(author);
      let next = through(author) + 1;
      for (;;) {
        const entry = buffer.get(next);
        if (entry === undefined) break;
        buffer.delete(next);
        ready.push(entry);
        next += 1;
      }
      if (buffer.size === 0) held.delete(author);
      return ready;
    },
  };
}
