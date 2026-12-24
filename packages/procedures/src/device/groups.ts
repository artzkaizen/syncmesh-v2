import type { Mesh, MeshOptions } from "@syncmesh/client";
import type { PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { ColumnsMap } from "@syncmesh/schema";
import type { Transport } from "@syncmesh/transport";
import type { Grant, Identity, SeedVault, SignedRecord } from "@syncmesh/wire";

import { Result, omitUndefined } from "@syncmesh/result";
import { createIdentity, groupRecords } from "@syncmesh/wire";

import type { DeviceMemory } from "../install-memory.js";
import type { AccessDesk, AccessReading } from "./access.js";
import type { AskingDeps } from "./group-asking.js";
import type { GroupRecord } from "./group-record.js";
import type { GroupSeat, OpenMesh } from "./group-seat.js";
import type { GroupPlace } from "./group-signing.js";
import type { GroupStanding } from "./group-standing.js";
import type { VouchedFields } from "./group-types.js";

import { createLiveAccess } from "./access-live.js";
import { createGroupAccess } from "./group-access.js";
import { createAsking, writeRequest } from "./group-asking.js";
import { followClaims } from "./group-claims.js";
import { noting } from "./group-noting.js";
import { rememberGroup } from "./group-record.js";
import { IN_NONE } from "./group-seat.js";
import { isIn, keepSigning, ownPlace, workingIn } from "./group-signing.js";
import { readStanding } from "./group-standing.js";
import { namedGroup } from "./invite.js";
import { createListeners } from "./listeners.js";

export interface GroupDeps
  extends Pick<GroupSeat, "schema" | "shared" | "clock" | "read">, AskingDeps {
  readonly memory: DeviceMemory;
  readonly vault: SeedVault | undefined;
  /** What this device reaches the others over, once it knows which group it is in. */
  readonly reach: (partition: string, mesh: string) => Promise<readonly Transport[]>;
}

/** What a copy opens with once this device knows its group. */
type GroupOpening = Pick<MeshOptions<ColumnsMap>, "trust" | "admission" | "asks"> & {
  readonly identity?: Identity;
  readonly trust: NonNullable<MeshOptions<ColumnsMap>["trust"]>;
};

/** A device whose access nobody else signs is asked nothing: it follows what reaches it. */
const STILL = {
  refresh: () => Promise.resolve(),
  work: () => Promise.resolve(),
  hold: () => Promise.resolve(),
  signOut: () => Promise.resolve(),
  acceptKeys: () => Promise.resolve(),
};

/** In a group, and with no access that an owner it believes has signed. */
const UNCONFIRMED: AccessReading = {
  state: "withdrawn",
  said: {
    state: "signed-out",
    message:
      "No owner of this device's group has let it in yet, or the key that did was replaced since. It asks each owner it meets, and syncs nothing until one says yes.",
  },
};

/** What one opening of a device's copy holds of its group. */
interface Held {
  record?: GroupRecord | undefined;
  standing?: GroupStanding | undefined;
  vouched?: VouchedFields | undefined;
  mesh?: OpenMesh | undefined;
  self?: Identity;
  reading: AccessReading;
  /** What this device kept was read, and names no group: only a call can change that. */
  alone: boolean;
  /** What whoever holds this device asks to be let in again as, once they were taken out. */
  askedAs?: string | undefined;
}

/** What a device's access gives it, as its desk reads it, once the copy acts as whoever that names. */
const actAs = (
  on: OpenMesh,
  grant: Grant,
  issuer: PeerId,
  more: Pick<AccessReading, "server" | "said">,
): AccessReading => {
  const live = createLiveAccess(on, issuer);
  on.auth.update({ principal: live.principal(grant), expiresAt: null });
  const partitions = live.partitions(grant);
  const [partition] = partitions;
  return {
    state: partition === undefined ? "withdrawn" : "signed-in",
    user: grant.account,
    partitions: partitions.length,
    ...omitUndefined(more),
    ...(partition !== undefined && { active: workingIn(partition) }),
  };
};

const seatParts = ({ schema, shared, clock, read }: GroupDeps) => ({ schema, shared, clock, read });

/** A promise of something, and what settles it. */
const awaited = <T>() => {
  let settle = (_value: T): void => undefined;
  const promise = new Promise<T>((resolve) => (settle = resolve));
  return { promise, settle };
};

/**
 * A device's place in a group that has no server: who signs access, whether this device does,
 * and the copy that opens once both are known. It has the members `enrolling` has, so a client
 * opens over either.
 *
 * One of these is one opening of the copy. Whatever changes whom the device believes is kept
 * first, and its copy then opens again under it.
 */
export function grouping(deps: GroupDeps) {
  const { schema, shared, clock } = deps;
  const kept = rememberGroup(deps.memory, deps.vault);
  const listeners = createListeners();
  const asking = createAsking(deps);
  const members = noting(kept.heard, clock, listeners.tell);
  const held: Held = { reading: { state: "unasked" }, alone: false };
  let stopped = false;
  let stopSigning = (): void => undefined;
  const placed = awaited<GroupRecord>();
  const acting = awaited<void>();

  const say = (next: AccessReading): void => {
    held.reading = next;
    listeners.tell();
  };
  const claims = followClaims({
    shared,
    kept: kept.claims,
    told: () => say({ ...held.reading, said: claims.said() }),
  });

  const enter: GroupSeat["enter"] = async (next, user): Promise<ResultType<GroupRecord, Error>> => {
    const written = await kept.keep(next);
    if (written.isErr()) return Result.err(written.error);
    if (held.mesh !== undefined) {
      say({ ...held.reading, reopen: true });
      return Result.ok(next);
    }
    Object.assign(held, { vouched: user, record: next, alone: false });
    placed.settle(next);
    await acting.promise;
    return Result.ok(next);
  };

  /** Takes in what somebody handed on about who owns the group. */
  const hear = async (records: readonly SignedRecord[]): Promise<void> => {
    const { record } = held;
    if (record === undefined) return claims.hear(records);
    const all = groupRecords(record.recovery, [...record.records, ...records]);
    if (all.length === record.records.length || stopped) return;
    // a phone that came back by the words alone learns here what the others call the group
    const { mesh, partition, id, name } = namedGroup(all) ?? record;
    held.record = { ...record, records: all, mesh, partition, id, name };
    await enter(held.record);
  };
  const onKeys = (records: readonly SignedRecord[]): void =>
    void hear(records).catch(() => undefined);

  /** The keys this device's copy opens with, once it is in a group. */
  const believed = async (): Promise<GroupOpening> => {
    await members.open();
    held.record = await kept.read();
    if (held.record === undefined && shared !== undefined) {
      const { signs } = shared;
      const keys = await claims.open();
      return { trust: { issuer: signs.peerId, issuerKey: signs, keys, onKeys } };
    }
    if (held.record === undefined) {
      held.alone = true;
      say({ state: "signed-out" });
    }
    const here = held.record ?? (await placed.promise);
    held.record = here;
    const identity =
      here.device === undefined ? await deps.self() : createIdentity(here.device).unwrap();
    const standing = readStanding(here, identity);
    Object.assign(held, { standing, self: identity });
    return {
      identity,
      trust: { ...standing.trust, keys: () => held.record?.records ?? [], onKeys },
      admission: (asked) => {
        if (standing.mine === undefined || isIn(held.mesh, asked.peerId)) return;
        members.requests.hear(asked, here.partition, members.account(asked.peerId));
      },
      asks: () => {
        const unknown = held.mesh?.grants.get(identity.peerId) === undefined;
        return unknown || held.askedAs !== undefined
          ? writeRequest(here.partition, held.askedAs ?? "")
          : undefined;
      },
    };
  };

  /** Takes this device's place on the mesh its copy opened as: its access, and its way to the others. */
  const keep = (opened: OpenMesh): void => {
    const issuer = held.standing?.trust.issuer ?? shared?.signs.peerId;
    if (stopped || issuer === undefined) return;
    held.mesh = opened;
    const self = opened.engine.peerId;
    const { record, standing, vouched } = held;
    const here: GroupPlace = { schema, shared, record, standing, vouched };
    stopSigning = keepSigning(opened, here);
    if (held.record?.adopts === true) {
      held.record = { ...held.record, adopts: false };
      void kept.keep(held.record).then(() => undefined);
    }
    if (held.standing?.mine !== undefined) {
      for (const grant of opened.grants.all()) members.note(grant);
      opened.grants.onRegistered(members.note);
    }
    const follow = (): void => {
      const own = opened.grants.latest(self);
      if (own === undefined) return say(UNCONFIRMED);
      const next = actAs(opened, own, issuer, {
        ...omitUndefined({ server: held.standing?.trust.authority }),
        said: held.record === undefined ? claims.said() : undefined,
      });
      if (next.state === "signed-in") held.askedAs = undefined;
      say(next);
    };
    opened.grants.onRegistered(follow);
    // the group took somebody out: this device may be theirs
    createLiveAccess(opened, issuer).onEnded(follow);
    follow();
    const { partition, id } = ownPlace(here, self);
    void deps.reach(`${partition}:${id}`, held.record?.mesh ?? issuer).then(async (transports) => {
      for (const transport of transports)
        if (!stopped) (await opened.transports.add(transport)).unwrap();
    });
    acting.settle();
  };

  const desk: AccessDesk = { ...STILL, get: () => held.reading, subscribe: listeners.add };
  const seat: GroupSeat = {
    ...seatParts(deps),
    record: () => held.record,
    standing: () => held.standing,
    mesh: () => held.mesh,
    self: deps.self,
    enter,
    requests: members.requests.all,
    heard: kept.heard,
    subscribe: listeners.add,
    ask: asking.ask,
    askAgain: (name) => {
      held.askedAs = name;
      const { mesh, record } = held;
      mesh?.requestGrant(writeRequest(record?.partition ?? "", name));
    },
  };

  return {
    access: createGroupAccess(seat),
    desk,
    /** What the devices of this one's group find each other by; `undefined` before it is in one. */
    meets: (): string | undefined => held.record?.mesh ?? shared?.signs.peerId,
    /** The key this device settles what others wrote with, where it owns the group. */
    owner: (): Identity | undefined => (held.standing?.mine === undefined ? undefined : held.self),
    /** Why the copy is not open: a device in no group has no key to believe yet. */
    waitingOn: (): string | undefined => (held.alone ? IN_NONE : undefined),
    acting: (): Promise<void> => acting.promise,
    believed,
    keep: (opened: Pick<Mesh, keyof OpenMesh>): void => keep(opened),
    kept: undefined,
    restored: undefined,
    stop: (): void => {
      stopped = true;
      asking.stop();
      stopSigning();
    },
  };
}
