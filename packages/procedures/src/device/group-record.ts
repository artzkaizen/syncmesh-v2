import type { PeerId } from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";
import type { GroupName, SeedVault, SignedRecord } from "@syncmesh/wire";

import type { DeviceMemory } from "../install-memory.js";

import { fromBase64, toBase64 } from "../bytes.js";

/** The group a device is in, as it is kept beside its key across restarts. */
export interface GroupRecord extends GroupName {
  /** The key the group's words are: it alone says who owns the group. */
  readonly recovery: PeerId;
  /** What that key signed about who owns it, as far as this device has heard. */
  readonly records: readonly SignedRecord[];
  readonly account: string;
  /** This device's own key, as its seed, where an invite brought one; absent, the install's. */
  readonly device?: Uint8Array | undefined;
  /** The key this device signs access with, as its seed, where that is not the device's own. */
  readonly signs?: Uint8Array | undefined;
  /** The access this device was let in with. */
  readonly access?: Uint8Array | undefined;
  /** This owner has yet to sign again for everybody whose access an earlier key signed. */
  readonly adopts?: boolean | undefined;
}

const KEPT = "group";
const CLAIMS = "group.claims";
const HEARD = "group.heard";

/** The name of the group a database is the copy of; nothing where it is no group's. */
export const heldGroup = async (
  memory: Pick<DeviceMemory, "read">,
): Promise<string | undefined> => {
  const kept = (await memory.read(KEPT)).unwrapOr(undefined);
  // SAFETY: only `rememberGroup` writes this key, in this form
  return kept === undefined || kept === ""
    ? undefined
    : (JSON.parse(kept) as Pick<GroupRecord, "name">).name;
};

/** Records as text, two pieces of base64 each: what is kept, and what an invite carries. */
export const writeRecordText = (records: readonly SignedRecord[]): string =>
  records.map(({ core, sig }) => `${toBase64(core)}.${toBase64(sig)}`).join(" ");

export const readRecordText = (text: string): readonly SignedRecord[] =>
  text
    .split(" ")
    .filter((each) => each !== "")
    .map((each) => {
      const [core = "", sig = ""] = each.split(".");
      return { core: fromBase64(core), sig: fromBase64(sig) };
    });

/** As it is written down: every secret sealed by the platform's own store where there is one. */
interface WrittenRecord extends Omit<GroupRecord, "device" | "signs" | "access" | "records"> {
  readonly v: 2;
  readonly sealed: boolean;
  readonly records: string;
  readonly device?: string;
  readonly signs?: string;
  readonly access?: string;
}

/** When this device first heard of another's access, and whose it was. */
export interface HeardDevice {
  readonly at: number;
  readonly account: string;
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
  const readJson = async <T>(key: string, none: T): Promise<T> => {
    const kept = (await memory.read(key)).unwrap();
    // SAFETY: only this module writes these keys, each in the one form it reads
    return kept === undefined || kept === "" ? none : (JSON.parse(kept) as T);
  };
  return {
    read: async (): Promise<GroupRecord | undefined> => {
      const kept = await readJson<WrittenRecord | undefined>(KEPT, undefined);
      if (kept === undefined) return undefined;
      const { v: _v, sealed, device, signs, access, records, ...said } = kept;
      return {
        ...said,
        records: readRecordText(records),
        device: device === undefined ? undefined : await open(device, sealed),
        signs: signs === undefined ? undefined : await open(signs, sealed),
        access: access === undefined ? undefined : fromBase64(access),
      };
    },
    keep: async (record: GroupRecord): Promise<Result<void, Error>> => {
      const { device, signs, access, records, ...said } = record;
      const written = {
        v: 2,
        ...said,
        records: writeRecordText(records),
        sealed: vault !== undefined,
        ...(device !== undefined && { device: await seal(device) }),
        ...(signs !== undefined && { signs: await seal(signs) }),
        ...(access !== undefined && { access: toBase64(access) }),
      } satisfies WrittenRecord;
      return memory.keep(KEPT, JSON.stringify(written));
    },
    /** What this device heard of somebody taking over the group it shares a key with. */
    claims: {
      read: async (): Promise<readonly SignedRecord[]> =>
        readRecordText((await memory.read(CLAIMS)).unwrap() ?? ""),
      keep: (records: readonly SignedRecord[]) => memory.keep(CLAIMS, writeRecordText(records)),
    },
    /**
     * Which devices an owner's phone has heard were let in, and when. By this device's own clock:
     * once another owner's key is stolen, what that key says about when it signed proves nothing.
     */
    heard: {
      read: async (): Promise<ReadonlyMap<string, HeardDevice>> =>
        new Map(await readJson<readonly (readonly [string, HeardDevice])[]>(HEARD, [])),
      keep: (heard: ReadonlyMap<string, HeardDevice>) =>
        memory.keep(HEARD, JSON.stringify([...heard])),
    },
  };
}
