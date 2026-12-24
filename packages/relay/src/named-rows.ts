import type { KeyedRecord, PeerId, SyncEvent } from "@syncmesh/kernel";

/** The most rows named by blanks a session remembers: the oldest goes first. */
const MOST_NAMED = 4096;

/** A row as one text: its table and its key. */
export const rowName = (table: string, key: string): string => `${table}\u0000${key}`;

/**
 * The rows the blanks this session verified name, each with the partitions of those blanks: what
 * an unsigned set of rows is checked against. A row no verified blank names is nobody's to send.
 */
export function createNamedRows(holder: () => PeerId | undefined) {
  const named = new Map<string, Set<string>>();
  return {
    /** Notes a blank whose signature verified, when its signer is this device's key holder. */
    saw: (event: SyncEvent): void => {
      const { blank } = event;
      if (blank === undefined || blank.signer !== holder()) return;
      for (const [table, key] of blank.touched) {
        const row = rowName(table, key);
        const partitions = named.get(row) ?? new Set<string>();
        named.delete(row);
        named.set(row, partitions.add(event.partition ?? ""));
        const oldest = named.size > MOST_NAMED ? named.keys().next().value : undefined;
        if (oldest !== undefined) named.delete(oldest);
      }
    },
    /** Whether a verified blank in the record's own partition names the row. */
    names: ({ table, key, record }: KeyedRecord): boolean =>
      named.get(rowName(table, key))?.has(record.partition ?? "") === true,
  };
}
