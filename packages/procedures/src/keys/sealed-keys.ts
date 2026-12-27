import type { Logger } from "@syncmesh/engine";
import type { PartitionKey, PeerId } from "@syncmesh/kernel";
import type { SqlDriver } from "@syncmesh/storage";
import type {
  ContentKey,
  EventCrypto,
  Grant,
  KeyEpoch,
  KeyRing,
  PartitionKeys,
} from "@syncmesh/wire";

import {
  bytesToHex,
  openPayload,
  payloadEpoch,
  sealPayload,
  sha256,
  wrapKey,
} from "@syncmesh/wire";

import { openMemory } from "../install-memory.js";
import { roomSealed } from "../sealed-room.js";

/** Where a server keeps how many keys each sealed partition has had, beside its own data. */
const KEPT = "server.sealed";
/** How much of a sealing key's hash names it: enough to tell one server's few apart. */
const NAMED_BY = 16;

/** The content keys of a server's sealed partitions. */
export interface SealedKeys extends PartitionKeys {
  readonly sealed: (partition: string) => boolean;
  /** Whether an access carries the newest key of every sealed partition it still gives. */
  readonly current: (held: Grant, partitions: readonly string[]) => boolean;
  /** The partitions whose newest key came from a sealing key this server no longer signs with. */
  readonly stale: () => readonly PartitionKey[];
  /** What the server's own node seals with, in the partitions it was lent the key of for now. */
  readonly lent: Pick<KeyRing, "currentKey" | "crypto">;
  /** Runs something while the server's own node may write in a sealed partition. */
  readonly lend: <T>(partition: PartitionKey, run: () => Promise<T>) => Promise<T>;
  /** What opens a sealed partition's events, for the one act that was told to open them. */
  readonly opener: () => EventCrypto;
  /** Every key a partition has had that this server can still make. */
  readonly made: (partition: PartitionKey) => readonly ContentKey[];
}

export interface SealedKeysDeps {
  readonly kinds: ReadonlySet<string>;
  /** What content keys are made from, oldest first: the last is what new ones are made from. */
  readonly sealing: readonly Uint8Array[];
  readonly driver: SqlDriver | undefined;
  /** The server's own node, which is handed no key: what is sealed it stores and does not read. */
  readonly self: PeerId;
  readonly log: Logger;
}

const named = (seed: Uint8Array): string => bytesToHex(sha256(seed)).slice(0, NAMED_BY);

/**
 * The content keys of a server's sealed partitions. Each is made from the server's secret, the
 * partition and its number, so the database holds none of them: a copy of it opens nothing, and a
 * server that went back to a backup makes the same ones again. What the database keeps is how
 * many a partition has had, and from which sealing key each was made.
 *
 * @returns Nothing for a schema with no sealed kind of partition.
 */
export async function openSealedKeys(deps: SealedKeysDeps): Promise<SealedKeys | undefined> {
  const { kinds, sealing, self, log } = deps;
  if (kinds.size === 0) return undefined;
  const memory = openMemory(deps.driver);
  const seeds = new Map(sealing.map((seed) => [named(seed), seed]));
  const newest = [...seeds.keys()].at(-1) ?? "";
  const read = (await memory.read(KEPT)).unwrap();
  // SAFETY: only `keep` below writes this value, in this form
  const epochs = new Map(Object.entries(JSON.parse(read ?? "{}") as Record<string, string[]>));

  let keeping: Promise<void> = Promise.resolve();
  const keep = (): void => {
    const text = JSON.stringify(Object.fromEntries(epochs));
    keeping = keeping.then(async () => {
      const kept = await memory.keep(KEPT, text);
      if (kept.isErr())
        log.error("auth.key", "how many keys a sealed partition has had was not kept", {
          cause: kept.error,
        });
    });
  };

  const make = (partition: string, epoch: KeyEpoch): ContentKey | undefined => {
    const seed = seeds.get(epochs.get(partition)?.[epoch - 1] ?? "");
    if (seed === undefined) return undefined;
    const about = new TextEncoder().encode(`syncmesh/content/${String(epoch)}/${partition}`);
    return sha256(Uint8Array.from([...seed, ...about]));
  };
  const rotate = (partition: PartitionKey): KeyEpoch => {
    const next = [...(epochs.get(partition) ?? []), newest];
    epochs.set(partition, next);
    keep();
    return next.length;
  };
  const epoch = (partition: PartitionKey): KeyEpoch | undefined => epochs.get(partition)?.length;
  const sealed = (partition: string): boolean => roomSealed(partition, kinds);
  /** Every key a partition has had that this server can still make, oldest first. */
  const keys = (partition: PartitionKey) =>
    (epochs.get(partition) ?? []).flatMap((_, at) => {
      const key = make(partition, at + 1);
      return key === undefined ? [] : [{ partition, epoch: at + 1, key }];
    });

  /** The partitions the server's own node may write in for now, by how many acts asked for each. */
  const lending = new Map<PartitionKey, number>();
  const newestKey = (partition: PartitionKey): ContentKey | undefined =>
    lending.has(partition) ? make(partition, epoch(partition) ?? 0) : undefined;

  return {
    sealed,
    lent: {
      currentKey: newestKey,
      crypto: () => ({
        seal: (partition, plain, aad) => {
          const key = newestKey(partition);
          return key && sealPayload(key, plain, aad, epoch(partition));
        },
      }),
    },
    lend: async (partition, run) => {
      if (epoch(partition) === undefined) rotate(partition);
      lending.set(partition, (lending.get(partition) ?? 0) + 1);
      try {
        return await run();
      } finally {
        const left = (lending.get(partition) ?? 1) - 1;
        if (left === 0) lending.delete(partition);
        else lending.set(partition, left);
      }
    },
    opener: () => ({
      open: (partition, payload, aad) => {
        const at = payloadEpoch(payload);
        const key = at === undefined ? undefined : make(partition, at);
        return key && openPayload(key, payload, aad).unwrapOr(undefined);
      },
    }),
    made: (partition) => keys(partition).map(({ key }) => key),
    epoch,
    rotate,
    wrap: (device, partitions) =>
      device === self
        ? []
        : partitions.filter(sealed).flatMap((partition) => {
            if (epoch(partition) === undefined) rotate(partition);
            return keys(partition).map((held) => ({
              partition,
              epoch: held.epoch,
              wrapped: wrapKey(device, held.key),
            }));
          }),
    // SAFETY: the map's keys are the partitions keys were made for
    held: () => [...epochs.keys()].flatMap((partition) => keys(partition as PartitionKey)),
    current: (held, partitions) =>
      partitions.filter(sealed).every((partition) =>
        held.keys?.some(
          // SAFETY: a sealed partition was read as a partition key to be told one
          (each) => each.partition === partition && each.epoch === epoch(partition as PartitionKey),
        ),
      ),
    stale: () =>
      // SAFETY: as in `held`
      ([...epochs.keys()] as PartitionKey[]).filter(
        (partition) => epochs.get(partition)?.at(-1) !== newest,
      ),
  };
}
