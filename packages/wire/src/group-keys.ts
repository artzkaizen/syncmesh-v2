import type { PeerId, SeqNum } from "@syncmesh/kernel";
import type { Temporal } from "@syncmesh/temporal";

import type { SignedRecord } from "./grant-bundle.js";
import type { Identity } from "./identity.js";

import { sameRecord } from "./grant-bundle.js";
import { hexToBytes } from "./hex.js";
import {
  KEY_RECORD,
  fields,
  instant,
  isList,
  peer,
  sequence,
  signRecord,
  signedBy,
  words,
} from "./key-fields.js";

/**
 * Who owns a group that has no server (plan/api-redesign.md, 15.15), as two kinds of record that
 * only the group's recovery key signs. Each says one thing and none replaces another, so two
 * phones that were apart agree once each has heard the other's. They travel beside the records of
 * access, as a server's do.
 */

/** A group as its records name it: the same in every record, whoever made it. */
export interface GroupName {
  /** What the group's devices find each other by; it outlives every key. */
  readonly mesh: string;
  readonly partition: string;
  readonly id: string;
  readonly name: string;
}

/** The devices of a group that shared one key, as whoever took it over knew them. */
export interface SharedBefore {
  readonly key: PeerId;
  /** Nobody else's access under that key is believed: whoever has the secret could sign some. */
  readonly devices: readonly PeerId[];
}

/** One owner: the key they sign access with, and the phone it is on. */
export interface GroupOwner extends GroupName {
  readonly signing: PeerId;
  readonly device: PeerId;
  readonly at: Temporal.Instant;
  /** What the group was before it had an owner, where it shared one key. */
  readonly before?: SharedBefore | undefined;
}

/** An owner's key that signs no more. */
export interface EndedOwner {
  readonly signing: PeerId;
  /** What it signed up to then is still believed; nothing at all where that is the epoch. */
  readonly until: Temporal.Instant;
  /** The last write of its phone that counts as an owner's; absent where every one does. */
  readonly through?: SeqNum | undefined;
}

/** What the records of one group say together. */
export interface GroupKeys {
  /** Who alone may say who owns the group. */
  readonly recovery: PeerId;
  /** Everybody who ever was an owner, the first one first. */
  readonly owners: readonly GroupOwner[];
  readonly ended: ReadonlyMap<PeerId, EndedOwner>;
}

export const signGroupOwner = (
  recovery: Identity,
  { signing, device, at, mesh, partition, id, name, before }: GroupOwner,
): SignedRecord =>
  signRecord(recovery, [
    KEY_RECORD.owner,
    hexToBytes(recovery.peerId).unwrap(),
    hexToBytes(signing).unwrap(),
    hexToBytes(device).unwrap(),
    at.epochMilliseconds,
    [mesh, partition, id, name],
    before === undefined
      ? null
      : [hexToBytes(before.key).unwrap(), before.devices.map((each) => hexToBytes(each).unwrap())],
  ]);

export const signEndedOwner = (
  recovery: Identity,
  { signing, until, through }: EndedOwner,
): SignedRecord =>
  signRecord(recovery, [
    KEY_RECORD.ended,
    hexToBytes(recovery.peerId).unwrap(),
    hexToBytes(signing).unwrap(),
    until.epochMilliseconds,
    through ?? null,
  ]);

const readBefore = (
  value: ReturnType<typeof fields>[number] | undefined,
): SharedBefore | undefined => {
  const [key, devices] = isList(value) ? value : [];
  const shared = peer(key);
  return shared === undefined || !isList(devices)
    ? undefined
    : { key: shared, devices: devices.flatMap((each) => peer(each) ?? []) };
};

/** The recovery key a record of a group says it was signed by, once that is found to be so. */
const signer = (record: SignedRecord): PeerId | undefined => {
  const [kind, recovery] = fields(record);
  if (kind !== KEY_RECORD.owner && kind !== KEY_RECORD.ended) return undefined;
  const key = peer(recovery);
  return key !== undefined && signedBy(record, key) ? key : undefined;
};

const readOwner = (record: SignedRecord): GroupOwner | undefined => {
  const [kind, , signs, on, when, named, before] = fields(record);
  if (kind !== KEY_RECORD.owner) return undefined;
  const [signing, device, at] = [peer(signs), peer(on), instant(when)];
  const [mesh, partition, id, name] = (isList(named) ? named : []).map(words);
  if (signing === undefined || device === undefined || at === undefined) return undefined;
  if (mesh === undefined || partition === undefined || id === undefined || name === undefined)
    return undefined;
  return { signing, device, at, mesh, partition, id, name, before: readBefore(before) };
};

const readEnded = (record: SignedRecord): EndedOwner | undefined => {
  const [kind, , signs, when, through] = fields(record);
  if (kind !== KEY_RECORD.ended) return undefined;
  const [signing, until] = [peer(signs), instant(when)];
  return signing === undefined || until === undefined
    ? undefined
    : { signing, until, through: sequence(through) };
};

/** The one of two ends of a key that leaves it less: said twice, the stricter holds everywhere. */
const stricter = (a: EndedOwner, b: EndedOwner): EndedOwner => ({
  signing: a.signing,
  until: a.until.epochMilliseconds <= b.until.epochMilliseconds ? a.until : b.until,
  through:
    a.through === undefined || (b.through !== undefined && b.through < a.through)
      ? b.through
      : a.through,
});

interface Reading {
  readonly owners: GroupOwner[];
  readonly ended: Map<PeerId, EndedOwner>;
}
const unread = (): Reading => ({ owners: [], ended: new Map() });

/** The groups some records are of, by the recovery key each was signed by. A forged one is of none. */
export function readGroups(records: readonly SignedRecord[]): readonly GroupKeys[] {
  const groups = new Map<PeerId, Reading>();
  for (const record of records) {
    const recovery = signer(record);
    if (recovery === undefined) continue;
    const group = groups.get(recovery) ?? unread();
    groups.set(recovery, group);
    const owner = readOwner(record);
    if (owner !== undefined && !group.owners.some(({ signing }) => signing === owner.signing))
      group.owners.push(owner);
    const end = readEnded(record);
    const before = end && group.ended.get(end.signing);
    if (end !== undefined)
      group.ended.set(end.signing, before === undefined ? end : stricter(before, end));
  }
  return [...groups].map(([recovery, { owners, ended }]) => ({
    recovery,
    // by time and then by key, so every device names the same one first
    owners: owners.sort(
      (a, b) => a.at.epochMilliseconds - b.at.epochMilliseconds || (a.signing < b.signing ? -1 : 1),
    ),
    ended,
  }));
}

/** The records of one group among some, each once. */
export const groupRecords = (
  recovery: PeerId,
  records: readonly SignedRecord[],
): readonly SignedRecord[] =>
  records
    .filter((record) => signer(record) === recovery)
    .filter((record, at, all) => all.findIndex((each) => sameRecord(each, record)) === at);
