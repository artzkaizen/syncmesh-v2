import type { Trust } from "@syncmesh/client";
import type { PeerId } from "@syncmesh/kernel";
import type { BelievedKeys, SignedRecord } from "@syncmesh/wire";

import { parsePeerId, parseSeqNum } from "@syncmesh/kernel";
import { Result, type Result as ResultType } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import { followKeys } from "@syncmesh/wire";

import type { AnsweredKeys } from "../access/http.js";
import type { DeviceMemory } from "../install-memory.js";

import { fromBase64, toBase64 } from "../bytes.js";

/** What a device believes of its server's keys, and the records it believes it by. */
export interface Believed extends BelievedKeys {
  readonly records: readonly SignedRecord[];
}

/** Where a device kept the one key it knew, before a server could have more. */
const SERVER = "server";
const KEYS = "server.keys";

/** A device's first word of its server's keys: what that server's own answer says of itself. */
export const firstBelieved = (server: PeerId, told?: AnsweredKeys): Believed => {
  const signing = told === undefined ? server : parsePeerId(told.signing).unwrapOr(server);
  const records = readRecords(told);
  const believed = {
    recovery: told?.recovery,
    signing,
    signingAt: 0,
    earlier: [],
    server: signing,
    serverAt: 0,
    retired: [],
  };
  // the records say how often the key was replaced already, so an older one never moves it back
  const said = followKeys(believed, records) ?? believed;
  return { ...said, earlier: said.earlier.filter(({ key }) => key !== signing), server, records };
};

/** The records an answer carries, as they were signed; what is not one is left out. */
export const readRecords = (told: AnsweredKeys | undefined): readonly SignedRecord[] =>
  (told?.records ?? []).flatMap(([core, sig]) =>
    Result.try(() => ({ core: fromBase64(core), sig: fromBase64(sig) }))
      .map((record) => [record])
      .unwrapOr([]),
  );

/** What a device believes after these records; nothing where they say nothing new. */
export const hearKeys = (
  held: Believed,
  records: readonly SignedRecord[],
): Believed | undefined => {
  const next = followKeys(held, records);
  return next === undefined ? undefined : { ...next, records };
};

/** The trust a device's copy opens with. */
export const believedTrust = (
  believed: Believed,
  onKeys: (records: readonly SignedRecord[]) => void,
): Trust => ({
  issuer: believed.signing,
  authority: believed.server,
  retired: believed.retired.map(({ peer, through }) => ({
    peer,
    through: through ?? parseSeqNum(Number.MAX_SAFE_INTEGER).unwrap(),
  })),
  earlier: believed.earlier,
  onKeys,
  ...(believed.records.length > 0 && { keys: () => believed.records }),
});

/** Keeps what a device believes across restarts, beside its own key. */
export const rememberBelieved = (memory: DeviceMemory) => ({
  read: async (): Promise<ResultType<Believed | undefined, Error>> => {
    const kept = await memory.read(KEYS);
    if (kept.isErr()) return Result.err(kept.error);
    if (kept.value !== undefined)
      // SAFETY: only `keep` below writes this value, in this form
      return Result.ok(readBelieved(JSON.parse(kept.value) as WrittenBelieved));
    const one = await memory.read(SERVER);
    if (one.isErr()) return Result.err(one.error);
    const server = parsePeerId(one.value ?? "").unwrapOr(undefined);
    return Result.ok(server === undefined ? undefined : firstBelieved(server));
  },
  keep: (believed: Believed): Promise<ResultType<void, Error>> =>
    memory.keep(KEYS, JSON.stringify(writeBelieved(believed))),
});

/** As it is written down: times as milliseconds, bytes as base64. */
export const writeBelieved = ({ earlier, restored, records, ...said }: Believed) => ({
  ...said,
  earlier: earlier.map(({ key, until }) => ({ key, until: until.epochMilliseconds })),
  restored: restored?.epochMilliseconds,
  records: records.map(({ core, sig }) => [toBase64(core), toBase64(sig)] as const),
});

/** {@link Believed} as plain data: what is kept, and what one copy hands another. */
export type WrittenBelieved = ReturnType<typeof writeBelieved>;

/** {@link Believed} back from plain data. */
export const readBelieved = (kept: WrittenBelieved): Believed => {
  return {
    ...kept,
    earlier: kept.earlier.map(({ key, until }) => ({
      key,
      until: Temporal.Instant.fromEpochMilliseconds(until),
    })),
    restored:
      kept.restored === undefined
        ? undefined
        : Temporal.Instant.fromEpochMilliseconds(kept.restored),
    records: kept.records.map(([core, sig]) => ({ core: fromBase64(core), sig: fromBase64(sig) })),
  };
};
