import type { SignedRecord } from "@syncmesh/wire";

import { groupRecords, readGroups } from "@syncmesh/wire";

import type { AccessReading } from "./access.js";
import type { rememberGroup } from "./group-record.js";
import type { SharedAccess } from "./shared-key.js";

/** What the status of a device reads once somebody took over the group it shares a key with. */
const moved = (names: readonly string[]): AccessReading["said"] => ({
  state: "group-moved",
  message:
    names.length === 1
      ? `This group has an owner now, on another phone: ${names.join()}. Take an invite from them to go on with everybody who moves; until then this device keeps what it has, and syncs with whoever stays.`
      : `Several devices took this group over: ${names.join(", ")}. Agree on one and take an invite from its owner; until then this device keeps what it has, and syncs with whoever stays.`,
});

/**
 * Follows what a device that shares a key hears of the group being taken over. Whoever has the
 * key could say so, and none is followed: the device keeps each claim, hands it on, and its
 * status says there is one to choose.
 */
export function followClaims(deps: {
  readonly shared: SharedAccess | undefined;
  readonly kept: ReturnType<typeof rememberGroup>["claims"];
  readonly told: () => void;
}) {
  const { shared, kept, told } = deps;
  let records: readonly SignedRecord[] = [];
  /** The takeovers among some records of the group this device shares a key with. */
  const claimed = (among: readonly SignedRecord[]) =>
    readGroups(among).filter(({ owners }) =>
      owners.some(({ before }) => before?.key === shared?.signs.peerId),
    );
  return {
    /** What this device heard before, and hands on with every access it passes. */
    open: async (): Promise<() => readonly SignedRecord[]> => {
      records = await kept.read();
      return () => records;
    },
    hear: async (among: readonly SignedRecord[]): Promise<void> => {
      if (shared === undefined) return;
      const all = [...records, ...among];
      const next = claimed(all).flatMap(({ recovery }) => groupRecords(recovery, all));
      if (next.length <= records.length) return;
      records = next;
      told();
      // unkept, it is heard again from the next device that knows
      await kept.keep(next);
    },
    said: (): AccessReading["said"] => {
      const names = claimed(records).map(({ recovery, owners }) => {
        const [first] = owners;
        return `${first?.name ?? ""} (${recovery.slice(0, 6)})`;
      });
      return names.length === 0 ? undefined : moved(names);
    },
  };
}
