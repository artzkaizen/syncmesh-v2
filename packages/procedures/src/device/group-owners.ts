import type { SeqNum } from "@syncmesh/kernel";
import type { SignedRecord } from "@syncmesh/wire";

import { parseSeqNum } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import {
  createIdentity,
  randomBytes,
  signEndedOwner,
  signGroupOwner,
  type GroupOwner,
} from "@syncmesh/wire";

import type { GroupSeat, OwnedGroup } from "./group-seat.js";
import type { Group, GroupAccess, ReplaceKeyOptions } from "./group-types.js";

import { topRole } from "../access/choice.js";
import { ownedBy, signMember } from "./group-seat.js";
import { renewMember } from "./group-signing.js";
import { refused } from "./group-types.js";
import { readWords } from "./group-words.js";

const NEVER = Temporal.Instant.fromEpochMilliseconds(0);
/** Writes are numbered from one, and a phone's first was made before anybody could steal it. */
const FIRST_WRITE = parseSeqNum(1).unwrap();

/** The last write of a phone made by a time, as far as this device has heard. */
const lastWrite = async (
  { mesh }: OwnedGroup,
  device: GroupOwner["device"],
  since: Temporal.Instant | undefined,
): Promise<SeqNum> => {
  const { engine } = mesh;
  if (since === undefined) return engine.coverage().synced.get(device) ?? FIRST_WRITE;
  const others = new Map([...engine.coverage().synced].filter(([author]) => author !== device));
  const held = (await engine.eventsSince(others)).unwrapOr([]);
  const before = held.filter(
    ({ event }) => event.peerId === device && Temporal.Instant.compare(event.hlc[0], since) <= 0,
  );
  return before.reduce(
    (last, { event }) => (event.seqNum > last ? event.seqNum : last),
    FIRST_WRITE,
  );
};

/** Who may sign for a group: what only its words change. */
export const createOwners = (seat: GroupSeat) => {
  /** An owned group, and the key its words are, once they are found to be its words. */
  const withWords = (group: Group, words: string) =>
    ownedBy(seat, group).andThen((own) =>
      readWords(words).andThen((recovery) =>
        recovery.peerId === own.record.recovery
          ? Result.ok({ ...own, recovery })
          : refused(`these are the words of another group than ${own.record.name}`),
      ),
    );

  /** Says something new about who owns the group, on this device and on each as it hears. */
  const say = async (
    { record }: OwnedGroup,
    said: readonly SignedRecord[],
    kept: Parameters<GroupSeat["enter"]>[0] = record,
  ) =>
    (await seat.enter({ ...kept, records: [...record.records, ...said] })).isErr()
      ? refused("this device could not keep what was said, so nothing was")
      : Result.ok(undefined);

  const accountOn = ({ mesh }: OwnedGroup, { device }: Pick<GroupOwner, "device">) =>
    mesh.grants.latest(device)?.account;

  /** The owners whose key is to be replaced: whoever is named, or the only one it can be. */
  const replaced = (own: OwnedGroup, user: string | undefined) => {
    const { mine, owners } = own.standing;
    const others = owners.filter(({ signing }) => signing !== mine?.signing);
    if (user !== undefined) {
      const theirs = owners.filter((owner) => accountOn(own, owner) === user);
      return theirs.length === 0
        ? refused(`${user} is no owner of ${own.record.name}`)
        : Result.ok(theirs);
    }
    const [only, ...more] = others;
    if (more.length > 0)
      return refused(
        `${own.record.name} has several other owners: say whose key with \`user\`, one of ${others.map((owner) => accountOn(own, owner) ?? owner.device).join(", ")}`,
      );
    return Result.ok(only === undefined ? (mine === undefined ? [] : [mine]) : [only]);
  };

  /**
   * Until when what this phone heard may be relied on, where nobody says when a key was stolen. A
   * phone the group was put on from its words heard everything after the one it stands in for was
   * gone, so it relies on nothing it heard.
   */
  const knownFrom = (
    { record, standing: { mine, owners } }: OwnedGroup,
    now: Temporal.Instant,
  ): Temporal.Instant => {
    const cameBack = record.signs !== undefined && owners[0]?.signing !== mine?.signing;
    return cameBack && mine !== undefined ? mine.at : now;
  };

  /** Signs again for whoever this phone heard was let in before a key was stolen. */
  const vouchAgain = async (
    own: OwnedGroup,
    gone: readonly GroupOwner[],
    since: Temporal.Instant,
  ) => {
    const heard = await seat.heard.read();
    for (const { device } of own.mesh.grants.all()) {
      const at = heard.get(device)?.at;
      if (gone.some((owner) => owner.device === device)) continue;
      if (at !== undefined && at <= since.epochMilliseconds) renewMember(own.mesh, device);
    }
  };

  const replaceKey = async (
    group: Group,
    { words, stolen = false, since, user }: ReplaceKeyOptions,
  ) => {
    const owned = withWords(group, words);
    if (owned.isErr()) return owned;
    const own = owned.value;
    const found = replaced(own, user);
    if (found.isErr()) return found;
    const at = seat.clock();
    const { mine } = own.standing;
    const said: SignedRecord[] = [];
    let kept = own.record;
    for (const { signing, device } of found.value) {
      const ours = signing === mine?.signing;
      const through = stolen && !ours ? await lastWrite(own, device, since) : undefined;
      said.push(signEndedOwner(own.recovery, { signing, until: stolen ? NEVER : at, through }));
      if (!ours) continue;
      const signs = randomBytes(32);
      const next = { ...mine, signing: createIdentity(signs).unwrap().peerId, at };
      said.push(signGroupOwner(own.recovery, next));
      kept = { ...kept, signs };
    }
    const others = found.value.filter(({ signing }) => signing !== mine?.signing);
    if (stolen && others.length > 0) await vouchAgain(own, others, since ?? knownFrom(own, at));
    return say(own, said, kept);
  };

  return {
    addOwner: async (group, user, { words }) => {
      const owned = withWords(group, words);
      if (owned.isErr()) return owned;
      const own = owned.value;
      const { owners, mine } = own.standing;
      const devices = own.mesh.grants
        .all()
        .filter(({ account, device }) => account === user && device !== mine?.device);
      if (devices.length === 0) return refused(`nobody called ${user} is in ${own.record.name}`);
      const fresh = devices.filter(
        ({ device }) => !owners.some((owner) => owner.device === device),
      );
      const { mesh, partition, id, name } = own.record;
      const said: SignedRecord[] = [];
      for (const { device, claims } of fresh) {
        const role = topRole(seat.schema, partition);
        // SAFETY: vouched fields signed once are the ones signed again
        const again = { account: user, device, role, user: claims as never };
        const signed = signMember(seat, own.mesh, own.record, again);
        if (signed.isErr()) return refused(signed.error.message);
        // the phone signs with the key it has: no secret of another's is ever sent to it
        const owner = { mesh, partition, id, name, signing: device, device, at: seat.clock() };
        said.push(signGroupOwner(own.recovery, owner));
      }
      return said.length === 0 ? Result.ok(undefined) : say(own, said);
    },
    replaceKey,
  } satisfies Pick<GroupAccess, "addOwner" | "replaceKey">;
};
