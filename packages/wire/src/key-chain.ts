import type { PeerId, SeqNum } from "@syncmesh/kernel";
import type { Temporal } from "@syncmesh/temporal";

import type { CborValue } from "./cbor.js";
import type { SignedRecord } from "./grant-bundle.js";
import type { Identity } from "./identity.js";

import { encodeCbor } from "./cbor.js";
import { hexToBytes } from "./hex.js";
import {
  KEY_RECORD,
  count,
  fields,
  instant,
  isList,
  peer,
  sequence,
  signRecord,
  signedBy,
} from "./key-fields.js";

/**
 * Which keys a mesh's server has (plan/api-redesign.md, 15.0 part 4 and 15.3), as two kinds of
 * signed record. They travel beside the records of access, so whoever hands on a device's access
 * hands on what it takes to believe it.
 */
const { signing: SIGNING, server: SERVER } = KEY_RECORD;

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

/** The bytes of a {@link SigningKeyRecord}, for a recovery key that is not here to sign them. */
export const signingKeyCore = ({ n, key, at, overlap }: SigningKeyRecord): Uint8Array =>
  encodeCbor([
    SIGNING,
    n,
    hexToBytes(key).unwrap(),
    at.epochMilliseconds,
    overlap.epochMilliseconds,
  ]);

export const signSigningKey = (recovery: Identity, record: SigningKeyRecord): SignedRecord => {
  const core = signingKeyCore(record);
  return { core, sig: recovery.sign(core) };
};

export const signServerKey = (
  signing: Identity,
  { n, key, at, retired, restored }: ServerKeyRecord,
): SignedRecord =>
  signRecord(signing, [
    SERVER,
    n,
    hexToBytes(key).unwrap(),
    at.epochMilliseconds,
    retired.map(({ peer, through }): CborValue => [hexToBytes(peer).unwrap(), through ?? null]),
    restored?.epochMilliseconds ?? null,
  ]);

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
    const last = sequence(through);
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
