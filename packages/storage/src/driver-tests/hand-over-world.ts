import type { StoredEvent } from "@syncmesh/engine";
import type {
  Change,
  ColumnName,
  EventRef,
  PartitionKey,
  Procedure,
  Row,
  RowKey,
  SyncEvent,
} from "@syncmesh/kernel";
import type { Identity } from "@syncmesh/wire";

import {
  createEngine,
  createMemoryEventStore,
  createValidator,
  openEngine,
} from "@syncmesh/engine";
import { createHlcClock, eventId } from "@syncmesh/kernel";
import { partition, ranked, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import {
  createGrantRegistry,
  createIdentity,
  issueGrant,
  signEvent,
  verifyAnswer,
} from "@syncmesh/wire";

import type { SqlDriver } from "../driver.js";
import type { WaitingBudget } from "../waiting-store.js";

import { openStores } from "../open-stores.js";
import { openServerRooms } from "../room-store.js";
import { ACME, BODY, N1, NOTES, at, hlc, seq } from "./fixtures.js";

/**
 * The people of the hand-over cases (D53): a server that keeps one copy over the driver under
 * test, and phones whose engines make the writes, over a table whose rows are their owner's to
 * change.
 */

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- suite fixtures; naming rules are not under test */
const OWNER = "ownerId" as ColumnName;
const ID = "id" as ColumnName;
const WRITE = "notes.write" as Procedure;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

const START = 1_000;

const schema = syncSchema({
  tables: {
    notes: {
      columns: { id: t.text().primaryKey(), body: t.text(), ownerId: t.text() },
      partition: partition("org", { roles: ranked("admin", "member") }),
      allow: ({ owner, role, any }) => ({
        $default: any(owner("ownerId"), role("admin")),
        read: role("member"),
      }),
    },
  },
});

/** Who holds the key of byte `n`, repeated: no two numbers under 256 are one device. */
export const person = (n: number) => createIdentity(new Uint8Array(32).fill(n)).unwrap();
const HOLDER = person(250);

export const insert = (key: RowKey, account: string): Change => ({
  kind: "insert",
  table: NOTES,
  key,
  row: new Map([
    [ID, key],
    [BODY, "first"],
    [OWNER, account],
  ]),
});
export const give = (key: RowKey, account: string): Change => ({
  kind: "update",
  table: NOTES,
  key,
  patch: new Map([[OWNER, account]]),
});
export const edit = (key: RowKey, body: string): Change => ({
  kind: "update",
  table: NOTES,
  key,
  patch: new Map([[BODY, body]]),
});

/** One write signed by hand, with whatever references the case gives it. */
export const forged = (
  author: Identity,
  n: number,
  ms: number,
  change: Change,
  {
    basis,
    partition: place = ACME,
  }: { basis?: readonly EventRef[]; partition?: PartitionKey } = {},
): StoredEvent => {
  const seqNum = seq(n);
  const event: SyncEvent = {
    v: 1,
    id: eventId(author.peerId, seqNum),
    peerId: author.peerId,
    seqNum,
    hlc: hlc(START + ms),
    procedure: WRITE,
    partition: place,
    changes: [change],
    ...(basis !== undefined && { basis }),
  };
  const { core, sig } = signEvent(event, author);
  return { event, core, sig };
};

/** A mesh's grants and the validator every one of its devices and its server run. */
export const createWorld = () => {
  const grants = createGrantRegistry({ issuer: HOLDER.peerId, now: () => at(START) });
  const validate = createValidator({ schema, getGrant: (peer) => grants.get(peer) });
  let ms = START;
  const clock = () => createHlcClock({ now: () => at((ms += 1)) });

  const admit = (who: Identity, account: string, role = "member", partitions = [ACME]) =>
    grants
      .register(
        issueGrant(HOLDER, {
          account,
          device: who.peerId,
          role,
          partitions,
          validFor: Temporal.Duration.from({ days: 1 }),
          now: at(START),
        }),
      )
      .unwrap();

  /** A phone: a real device engine, whose writes come out signed as they would leave it. */
  const phone = (who: Identity) => {
    const engine = createEngine({
      peerId: who.peerId,
      clock: clock(),
      store: createMemoryEventStore(),
      validate,
      keyHolder: HOLDER.peerId,
    });
    return {
      engine,
      heard: async (entries: readonly StoredEvent[]): Promise<void> =>
        void (await engine.receiveBatch(entries)).unwrap(),
      write: async (change: Change): Promise<StoredEvent> => {
        const made = await engine.mutate(
          WRITE,
          (tx) => {
            if (change.kind === "insert") tx.insert(change.table, change.key, change.row);
            if (change.kind === "update") tx.update(change.table, change.key, change.patch);
          },
          { partition: ACME },
        );
        const { event, core, sig } = signEvent(made.unwrap(), who);
        return { event, core, sig };
      },
      row: (key: RowKey = N1): Row | undefined => engine.row(NOTES, key),
    };
  };

  /** The server over `driver`, with its room's log and what it said of each write. */
  const server = async (driver: SqlDriver, budget?: WaitingBudget) => {
    const stores = (await openStores(driver, { oneCopy: true })).unwrap();
    const engine = (
      await openEngine({
        peerId: HOLDER.peerId,
        clock: clock(),
        store: stores.events,
        stateStore: stores.state,
        atomic: stores.atomic,
        rows: "on-demand",
        parks: "caller",
        keyHolder: HOLDER.peerId,
        validate,
      })
    ).unwrap();
    const rooms = (
      await openServerRooms({
        driver: stores.driver,
        events: stores.events,
        engine,
        holder: HOLDER,
        now: () => at((ms += 1)),
        access: (device) => grants.get(device)?.partitions,
        stood: (device) => [...(grants.latest(device)?.entries.keys() ?? [])],
        ...(budget !== undefined && { budget }),
      })
    ).unwrap();
    const log = rooms.open(String(ACME));
    const said: string[] = [];
    log.shared?.onAnswer?.(({ wire }) => {
      const { author, seq: first, through, verdict } = verifyAnswer(wire).unwrap();
      for (let n = Number(first); n <= through; n += 1)
        said.push(`${author.slice(0, 2)}#${n}:${verdict}`);
    });
    /** Every write handed back to be judged again has been: each pass waits behind the last. */
    const settled = async (): Promise<void> => {
      const nothing = forged(HOLDER, 1, 0, edit(N1, "never stored"));
      for (let pass = 0; pass < 8; pass += 1)
        await rooms.take("", { ...nothing, event: { ...nothing.event, blank: NOBODYS } });
    };
    return {
      engine,
      rooms,
      said,
      settled,
      /** Hands over one write as its author's socket would; answers why it was not taken. */
      take: async (entry: StoredEvent): Promise<string> => {
        const outcome = await log.append(entry, {
          seat: entry.event.peerId,
          partitions: undefined,
        });
        await settled();
        return outcome.isErr() ? outcome.error.message : "";
      },
      row: (key: RowKey = N1) => engine.read(() => engine.row(NOTES, key)),
      all: async () => (await log.all()).unwrap(),
      close: async (): Promise<void> => {
        rooms.close();
        await stores.close();
      },
    };
  };

  return { admit, phone, server };
};

/** A blank no server takes: what a settled pass sends down the turns, and it leaves no trace. */
const NOBODYS = {
  signer: person(251).peerId,
  reason: "refused",
  tag: "nobody's",
  touched: [],
  hash: new Uint8Array(32),
} as const;

/** The key holder of {@link createWorld}. */
export { HOLDER as SERVER };

/** Who owns a row and what it says, as one line a case can compare. */
export const shown = (row: Row | undefined): string =>
  JSON.stringify([row?.get(OWNER) ?? null, row?.get(BODY) ?? null]);

/** Every order of `items` that `keeps` lets through. */
export const orders = <T>(
  items: readonly T[],
  keeps: (order: readonly T[]) => boolean = () => true,
): readonly (readonly T[])[] => {
  const all: T[][] = [[]];
  for (const item of items)
    for (const order of all.splice(0))
      for (let at = 0; at <= order.length; at += 1)
        all.push([...order.slice(0, at), item, ...order.slice(at)]);
  return all.filter(keeps);
};
