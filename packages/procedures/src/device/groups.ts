import type { Mesh } from "@syncmesh/client";
import type { PartitionKey, PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { Transport } from "@syncmesh/transport";
import type { Grant, SeedVault } from "@syncmesh/wire";

import { Result, omitUndefined } from "@syncmesh/result";
import { MAX_TIMER_MS, Temporal, durationMs } from "@syncmesh/temporal";
import { createIdentity } from "@syncmesh/wire";

import type { DeviceMemory } from "../install-memory.js";
import type { AccessDesk, AccessReading } from "./access.js";
import type { GroupRecord } from "./group-record.js";
import type { GroupSeat, OpenMesh } from "./group-seat.js";
import type { InviteOptions } from "./group-types.js";

import { topRole } from "../access/choice.js";
import { createLiveAccess } from "./access-live.js";
import { createGroupAccess } from "./group-access.js";
import { rememberGroup } from "./group-record.js";
import { IN_NONE, LIFETIME, signMember } from "./group-seat.js";
import { createListeners } from "./listeners.js";

/** Access is signed again once this little of it is left, and looked at this often. */
const DUE_WITHIN = Temporal.Duration.from({ hours: 24 * 15 });
const LOOK_EVERY = Temporal.Duration.from({ hours: 1 });

export interface GroupDeps extends Pick<GroupSeat, "schema" | "shared" | "clock"> {
  readonly memory: DeviceMemory;
  readonly vault: SeedVault | undefined;
  /** What this device reaches the others over, once it knows which group it is in. */
  readonly reach: (partition: string, issuer: string) => Promise<readonly Transport[]>;
}

/** Signs again whatever is due: an owner everybody's, and a device of a shared key its own. */
const renewDue = (mesh: OpenMesh, only: PeerId | undefined): void => {
  for (const { device } of mesh.grants.expiring(DUE_WITHIN)) {
    if (only !== undefined && device !== only) continue;
    const signed = mesh.grants.renew(device, LIFETIME);
    if (signed.isErr())
      mesh.engine.log.warn("access.failed", "a member's access could not be signed again", {
        cause: signed.error,
      });
  }
};

/** `{ organizationId: "…" }`: the one place somebody in a group works. */
const workingIn = (partition: PartitionKey) => {
  const at = partition.indexOf(":");
  return { [`${partition.slice(0, at)}Id`]: partition.slice(at + 1) };
};

/** A device whose access nobody else signs is asked nothing: it follows what reaches it. */
const STILL = {
  refresh: () => Promise.resolve(),
  work: () => Promise.resolve(),
  hold: () => Promise.resolve(),
  signOut: () => Promise.resolve(),
  acceptKeys: () => Promise.resolve(),
};

/** The keys a record says to open under. */
const recordKeys = ({ device, issuer, authority, signs }: GroupRecord) => ({
  identity: createIdentity(device).unwrap(),
  trust: {
    issuer,
    authority,
    ...(signs !== undefined && { issuerKey: createIdentity(signs).unwrap() }),
  },
});

/**
 * A device's place in a group that has no server: which key signs access, whether this device
 * holds it, and the copy that opens once both are known. It has the members `enrolling` has, so
 * a client opens over either.
 */
export function grouping(deps: GroupDeps) {
  const { schema, shared, clock } = deps;
  const kept = rememberGroup(deps.memory, deps.vault);
  const listeners = createListeners();
  let record: GroupRecord | undefined;
  /** What an owner says of themselves, for the access they sign their own device. */
  let vouched: InviteOptions<string>["user"];
  let mesh: OpenMesh | undefined;
  let reading: AccessReading = { state: "unasked" };
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  /** What this device kept was read, and names no group: only a call can change that. */
  let alone = false;
  let settle = (_record: GroupRecord): void => undefined;
  const settled = new Promise<GroupRecord>((resolve) => (settle = resolve));
  let ready = (): void => undefined;
  const acting = new Promise<void>((resolve) => (ready = resolve));

  const say = (next: AccessReading): void => {
    reading = next;
    listeners.tell();
  };

  /** Kept first, so a restart opens the same group; then the copy opens under its keys. */
  const enter: GroupSeat["enter"] = async (next, user): Promise<ResultType<GroupRecord, Error>> => {
    const written = await kept.keep(next);
    if (written.isErr()) return Result.err(written.error);
    vouched = user;
    record = next;
    alone = false;
    settle(next);
    await acting;
    return Result.ok(next);
  };

  /** Acts as whoever this device's access names, in the group it names. */
  const act = (on: OpenMesh, grant: Grant, issuer: PeerId): void => {
    const live = createLiveAccess(on, issuer);
    on.auth.update({ principal: live.principal(grant), expiresAt: null });
    const partitions = live.partitions(grant);
    const [partition] = partitions;
    say({
      state: partitions.length === 0 ? "withdrawn" : "signed-in",
      user: grant.account,
      partitions: partitions.length,
      ...omitUndefined({ server: record?.authority }),
      ...(partition !== undefined && { active: workingIn(partition) }),
    });
  };

  /** Where this device itself belongs, and as what. */
  const place = (self: PeerId) => {
    if (shared !== undefined) return { ...shared.membership, account: String(self) };
    const { partition = "", id = "", account = String(self) } = record ?? {};
    return { partition, id, role: topRole(schema, partition), account };
  };

  /** The access this device holds as its copy opens: what it was let in with, or what it signs itself. */
  const settleAccess = (on: OpenMesh): void => {
    const self = on.engine.peerId;
    if (record?.access !== undefined) on.grants.register(record.access).unwrap();
    const signs = shared !== undefined || record?.standing === "owner";
    if (!signs) return;
    if (on.grants.latest(self) === undefined) {
      const { partition, id, role, account } = place(self);
      const who = { account, device: self, role, ...(vouched !== undefined && { user: vouched }) };
      signMember({ schema }, on, { partition, id }, who).unwrap();
    }
    const only = shared === undefined ? undefined : self;
    renewDue(on, only);
    timer = setInterval(() => renewDue(on, only), Math.min(MAX_TIMER_MS, durationMs(LOOK_EVERY)));
  };

  const desk: AccessDesk = { ...STILL, get: () => reading, subscribe: listeners.add };

  return {
    access: createGroupAccess({
      schema,
      shared,
      clock,
      record: () => record,
      mesh: () => mesh,
      enter,
    }),
    desk,
    /** Why the copy is not open: a device in no group has no key to believe yet. */
    waitingOn: (): string | undefined => (alone ? IN_NONE : undefined),
    acting: (): Promise<void> => acting,
    /** The keys this device's copy opens with, once it is in a group. */
    believed: async () => {
      if (shared !== undefined)
        return { trust: { issuer: shared.signs.peerId, issuerKey: shared.signs } };
      const known = await kept.read();
      if (known === undefined && record === undefined) {
        alone = true;
        say({ state: "signed-out" });
      }
      if (known !== undefined) {
        record = known;
        settle(known);
      }
      return recordKeys(await settled);
    },
    /** Takes this device's place on the mesh its copy opened as: its access, and its way to the others. */
    keep: (opened: Pick<Mesh, "grants" | "auth" | "transports" | "engine">): void => {
      const issuer = shared?.signs.peerId ?? record?.issuer;
      if (stopped || issuer === undefined) return;
      mesh = opened;
      const self = opened.engine.peerId;
      settleAccess(opened);
      const follow = (): void => {
        const own = opened.grants.latest(self);
        if (own !== undefined) act(opened, own, issuer);
      };
      opened.grants.onRegistered(follow);
      // the group took somebody out: this device may be theirs
      createLiveAccess(opened, issuer).onEnded(follow);
      follow();
      const { partition, id } = place(self);
      void deps.reach(`${partition}:${id}`, issuer).then(async (transports) => {
        for (const transport of transports)
          if (!stopped) (await opened.transports.add(transport)).unwrap();
      });
      ready();
    },
    kept: undefined,
    restored: undefined,
    stop: (): void => {
      stopped = true;
      if (timer !== undefined) clearInterval(timer);
    },
  };
}
