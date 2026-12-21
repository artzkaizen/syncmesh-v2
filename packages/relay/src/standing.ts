import type { Coverage, Cursors } from "@syncmesh/engine";
import type { KeyedRecord, PeerId, RowKey, SeqNum, SyncEvent, TableName } from "@syncmesh/kernel";
import type { TransportContext, createHoldback } from "@syncmesh/transport";
import type { PageCheckpoint } from "@syncmesh/wire";

import { parseSeqNum } from "@syncmesh/kernel";
import { decodeSnapshotPage, encodeRecord, verifyCheckpoint } from "@syncmesh/wire";

import type { RelayFrame } from "./frames.js";
import type { RoomCustody } from "./room-custody.js";

import { createLaterOffers } from "./later.js";
import { installStanding } from "./standing-docs.js";

type RowsFrame = Extract<RelayFrame, { kind: "rows" }>;

/** What taking rows as they stand reads of a session's context. */
type StandingContext = Pick<
  TransportContext,
  "engine" | "answers" | "trust" | "grants" | "identity" | "withheld" | "snapshotDocs" | "now"
>;

/** The rows of one set by table, as a repair takes them. */
const byTable = (rows: readonly KeyedRecord[]) => {
  const tables = new Map<TableName, KeyedRecord[]>();
  for (const row of rows) {
    const group = tables.get(row.table);
    if (group === undefined) tables.set(row.table, [row]);
    else group.push(row);
  }
  return tables;
};

/** A statement's coverage as cursors: a count that is no sequence is left out. */
const cursors = (coverage: ReadonlyMap<PeerId, number>): Map<PeerId, SeqNum> => {
  const synced = new Map<PeerId, SeqNum>();
  for (const [peer, seq] of coverage) {
    const parsed = parseSeqNum(seq);
    if (parsed.isOk()) synced.set(peer, parsed.value);
  }
  return synced;
};

/** The most rows named by blanks a session remembers: the oldest goes first. */
const MOST_NAMED = 4096;

const rowName = (table: TableName, key: RowKey): string => `${table}\u0000${key}`;

/**
 * The rows the blanks this session verified name, each with the partitions of those blanks: what
 * an unsigned set of rows is checked against. A row no verified blank names is nobody's to send.
 */
