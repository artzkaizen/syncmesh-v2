import type { Trust } from "@syncmesh/client";
import type { PeerId, SeqNum } from "@syncmesh/kernel";
import type { GroupKeys, GroupOwner, Identity } from "@syncmesh/wire";

import { parseSeqNum } from "@syncmesh/kernel";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, readGroups } from "@syncmesh/wire";

import type { GroupRecord } from "./group-record.js";

/** The end of what an instant can say, and of what a device can number. */
const ALWAYS = Temporal.Instant.fromEpochMilliseconds(8.64e15);
const EVERY_WRITE = parseSeqNum(Number.MAX_SAFE_INTEGER).unwrap();

/** What a device believes of its group, from the records it has heard. */
export interface GroupStanding {
  /** Whoever owns the group now, the first one first. */
  readonly owners: readonly GroupOwner[];
  /** This device's own ownership, where it is one of them. */
  readonly mine: GroupOwner | undefined;
  /** The trust its copy opens with. */
  readonly trust: Trust;
}

/** How far each owner's phone wrote as one, whichever of its keys signed for others. */
const writers = ({ owners, ended }: GroupKeys): ReadonlyMap<PeerId, SeqNum> => {
  const last = new Map<PeerId, SeqNum>();
  for (const { signing, device } of owners) {
    const through = ended.get(signing)?.through ?? EVERY_WRITE;
    const known = last.get(device);
    if (known === undefined || through > known) last.set(device, through);
  }
  return last;
};

/**
 * Who a device in a group believes: every owner signs access and writes corrections, each until
 * the group's own words said otherwise. No two owners' devices name the same one first, which
 * changes nothing they conclude: what one owner says is the group's word on every device.
 */
export function readStanding(
  { recovery, records, signs }: Pick<GroupRecord, "recovery" | "records" | "signs">,
  self: Identity,
): GroupStanding {
  const keys = readGroups(records).find((group) => group.recovery === recovery) ?? {
    recovery,
    owners: [],
    ended: new Map<PeerId, never>(),
  };
  const signer = signs === undefined ? self : createIdentity(signs).unwrap();
  const owners = keys.owners.filter(({ signing }) => !keys.ended.has(signing));
  const mine = owners.find(({ signing }) => signing === signer.peerId);
  const [first] = owners;
  // with no owner left there is still a key nobody can sign access or a correction with
  const issuer = mine?.signing ?? first?.signing ?? recovery;
  const authority = mine?.device ?? first?.device ?? recovery;
  const before = keys.owners.find((owner) => owner.before !== undefined);
  return {
    owners,
    mine,
    trust: {
      issuer,
      authority,
      ...(mine !== undefined && { issuerKey: signer }),
      earlier: [
        ...keys.owners
          .filter(({ signing }) => signing !== issuer)
          .map(({ signing }) => ({
            key: signing,
            until: keys.ended.get(signing)?.until ?? ALWAYS,
          })),
        ...(before?.before === undefined
          ? []
          : [
              {
                key: before.before.key,
                until: before.at,
                devices: new Set(before.before.devices),
              },
            ]),
      ],
      retired: [...writers(keys)]
        .filter(([device]) => device !== authority)
        .map(([peer, through]) => ({ peer, through })),
    },
  };
}
