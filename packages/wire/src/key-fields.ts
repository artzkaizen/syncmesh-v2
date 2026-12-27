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

/** What each signed record about a mesh's keys begins with. They travel beside those of access. */
export const KEY_RECORD = {
  signing: "syncmesh/signing-key",
  server: "syncmesh/server-key",
  owner: "syncmesh/group-owner",
  ended: "syncmesh/group-key-ended",
} as const;

const KINDS: ReadonlySet<CborValue> = new Set(Object.values(KEY_RECORD));

export const signRecord = (by: Identity, core: CborValue): SignedRecord => {
  const bytes = encodeCbor(core);
  return { core: bytes, sig: by.sign(bytes) };
};

export const signedBy = ({ core, sig }: SignedRecord, key: PeerId): boolean =>
  verify(core, sig, hexToBytes(key).unwrap());

/* oxlint-disable anti-slop/no-runtime-typeof -- the wire boundary of these records: each field is narrowed here before anything believes it */
export const instant = (value: CborValue | undefined): Temporal.Instant | undefined =>
  typeof value === "number" && Math.abs(value) <= 8.64e15
    ? Temporal.Instant.fromEpochMilliseconds(Math.trunc(value))
    : undefined;

export const peer = (value: CborValue | undefined): PeerId | undefined =>
  value instanceof Uint8Array ? parsePeerId(bytesToHex(value)).unwrapOr(undefined) : undefined;

export const count = (value: CborValue | undefined): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

export const sequence = (value: CborValue | undefined): SeqNum | undefined =>
  typeof value === "number" ? parseSeqNum(value).unwrapOr(undefined) : undefined;

export const words = (value: CborValue | undefined): string | undefined =>
  typeof value === "string" ? value : undefined;

export const isList = (value: CborValue | undefined): value is readonly CborValue[] =>
  Array.isArray(value);
/* oxlint-enable anti-slop/no-runtime-typeof */

export const fields = ({ core }: SignedRecord): readonly CborValue[] => {
  const read = decodeCbor(core).unwrapOr(null);
  return isList(read) ? read : [];
};

/** Whether a record beside those of access is about a mesh's keys. */
export const isKeyRecord = (record: SignedRecord): boolean => {
  const [kind] = fields(record);
  return kind !== undefined && KINDS.has(kind);
};
