import type { PeerId, SeqNum } from "@syncmesh/kernel";

import { parsePeerId, parseSeqNum } from "@syncmesh/kernel";
import { Temporal } from "@syncmesh/temporal";

import type { CborValue } from "./cbor.js";
import type { SignedRecord } from "./grant-bundle.js";
import type { Identity } from "./identity.js";

import { decodeCbor } from "./cbor-decode.js";
import { encodeCbor } from "./cbor.js";
import { bytesToHex, hexToBytes } from "./hex.js";
import { verify } from "./identity.js";

/**
 * Which keys a mesh's server has (plan/api-redesign.md, 15.0 part 4 and 15.3), as two kinds of
 * signed record. They travel beside the records of access, so whoever hands on a device's access
 * hands on what it takes to believe it.
 */
const SIGNING = "syncmesh/signing-key";
const SERVER = "syncmesh/server-key";

/** The key that signs access from now on, said by the recovery key alone. */
export interface SigningKeyRecord {
  /** Counts replacements from 1: a device follows the highest it has heard of. */
  readonly n: number;
  readonly key: PeerId;
  readonly at: Temporal.Instant;
  /**
   * Until when what the key before it signed is still believed. At once, where that key was
   * stolen; one lifetime of access later otherwise.
   */
  readonly overlap: Temporal.Instant;
}

/** One key the server wrote with before. */
export interface RetiredKey {
  readonly peer: PeerId;
  /** Its last write; absent where that is not known, as after a restore from a backup. */
  readonly through?: SeqNum | undefined;
}

/** The key the server writes with from now on, said by the signing key. */
export interface ServerKeyRecord {
  /** Counts the server's keys from 1. */
  readonly n: number;
  readonly key: PeerId;
  readonly at: Temporal.Instant;
  /** Every key it had before, each with where it ended. */
  readonly retired: readonly RetiredKey[];
  /** The server went back to a backup of this time: what it accepted since, it may lack. */
  readonly restored?: Temporal.Instant | undefined;
}

const sign = (by: Identity, core: CborValue): SignedRecord => {
  const bytes = encodeCbor(core);
  return { core: bytes, sig: by.sign(bytes) };
};

export const signSigningKey = (
  recovery: Identity,
  { n, key, at, overlap }: SigningKeyRecord,
): SignedRecord =>
  sign(recovery, [
    SIGNING,
    n,
    hexToBytes(key).unwrap(),
    at.epochMilliseconds,
    overlap.epochMilliseconds,
  ]);

export const signServerKey = (
  signing: Identity,
  { n, key, at, retired, restored }: ServerKeyRecord,
): SignedRecord =>
  sign(signing, [
    SERVER,
    n,
    hexToBytes(key).unwrap(),
    at.epochMilliseconds,
    retired.map(({ peer, through }): CborValue => [hexToBytes(peer).unwrap(), through ?? null]),
    restored?.epochMilliseconds ?? null,
  ]);

/* oxlint-disable anti-slop/no-runtime-typeof -- the wire boundary of these records: each field is narrowed here before anything believes it */
const instant = (value: CborValue | undefined): Temporal.Instant | undefined =>
  typeof value === "number" && Math.abs(value) <= 8.64e15
    ? Temporal.Instant.fromEpochMilliseconds(Math.trunc(value))
    : undefined;

const peer = (value: CborValue | undefined): PeerId | undefined =>
  value instanceof Uint8Array ? parsePeerId(bytesToHex(value)).unwrapOr(undefined) : undefined;

const count = (value: CborValue | undefined): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

const isList = (value: CborValue | undefined): value is readonly CborValue[] =>
  Array.isArray(value);

const fields = ({ core }: SignedRecord): readonly CborValue[] => {
  const read = decodeCbor(core).unwrapOr(null);
  return isList(read) ? read : [];
};

/** Whether a record beside those of access is about the server's keys. */
export const isKeyRecord = (record: SignedRecord): boolean => {
  const [kind] = fields(record);
  return kind === SIGNING || kind === SERVER;
};

