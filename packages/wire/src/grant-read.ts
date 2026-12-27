import type { PartitionKey } from "@syncmesh/kernel";

import {
  ABILITIES,
  heldAbilities,
  isWithin,
  outerRoles,
  partitionKind,
  withoutAbilities,
} from "@syncmesh/kernel";
import { Temporal } from "@syncmesh/temporal";

import type { GrantRecord, Standing } from "./grant-record.js";
import type { Grant, GrantEntry, GrantWithin } from "./grant.js";

import { recordSlot, supersedes } from "./grant-bundle.js";

export const isPersonal = (partition: PartitionKey): boolean => partitionKind(partition) === "user";

/** What somebody is by an entry, as a standing beside it. */
function standingOf({ role, claims }: Standing): Standing {
  return role === undefined ? { claims } : { role, claims };
}

/** What a grant with no entry of its own for a partition says about it, by one that covers it. */
const entryWithin = (
  within: readonly GrantWithin[],
  partition: PartitionKey,
  own: GrantEntry | undefined,
): GrantEntry | undefined => {
  const cover = within.find(
    (each) => each.endedAt === undefined && isWithin(partition, each.partition, each.of),
  );
  if (cover === undefined) return undefined;
  const { of: _of, ...entry } = cover;
  // what they were here by name, before that ended, goes on being what earlier writes are judged by
  const earlier =
    own?.endedAt === undefined ? [] : [...own.past, { ...standingOf(own), until: own.endedAt }];
  return { ...entry, partition, past: [...earlier, ...entry.past] };
};

const latest = (instants: readonly Temporal.Instant[]): Temporal.Instant | undefined =>
  [...instants].sort((a, b) => Temporal.Instant.compare(a, b)).at(-1);

/** Newest mint first; of two minted at once, the one every device picks alike. */
const newer = (a: GrantRecord, b: GrantRecord): GrantRecord => {
  const order = Temporal.Instant.compare(b.issuedAt, a.issuedAt);
  return order > 0 || (order === 0 && b.account < a.account) ? b : a;
};

/**
 * The records of one device that stand, wherever they are read: the newest about each partition,
 * and of those only the ones of the account the newest of all names. A device is one person's, so
 * what an earlier account held on it is over, whichever parts of the two a reader was sent.
 */
export function standingRecords<R extends { readonly record: GrantRecord }>(
  records: readonly R[],
): readonly R[] {
  const held = new Map<string, R>();
  for (const each of records) {
    const slot = recordSlot(each.record);
    const current = held.get(slot);
    if (current === undefined || supersedes(each.record, current.record)) held.set(slot, each);
  }
  const [first, ...rest] = [...held.values()].map(({ record }) => record);
  const account = first && rest.reduce(newer, first).account;
  return [...held.values()].filter(({ record }) => record.account === account);
}

/** The entries of one device's records: by name, for whole kinds, and those a whole kind gives. */
function readEntries(records: readonly GrantRecord[], opened: Iterable<PartitionKey>) {
  const entries = new Map<PartitionKey, GrantEntry>();
  const within: GrantWithin[] = [];
  for (const { scope, past = [], keys: _keys, device: _device, ...entry } of records) {
    if (scope === undefined) continue;
    const said = { ...entry, past, partition: scope.partition };
    if (scope.kind === "within") within.push({ ...said, of: scope.of });
    else entries.set(scope.partition, said);
  }
  const named = [...entries.values()].filter((entry) => entry.endedAt === undefined);
  for (const partition of opened) {
    const own = entries.get(partition);
    if (own !== undefined && own.endedAt === undefined) continue;
    const covered = entryWithin(within, partition, own);
    if (covered !== undefined) entries.set(partition, covered);
  }
  return { entries, within, named };
}

/**
 * What a device's records say together: one entry per partition, and the newest word on the rest.
 *
 * @param opened Partitions this device has opened: one of them that a record covers without
 *   naming it is named by the grant too.
 */
export function createGrant(
  records: readonly [GrantRecord, ...GrantRecord[]],
  opened: Iterable<PartitionKey> = [],
): Grant {
  const newest = records.reduce(newer);
  const own = records.find((record) => record.scope === undefined);
  const { entries, within, named } = readEntries(records, opened);
  const live = [...entries.values()].filter((entry) => entry.endedAt === undefined);
  // a person's own partition declares no roles, so it says nothing about which one they hold
  const shared = live.filter((entry) => !isPersonal(entry.partition));
  const role = (shared[0] ?? newest).role;
  const keys = records.flatMap(({ scope, keys: held = [] }) =>
    scope === undefined ? [] : held.map((key) => ({ partition: scope.partition, ...key })),
  );
  return {
    account: newest.account,
    device: newest.device,
    partitions: live.map((entry) => entry.partition),
    roles: Object.fromEntries(
      live.flatMap(({ partition, role: held }) => (held === undefined ? [] : [[partition, held]])),
    ),
    abilities: Object.fromEntries(
      live
        .filter(({ claims }) => Object.hasOwn(claims, ABILITIES))
        // the names were written as texts and signed: what is no text names no ability
        .map(({ partition, claims }) => [partition, heldAbilities(claims).map(String)]),
    ),
    named: named.map((entry) => entry.partition),
    outer: Object.fromEntries(
      live.flatMap(({ partition, claims }) => {
        const roles = outerRoles(claims);
        return Object.keys(roles).length === 0 ? [] : [[partition, roles]];
      }),
    ),
    entries,
    within,
    issuedAt: newest.issuedAt,
    expiresAt: own?.expiresAt ?? latest(records.map((each) => each.expiresAt)) ?? newest.expiresAt,
    claims: withoutAbilities(newest.claims),
    ...(keys.length > 0 && { keys }),
    ...(role !== undefined && shared.every((entry) => entry.role === role) && { role }),
  };
}

/**
 * A grant as it reads for one partition: with an entry there where one covers it without naming
 * it. What anybody else's access is judged by, since this device opens only partitions of its own.
 */
export function grantIn(grant: Grant, partition: PartitionKey | undefined): Grant {
  if (partition === undefined || grant.within.length === 0) return grant;
  const own = grant.entries.get(partition);
  if (own !== undefined && own.endedAt === undefined) return grant;
  const covered = entryWithin(grant.within, partition, own);
  return covered === undefined
    ? grant
    : {
        ...grant,
        partitions: [...grant.partitions, partition],
        entries: new Map([...grant.entries, [partition, covered]]),
      };
}
