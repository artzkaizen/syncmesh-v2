import { parsePartitionKey, parseSeqNum } from "@syncmesh/kernel";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { Temporal } from "@syncmesh/temporal";
import { describe, expect, test } from "bun:test";

import {
  createGrantRegistry,
  createIdentity,
  groupRecords,
  issueGrant,
  readGroups,
  signEndedOwner,
  signGroupOwner,
} from "../index.js";

const at = (ms: number) => Temporal.Instant.fromEpochMilliseconds(ms);
const key = (n: number) => createIdentity(seed(n)).unwrap();
const [WORDS, OTHERS, ADA, BEN] = [key(1), key(2), key(3), key(4)];
const group = { mesh: "m", partition: "site", id: "12", name: "Depot" };
const owner = (who: typeof ADA, when: number) => ({
  ...group,
  signing: who.peerId,
  device: who.peerId,
  at: at(when),
});

describe("who owns a group with no server", () => {
  test("is every owner its words named, less those they ended, in whatever order they are heard", () => {
    const ended = { signing: ADA.peerId, until: at(5), through: parseSeqNum(9).unwrap() };
    const records = [
      signEndedOwner(WORDS, ended),
      signGroupOwner(WORDS, owner(BEN, 4)),
      signGroupOwner(WORDS, owner(ADA, 1)),
    ];
    const [read] = readGroups(records);
    expect(read?.recovery).toBe(WORDS.peerId);
    expect(read?.owners.map(({ signing }) => signing)).toEqual([ADA.peerId, BEN.peerId]);
    expect(read?.ended.get(ADA.peerId)).toEqual(ended);
    expect(readGroups([...records].reverse())).toEqual(readGroups(records));
    // two ends of one key leave it what the stricter does
    const sooner = signEndedOwner(WORDS, { signing: ADA.peerId, until: at(2) });
    const [strict] = readGroups([...records, sooner]);
    expect(strict?.ended.get(ADA.peerId)).toEqual({ ...ended, until: at(2) });
  });

  test("is said by its words alone: another key speaks of another group", () => {
    const mine = signGroupOwner(WORDS, owner(ADA, 1));
    const theirs = signGroupOwner(OTHERS, owner(BEN, 2));
    expect(readGroups([mine, theirs])).toHaveLength(2);
    expect(groupRecords(WORDS.peerId, [mine, theirs, mine])).toEqual([mine]);
    // one that names the words and was not signed by them is of no group at all
    expect(readGroups([{ core: mine.core, sig: theirs.sig }])).toEqual([]);
  });

  test("keeps what the group was when it shared a key", () => {
    const before = { key: OTHERS.peerId, devices: [ADA.peerId, BEN.peerId] };
    const [read] = readGroups([signGroupOwner(WORDS, { ...owner(ADA, 1), before })]);
    expect(read?.owners[0]?.before).toEqual(before);
  });
});

test("a key believed about some devices lets nobody else in", () => {
  const grantOf = (who: typeof ADA) =>
    issueGrant(OTHERS, {
      account: who.peerId,
      device: who.peerId,
      partitions: [parsePartitionKey("site:12").unwrap()],
      validFor: Temporal.Duration.from({ hours: 1 }),
      now: at(10),
    });
  const registry = createGrantRegistry({
    issuer: WORDS.peerId,
    earlier: [{ key: OTHERS.peerId, until: at(20), devices: new Set([ADA.peerId]) }],
    now: () => at(15),
  });
  expect(registry.register(grantOf(ADA)).isOk()).toBe(true);
  expect(registry.register(grantOf(BEN)).isErr()).toBe(true);
});