const signedBy = ({ core, sig }: SignedRecord, key: PeerId): boolean =>
  verify(core, sig, hexToBytes(key).unwrap());

const readSigning = (record: SignedRecord, recovery: PeerId): SigningKeyRecord | undefined => {
  const [kind, n, key, at, overlap] = fields(record);
  const said = { n: count(n), key: peer(key), at: instant(at), overlap: instant(overlap) };
  if (kind !== SIGNING || !signedBy(record, recovery)) return undefined;
  const { n: number, key: next, at: when, overlap: until } = said;
  return number === undefined || next === undefined || when === undefined || until === undefined
    ? undefined
    : { n: number, key: next, at: when, overlap: until };
};

const readRetired = (value: CborValue | undefined): readonly RetiredKey[] =>
  (isList(value) ? value : []).flatMap((each) => {
    const [key, through] = isList(each) ? each : [];
    const named = peer(key);
    if (named === undefined) return [];
    const last = typeof through === "number" ? parseSeqNum(through).unwrapOr(undefined) : undefined;
    return [last === undefined ? { peer: named } : { peer: named, through: last }];
  });

const readServer = (record: SignedRecord, signing: PeerId): ServerKeyRecord | undefined => {
  const [kind, n, key, at, retired, restored] = fields(record);
  if (kind !== SERVER || !signedBy(record, signing)) return undefined;
  const [number, next, when] = [count(n), peer(key), instant(at)];
  return number === undefined || next === undefined || when === undefined
    ? undefined
    : {
        n: number,
        key: next,
        at: when,
        retired: readRetired(retired),
        restored: instant(restored),
      };
};
/* oxlint-enable anti-slop/no-runtime-typeof */

/** What a device believes of its server's keys. */
export interface BelievedKeys {
  /** Who alone may replace the signing key; absent where the server has none. */
  readonly recovery?: PeerId | undefined;
  readonly signing: PeerId;
  /** The number of the replacement that named it; 0 for the first. */
  readonly signingAt: number;
  /** Signing keys before it, each believed until a time. */
  readonly earlier: readonly { readonly key: PeerId; readonly until: Temporal.Instant }[];
  /** The key the server writes with. */
  readonly server: PeerId;
  readonly serverAt: number;
  readonly retired: readonly RetiredKey[];
  readonly restored?: Temporal.Instant | undefined;
}

/** The first of the highest number, or nothing where two that differ have it. */
const highest = <R extends { readonly n: number; readonly key: PeerId }>(
  records: readonly R[],
): R | undefined => {
  const top = Math.max(...records.map(({ n }) => n));
  const [first, ...rest] = records.filter(({ n }) => n === top);
  return rest.some(({ key }) => key !== first?.key) ? undefined : first;
};

/**
 * What a device believes once it has heard these records: the highest-numbered replacement of the
 * signing key its recovery key signed, then the highest-numbered key of the server that one named.
 * Two replacements with one number are both left out. Nothing here moves back.
 *
 * @returns `undefined` where nothing it did not know is said.
 */
export function followKeys(
  held: BelievedKeys,
  records: readonly SignedRecord[],
): BelievedKeys | undefined {
  const { recovery } = held;
  const replaced = highest(
    recovery === undefined
      ? []
      : records.flatMap((each) => {
          const read = readSigning(each, recovery);
          return read !== undefined && read.n > held.signingAt ? [read] : [];
        }),
  );
  const believed: BelievedKeys =
    replaced === undefined
      ? held
      : {
          ...held,
          signing: replaced.key,
          signingAt: replaced.n,
          earlier: [{ key: held.signing, until: replaced.overlap }, ...held.earlier],
        };
  const server = highest(
    records.flatMap((each) => {
      const read = readServer(each, believed.signing);
      return read !== undefined && read.n > held.serverAt ? [read] : [];
    }),
  );
  if (server === undefined)
    // the signing key wrote for the server itself until a record says another key does
    return replaced === undefined ? undefined : { ...believed, server: replaced.key };
  return {
    ...believed,
    server: server.key,
    serverAt: server.n,
    retired: server.retired,
    restored: server.restored,
  };
}
