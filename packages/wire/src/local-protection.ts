import type { PartitionKey } from "@syncmesh/kernel";

import { Result, TaggedError } from "@syncmesh/result";

import { decodeCbor } from "./cbor-decode.js";
import { encodeCbor } from "./cbor.js";
import { createPartitionKeys, type HeldKey, type PartitionKeys } from "./partition-keys.js";
import {
  CONTENT_KEY_BYTES,
  FIRST_EPOCH,
  payloadEpoch,
  newContentKey,
  openPayload,
  sealPayload,
} from "./sealing.js";
import { PLAINTEXT_VAULT, sealChecked, type SeedVault } from "./vault.js";

/** An unavailable keystore, closed key or invalid partition history. */
export class LocalProtectionError extends TaggedError("LocalProtectionError")<{
  message: string;
  cause?: unknown;
}> {}

const protectionFailure = (cause: unknown) =>
  cause instanceof LocalProtectionError
    ? cause
    : new LocalProtectionError({ message: "Local keystore operation failed", cause });

/** A record cipher scoped to the open store. Close only after draining its users. */
export interface LocalProtection {
  /** Encrypt a record under its stable name in this namespace. */
  readonly seal: (name: string, value: Uint8Array) => Uint8Array;
  /** Authenticate the namespace and record name before returning plaintext. */
  readonly open: (name: string, sealed: Uint8Array) => Uint8Array;
  /** Erase this handle’s key after all store operations have drained. */
  readonly close: () => void;
}

/** Provision once. Persist the returned envelope before accepting local writes. */
export function provisionLocalKey(vault: SeedVault) {
  return Result.tryPromise({
    try: async () => {
      if (vault.kind === PLAINTEXT_VAULT)
        throw new LocalProtectionError({ message: "Local protection needs a keystore" });
      const key = newContentKey();
      try {
        return (await sealChecked(vault, key)).unwrap();
      } finally {
        key.fill(0);
      }
    },
    catch: protectionFailure,
  });
}

/** Bind ciphertext to a host namespace and exact record. Never regenerate a missing key on open. */
export function openLocalProtection(vault: SeedVault, envelope: Uint8Array, namespace: string) {
  return Result.tryPromise({
    try: async (): Promise<LocalProtection> => {
      if (vault.kind === PLAINTEXT_VAULT || !namespace)
        throw new LocalProtectionError({ message: "Missing keystore or namespace" });
      const key = await vault.open(envelope);
      if (key.length !== CONTENT_KEY_BYTES)
        throw new LocalProtectionError({ message: "Invalid local key" });
      let closed = false;
      const aad = (name: string) => {
        if (closed) throw new LocalProtectionError({ message: "Local key closed" });
        return encodeCbor(["syncmesh/local/1", namespace, name]);
      };
      return {
        seal: (name, value) => sealPayload(key, value, aad(name)),
        open(name, sealed) {
          if (payloadEpoch(sealed) !== FIRST_EPOCH)
            throw new LocalProtectionError({ message: "Unknown local seal" });
          return openPayload(key, sealed, aad(name)).unwrap();
        },
        close() {
          closed = true;
          key.fill(0);
        },
      };
    },
    catch: protectionFailure,
  });
}

/** Issuer-only encrypted key history with a durable compare-and-swap boundary. */
export interface EpochStore {
  /** A missing history for an established partition must fail, including after restore. */
  readonly read: (
    partition: PartitionKey,
  ) => Promise<{ epoch: number; sealed: Uint8Array } | undefined>;
  /** Atomic compare-and-swap. Reject when the stored epoch differs from expected (0 for creation). */
  readonly commit: (partition: PartitionKey, expected: number, sealed: Uint8Array) => Promise<void>;
}

/** An issuer stages a new epoch in isolation. Only a durable epoch may be wrapped into a grant. */
export function durablePartitionKeys(
  protection: LocalProtection,
  store: EpochStore,
  sealed: (partition: PartitionKey) => boolean,
) {
  const loaded = new Map<PartitionKey, PartitionKeys>();
  const pending = new Set<PartitionKey>();
  const valid = (partition: PartitionKey, wanted: number) =>
    sealed(partition) && Number.isSafeInteger(wanted) && wanted >= 1 && wanted <= 65535;
  async function load(partition: PartitionKey, wanted: number, rotate: boolean) {
    if (!valid(partition, wanted)) throw new LocalProtectionError({ message: "Invalid key epoch" });
    if (pending.has(partition)) throw new LocalProtectionError({ message: "Rotation pending" });
    pending.add(partition);
    const previous = loaded.get(partition)?.epoch(partition) ?? 0;
    loaded.delete(partition);
    try {
      const current = await store.read(partition);
      const epoch = current?.epoch ?? 0;
      if (epoch < previous || epoch > wanted || epoch < wanted - (rotate ? 1 : 0))
        throw new LocalProtectionError({ message: "Missing or stale key history" });
      const name = `epochs/${partition}/${epoch}`;
      const history = current ? decodeCbor(protection.open(name, current.sealed)).unwrap() : [];
      if (!Array.isArray(history) || history.length !== epoch)
        throw new LocalProtectionError({ message: "Incomplete key history" });
      const held: HeldKey[] = history.map((key, index) => {
        if (!(key instanceof Uint8Array) || key.length !== CONTENT_KEY_BYTES)
          throw new LocalProtectionError({ message: "Invalid stored key" });
        return { partition, epoch: index + 1, key };
      });
      const keys = createPartitionKeys({ sealed, held });
      if (epoch < wanted) {
        keys.rotate(partition);
        const body = encodeCbor(keys.held().map((item) => item.key));
        await store.commit(
          partition,
          epoch,
          protection.seal(`epochs/${partition}/${wanted}`, body),
        );
      }
      loaded.set(partition, keys);
    } finally {
      pending.delete(partition);
    }
  }
  const keys: PartitionKeys = {
    rotate() {
      throw new LocalProtectionError({ message: "Use advance before redistributing durable keys" });
    },
    epoch: (partition) => loaded.get(partition)?.epoch(partition),
    held: () => [...loaded.values()].flatMap((ring) => ring.held()),
    wrap: (device, partitions) =>
      partitions.filter(sealed).flatMap((partition) => {
        const ring = loaded.get(partition);
        if (!ring) throw new LocalProtectionError({ message: "Partition keys not loaded" });
        return ring.wrap(device, [partition]);
      }),
  };
  return {
    keys,
    /** Require the exact committed history on startup. A missing key is never provisioned here. */
    restore: (partition: PartitionKey, epoch: number) => load(partition, epoch, false),
    /** Only for an explicit first provision or a journalled rotation, including its retry. */
    advance: (partition: PartitionKey, wanted: number) => load(partition, wanted, true),
  };
}
