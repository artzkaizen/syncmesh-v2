import type { PeerId } from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";
import type { SeedVault } from "@syncmesh/wire";

import type { DeviceMemory } from "../install-memory.js";

import { fromBase64, toBase64 } from "../bytes.js";

/** The group a device is in, as it is kept beside its key across restarts. */
export interface GroupRecord {
  /** `owner` holds the group's signing key; `member` was let in by whoever does. */
  readonly standing: "owner" | "member";
  readonly partition: string;
  readonly id: string;
  readonly name: string;
  /** The key that signs access in the group. */
  readonly issuer: PeerId;
  /** The device whose word settles a disagreement: the owner's. */
  readonly authority: PeerId;
  readonly account: string;
  /** This device's own key, as its seed. */
  readonly device: Uint8Array;
  /** The group's signing key, as its seed, on an owner's device. */
  readonly signs?: Uint8Array | undefined;
  /** The access this device was let in with. */
  readonly access?: Uint8Array | undefined;
}

const KEPT = "group";

/** As it is written down: every secret sealed by the platform's own store where there is one. */
interface WrittenRecord extends Omit<GroupRecord, "device" | "signs" | "access"> {
  readonly v: 1;
  readonly sealed: boolean;
  readonly device: string;
  readonly signs?: string;
  readonly access?: string;
}

/**
 * Keeps which group a device is in, and its keys. A phone's own key store seals the keys; with
 * none they are kept as the device's own key is, in its database.
 */
export function rememberGroup(memory: DeviceMemory, vault: SeedVault | undefined) {
  const seal = async (bytes: Uint8Array): Promise<string> =>
    toBase64(vault === undefined ? bytes : await vault.seal(bytes));
  const open = async (text: string, sealed: boolean): Promise<Uint8Array> => {
    const bytes = fromBase64(text);
    return sealed && vault !== undefined ? vault.open(bytes) : bytes;
  };
  return {
    read: async (): Promise<GroupRecord | undefined> => {
      const kept = (await memory.read(KEPT)).unwrap();
      if (kept === undefined || kept === "") return undefined;
      // SAFETY: only `keep` below writes this value, in this form
      const { v: _v, sealed, device, signs, access, ...said } = JSON.parse(kept) as WrittenRecord;
      return {
        ...said,
        device: await open(device, sealed),
        signs: signs === undefined ? undefined : await open(signs, sealed),
        access: access === undefined ? undefined : fromBase64(access),
      };
    },
    keep: async ({ device, signs, access, ...said }: GroupRecord): Promise<Result<void, Error>> => {
      const written = {
        v: 1,
        ...said,
        sealed: vault !== undefined,
        device: await seal(device),
        ...(signs !== undefined && { signs: await seal(signs) }),
        ...(access !== undefined && { access: toBase64(access) }),
      } satisfies WrittenRecord;
      return memory.keep(KEPT, JSON.stringify(written));
    },
  };
}