function createNamedRows(holder: () => PeerId | undefined) {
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

/**
 * What a device does with rows as they stand off a relay link (plan/api-redesign.md, 15.0 part 3
 * and 15.1 part 7). Pages are gathered until a set's last one. A set with no statement is what
 * comes with a blank: every record must be named by a blank this session verified as the key
 * holder's, in that blank's partition, or the set is dropped whole; it is then joined as the key
 * holder's records and adopts no position. A set that ends with the key holder's signed
 * statement is installed with the coverage the statement names, once the signature is the key
 * holder's and the rows hash to what it signed; a set that fails either check is dropped whole,
 * and said. A row with a document column comes with that document's checkpoint, which the
 * statement names with the rows: the rows are installed, then each document, and only with
 * every document held is a position adopted. No set may hold a record outside the partitions
 * this device's access names.
 *
 * @returns `take`, handed each `rows` frame in order, and `saw`, told each verified blank.
 */
export function createStandingRows(
  context: StandingContext,
  dropped: (why: string) => void,
  /**
   * A signed set was dropped: the pages behind it start from positions its rows stand for, and
   * this device does not hold those rows. The session is abandoned, and its next join asks
   * from nothing.
   */
  abandon: () => void = () => undefined,
) {
  const { engine } = context;
  let pages: KeyedRecord[] = [];
  let carried: PageCheckpoint[] = [];
  let broken = false;
  const holder = () => context.answers?.keyHolder ?? context.trust;
  const named = createNamedRows(holder);

  /** The first record outside what this device's access names; none where it holds no access record. */
  const outside = (rows: readonly KeyedRecord[]): KeyedRecord | undefined => {
    const held = context.grants.get(context.identity.peerId)?.partitions;
    if (held === undefined) return undefined;
    return rows.find(
      ({ record }) => record.partition !== undefined && !held.includes(record.partition),
    );
  };

  const merge = async (rows: readonly KeyedRecord[]): Promise<void> => {
    const stray = rows.find((row) => !named.names(row));
    if (stray !== undefined) {
      dropped(
        `rows came with no statement and ${stray.table}/${stray.key} is named by no blank of the key holder's: the set is dropped`,
      );
      return;
    }
    const repaired = await engine.takeBlankRows(rows);
    if (repaired.isErr()) dropped(`rows as they stand were refused: ${repaired.error.message}`);
  };

  /** The signed sets gathered since the last closing one: every room of this device's slice. */
  let sets: {
    readonly rows: readonly KeyedRecord[];
    readonly documents: readonly PageCheckpoint[];
    readonly coverage: Cursors;
    readonly room: string;
  }[] = [];
  let unsound = false;

  /** Checks one set against its statement and keeps it for the closing one. */
  const gather = (
    rows: readonly KeyedRecord[],
    statement: Uint8Array,
    documents: readonly PageCheckpoint[],
  ): void => {
    const signer = holder();
    if (signer === undefined) {
      unsound = true;
      dropped("rows as they stand came with a statement and this device believes no key holder");
      return;
    }
    const hashed = rows.map((row) => ({
      table: String(row.table),
      key: String(row.key),
      record: encodeRecord(row.record),
    }));
    const signedDocuments = documents.map(({ checkpoint }) => checkpoint);
    const verified = verifyCheckpoint(statement, signer, hashed, signedDocuments);
    if (verified.isErr()) {
      unsound = true;
      dropped(`rows as they stand do not match their statement: ${verified.error.message}`);
      return;
    }
    const room = String(verified.value.partition ?? "");
    // a statement signs for one room's rows: a record of another room is not what it stands for
    if (rows.some(({ record }) => String(record.partition ?? "") !== room)) {
      unsound = true;
      dropped(`rows as they stand for ${room} hold a row of another partition`);
      return;
    }
    sets.push({ rows, documents, coverage: cursors(verified.value.coverage), room });
  };

  /**
   * Installs the sets gathered, with the positions they stand for together: per author the
   * lowest any set names, and none unless there is a set for the rows in no partition and for
   * every partition this device's access names. A position is claimed only for rows carried.
   */
  const close = async (scope: string | undefined): Promise<void> => {
    const gathered = sets;
    const sound = !unsound;
    sets = [];
    unsound = false;
    // one set that failed its check fails them all: its rows are missing from what the rest claim
    if (!sound) return abandon();
    const rooms = new Set(gathered.map((set) => set.room));
    const owed = ["", ...(context.grants.get(context.identity.peerId)?.partitions ?? [])];
    const missing = owed.find((room) => !rooms.has(room));
    const synced = new Map<PeerId, SeqNum>();
    for (const { coverage } of gathered)
      for (const [author, seq] of coverage)
        if (seq < (synced.get(author) ?? Infinity)) synced.set(author, seq);
    if (missing !== undefined)
      dropped(
        `rows as they stand came with no set for ${missing === "" ? "the rows in no partition" : missing}: no position is adopted`,
      );
    // the positions are true for the slice the room served this device, and adopted as that:
    // unscoped, they would claim every write of those authors, in rooms this one never serves
    const adopted: Coverage =
      missing !== undefined
        ? engine.coverage()
        : {
            synced,
            local: new Map(),
            ...(scope !== undefined && { scope }),
          };
    const rows = gathered.flatMap((set) => set.rows);
    const documents = gathered.flatMap((set) => set.documents);
    const refused = await installStanding(context, holder(), { rows, documents, adopted });
    if (refused !== undefined) dropped(refused);
    if (missing !== undefined || refused !== undefined) abandon();
  };

  /** Joins rows the server's gate admitted: only of tables this device knows the server decides. */
  const gated = async (rows: readonly KeyedRecord[]): Promise<void> => {
    const tables = context.withheld?.tables;
    const stray = rows.find(({ table }) => tables?.has(table) !== true);
    if (stray !== undefined) {
      dropped(
        `rows came through the server's gate for ${stray.table}, whose visibility it does not decide: the set is dropped`,
      );
      return;
    }
    for (const [table, records] of byTable(rows)) {
      const repaired = await engine.repairRows(table, records);
      if (repaired.isErr()) dropped(`rows as they stand were refused: ${repaired.error.message}`);
    }
  };

  const take = async (frame: RowsFrame): Promise<void> => {
    const decoded = decodeSnapshotPage(frame.page);
    if (decoded.isErr()) {
      broken = true;
      dropped(`a page of rows as they stand does not decode: ${decoded.error.message}`);
    } else {
      pages.push(...decoded.value.rows);
      carried.push(...(decoded.value.docs?.checkpoints ?? []));
    }
    if (frame.more) return;
    const rows = pages;
    const documents = carried;
    const whole = !broken;
    pages = [];
    carried = [];
    broken = false;
    // a set with a page missing is not the rows the statement signed, and is not merged either
    if (!whole) return frame.statement === undefined ? undefined : abandon();
    const stray = outside(rows);
    if (stray !== undefined) {
      dropped(
        `rows as they stand hold ${stray.table}/${stray.key} of ${stray.record.partition}, which this device's access does not name: the set is dropped`,
      );
      if (frame.statement !== undefined) abandon();
      return;
    }
    if (frame.role === "gated") await gated(rows);
    else if (frame.statement === undefined) await merge(rows);
    else {
      gather(rows, frame.statement, documents);
      if (frame.role === "closing") await close(frame.scope);
    }
  };
  return { take, saw: named.saw };
}

/** A session's custody, and what it is told of each blank the session verified. */
export interface AnsweredCustody extends RoomCustody {
  /**
   * Told each event whose signature verified; answers whether it is a blank. A blank is the key
   * holder's word about an id, at or below this device's position as much as above it: it is
   * never held back, and never dropped as already held. The rows it names may come unsigned
   * behind it.
   */
  readonly sawBlank: (event: SyncEvent) => boolean;
  /**
   * {@link RoomCustody.take}, and the key holder's two frames with it. A `rows` frame is taken
   * through `behind`, which queues work behind every frame the session has taken so far: a
   * blank is stored before the rows that came with it are joined.
   */
  readonly take: (frame: RelayFrame, behind?: (work: () => Promise<void>) => void) => boolean;
}

/**
 * A session's custody with the two frames of the key holder's beside it: its signed answer to a
 * write, handed to this device's carrier of answers, and rows as they stand. A write of this
 * device's own answered "later" is offered again after a wait (`createLaterOffers`).
 */
export function takingAnswers(
  custody: RoomCustody,
  context: StandingContext & Pick<TransportContext, "crypto">,
  hooks: {
    readonly onDropped: (why: string) => void;
    readonly sendSafe: (frame: Uint8Array) => void;
    readonly holdback: ReturnType<typeof createHoldback>;
    readonly answering?: () => boolean;
    /** A signed set of rows as they stand was dropped: nothing behind it may be acted on. */
    readonly onUnsound?: () => void;
  },
): AnsweredCustody {
  const standing = createStandingRows(context, hooks.onDropped, hooks.onUnsound);
  const later = createLaterOffers(context, hooks.sendSafe);
  return {
    ...custody,
    sawBlank: (event) => {
      standing.saw(event);
      return event.blank !== undefined;
    },
    take: (frame, behind = (work) => void work()) => {
      if (frame.kind === "rows") {
        const failed = (cause: unknown) => {
          hooks.onDropped(`rows as they stand failed: ${String(cause)}`);
          if (frame.statement !== undefined) hooks.onUnsound?.();
        };
        behind(() => standing.take(frame).catch(failed));
        return true;
      }
      if (frame.kind === "partition-ready") {
        if (hooks.answering?.())
          behind(async () => {
            for (const [author, through] of frame.through) {
              if (author === context.identity.peerId) continue;
              const ready = hooks.holdback.upTo(author, through, frame.partition);
              if (ready.length > 0) await custody.fold(ready, author);
            }
          });
        return true;
      }
      if (frame.kind !== "answer") return custody.take(frame);
      const dropped = context.answers?.take(frame.wire);
      if (dropped !== undefined) hooks.onDropped(dropped);
      later.heard(frame.wire);
      return true;
    },
  };
}
