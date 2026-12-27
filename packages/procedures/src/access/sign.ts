import type { IssueRequest, Mesh } from "@syncmesh/client";
import type { Logger, Principal } from "@syncmesh/engine";
import type { JsonValue, PartitionKey, PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { Membership } from "@syncmesh/schema";
import type { Temporal } from "@syncmesh/temporal";
import type { Grant } from "@syncmesh/wire";

import { DeviceOfAnother } from "@syncmesh/client";
import { parsePartitionKey } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { durationMs } from "@syncmesh/temporal";
import { heldGrantWire } from "@syncmesh/wire";

import type { SealedKeys } from "../keys/sealed-keys.js";
import type { AccessChoice, AccessSchema } from "./choice.js";
import type { Ended } from "./endings.js";
import type { RevocationKeep, RevocationUnkept, RevocationsUnread } from "./revoked.js";

import { asError } from "../errors.js";
import { choiceCovers, chooseAccess, membershipKey, personalKey } from "./choice.js";
import { createEndings } from "./endings.js";
import { SERVER_LIFETIME, createTurns, issueWith, serverPrincipal } from "./issuing.js";
import { rememberRevoked } from "./revoked.js";

export interface SignerDeps {
  readonly schema: AccessSchema;
  /** The server's own node: the registry it signs into, and the log a withdrawal is written to. */
  readonly mesh: Pick<Mesh, "grants" | "engine">;
  /** Where the server keeps what it revoked: beside its grants. */
  readonly keep: RevocationKeep;
  readonly lifetime: Temporal.Duration;
  readonly now: () => Temporal.Instant;
  readonly log: Logger;
  /** Notes what the server signed, so what somebody else signed with its key can be told from it. */
  readonly noted?: ((wire: Uint8Array) => Promise<void>) | undefined;
  /** Whether the server only listens, for now, to the organization of any of these partitions. */
  readonly waits?: ((partitions: readonly string[]) => boolean) | undefined;
  /** The content keys of the sealed partitions, which access carries. */
  readonly sealedKeys?: SealedKeys | undefined;
  /** Told who the server's own node acts as, each time it takes up another partition. */
  readonly acts?: (principal: Principal) => void;
}

/** Whoever access is signed for: their id, and what the schema says is known about them. */
export interface Vouched {
  readonly id: string;
  readonly claims: Readonly<Record<string, JsonValue>>;
}

/** What one device was signed: the access as it travels, and what the server has ended of it. */
export interface Issued {
  readonly wire: Uint8Array;
  readonly grant: Grant;
  /** The server ended this device's access somewhere its user still belongs. */
  readonly withdrawn: boolean;
  /** The partitions this signing ended the device's access to: where its connection is hung up. */
  readonly left: readonly PartitionKey[];
  /**
   * Every partition the access names that the server has ended for this device, each with the
   * server's signed word that it did: what the device folds to know it, with no connection there.
   */
  readonly ended: readonly Ended[];
}

export interface SigningPlan {
  /**
   * The app said memberships changed, which lets a device back in where its access ended with a
   * membership. A device asking by itself is never let back in, and a device the app revoked is
   * let back in by neither.
   */
  readonly deliberate: boolean;
}

const ANOTHERS =
  "this device's key was signed for somebody else, and a device's key is one person's: whoever is signed in now works in a copy of their own, under a key of its own";

/** The share of its lifetime an access keeps before a device asking again is signed a fresh one. */
const FRESH_SHARE = 4;

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((each) => b.includes(each));

/** Whether two sets of roles give the same one in each of these partitions. */
const sameRoles = (
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
  partitions: readonly string[],
): boolean => partitions.every((partition) => a[partition] === b[partition]);

const sameClaims = (held: Grant, who: Vouched): boolean =>
  JSON.stringify(held.claims) === JSON.stringify(who.claims);

/** Whether the same abilities are held in each of these partitions. */
const sameAbilities = (held: Grant, choice: AccessChoice): boolean =>
  choice.partitions.every(
    (partition) => held.abilities[partition]?.join() === choice.abilities[partition]?.join(),
  );

/** Whether the same is held in every partition of the same kinds, under the same roles. */
const sameCovers = (held: Grant, { within }: AccessChoice): boolean =>
  sameSet(
    held.within
      .filter((each) => each.endedAt === undefined)
      .map(({ partition, of, role }) => `${of} ${partition} ${role ?? ""}`),
    within.map(({ partition, of, role }) => `${of} ${partition} ${role}`),
  );

/** The partitions a device held that its user has since left. */
const departed = (
  held: Grant | undefined,
  who: Vouched,
  keeps: (partition: string) => boolean,
): readonly PartitionKey[] =>
  held?.account === who.id ? held.partitions.filter((each) => !keeps(each)) : [];

/** Signing itself: the server's own access, a device's, and the record of a withdrawal. */
export function createSigner(deps: SignerDeps) {
  const { schema, mesh, log, now } = deps;
  const { grants, engine } = mesh;
  const self = engine.peerId;
  const revoked = rememberRevoked(deps.keep);
  /** The partitions the server's own node writes in, as its own access names them. */
  const served = new Set<string>(grants.latest(self)?.partitions ?? []);
  grants.open(grants.latest(self)?.partitions ?? []);
  const issue = async (request: IssueRequest) => {
    const minted = await issueWith(grants, request);
    if (minted.isOk()) await deps.noted?.(minted.value);
    return minted;
  };
  const exclusive = createTurns();

  /** Lets the server's own node write in these partitions too. */
  const serve = async (asked: readonly string[]): Promise<void> => {
    const fresh = asked.filter((partition) => !served.has(partition));
    // with nothing new to name it is still signed once: what belongs to no partition is the
    // server's to write from the start, and every device judges that by its access too
    if (fresh.length === 0 && grants.latest(self) !== undefined) return;
    const partitions = [...served, ...fresh];
    grants.open(fresh.flatMap((key) => parsePartitionKey(key).unwrapOr([])));
    const request = {
      ...serverPrincipal(schema, partitions),
      device: self,
      partitions,
      validFor: SERVER_LIFETIME,
    };
    (await issue(request)).unwrap();
    for (const partition of fresh) served.add(partition);
    deps.acts?.(serverPrincipal(schema, partitions));
  };

  const { withdrawn, ended, end } = createEndings(deps);

  const stillFresh = (held: Grant): boolean =>
    now().epochMilliseconds - held.issuedAt.epochMilliseconds <
    durationMs(deps.lifetime) / FRESH_SHARE;

  /**
   * The memberships a device may be signed for: all of them when the app said memberships
   * changed, and otherwise those it was not withdrawn from.
   */
  const admitted = (device: PeerId, memberships: readonly Membership[], deliberate: boolean) =>
    deliberate
      ? memberships
      : memberships.filter((held) => !withdrawn(device, membershipKey(held)));

  /**
   * Whether what a device holds stands for what it would be signed. Where access ended, the end is
   * in the log and nothing need be signed for it: the grant goes on naming the partition until
   * it is signed again for a reason of its own, and says then that it ended and when.
   */
  const stands = (held: Grant | undefined, who: Vouched, choice: AccessChoice): held is Grant => {
    if (held === undefined || held.account !== who.id) return false;
    const given = held.named.filter((partition) => !withdrawn(held.device, partition));
    if (!sameSet(given, choice.partitions) || !sameCovers(held, choice)) return false;
    // nothing is left to sign for: a fresh grant would only erase what the ended one records
    if (choice.partitions.length === 0 && held.partitions.length > 0) return true;
    const { roles, partitions } = choice;
    return (
      sameRoles(held.roles, roles, partitions) &&
      sameAbilities(held, choice) &&
      sameClaims(held, who) &&
      deps.sealedKeys?.current(held, partitions) !== false &&
      stillFresh(held)
    );
  };

  /**
   * What a device stands as before anything is signed for it: refused outright where its key is
   * held for somebody else, and `barred` where it was revoked, by name or with its user. A
   * barred device is signed nothing, by a re-issue or by its own asking.
   */
  const standing = async (who: Vouched, device: PeerId) => {
    const held = grants.latest(device);
    if (held !== undefined && held.account !== who.id)
      return Result.err(new DeviceOfAnother({ device, message: ANOTHERS }));
    return (await revoked.has(device, who.id)).map((barred) => ({ held, barred }));
  };

  /**
   * What a device has already, where it is in an organization the server only listens to for now:
   * what the server knows of memberships there is as old as its backup, so it signs nothing new
   * for the device and ends nothing it has.
   */
  const keptWhileListening = (
    held: Grant | undefined,
    device: PeerId,
    memberships: readonly Membership[],
  ): Issued | undefined => {
    if (held === undefined) return undefined;
    const about = [...held.partitions, ...memberships.map(membershipKey)];
    const wire = deps.waits?.(about) === true ? heldGrantWire(grants, device) : undefined;
    return wire && { wire, grant: held, withdrawn: false, left: [], ended: [] };
  };

  /** Signs one device's access from what its user belongs to. */
  const signNow = async (
    who: Vouched,
    device: PeerId,
    memberships: readonly Membership[],
    plan: SigningPlan,
  ): Promise<ResultType<Issued, Error>> => {
    const asked = await standing(who, device);
    if (asked.isErr()) return Result.err(asked.error);
    const { held, barred } = asked.value;
    const kept = keptWhileListening(held, device, memberships);
    if (kept !== undefined) return Result.ok(kept);
    const allowed = barred ? [] : admitted(device, memberships, plan.deliberate);
    const refused = barred || allowed.length < memberships.length;
    const chosen = chooseAccess(schema, allowed);
    // what is the person's own is theirs on every device they are signed in on, bar one revoked
    const own = barred ? undefined : personalKey(schema, who.id);
    const choice =
      own === undefined ? chosen : { ...chosen, partitions: [...chosen.partitions, own] };
    await serve(choice.partitions);
    const left = await end(
      device,
      departed(held, who, (each) => choiceCovers(choice, each)),
      "membership ended",
    );
    const wire = heldGrantWire(grants, device);
    if (stands(held, who, choice) && wire !== undefined) {
      const over = await ended(device);
      return Result.ok({
        wire,
        grant: held,
        withdrawn: refused || over.length > 0,
        left,
        ended: over,
      });
    }
    const minted = await issue({
      account: who.id,
      device,
      ...choice,
      claims: who.claims,
      validFor: deps.lifetime,
    });
    if (minted.isErr()) return Result.err(asError(minted.error));
    const grant = grants.latest(device);
    if (grant === undefined) return Result.err(new Error("the access just signed is not held"));
    log.info("access.changed", "a device's access was signed", {
      fields: { partitions: choice.partitions.length },
    });
    const over = await ended(device);
    return Result.ok({
      wire: minted.value,
      grant,
      withdrawn: refused || over.length > 0,
      left,
      ended: over,
    });
  };

  const sign = (
    who: Vouched,
    device: PeerId,
    memberships: readonly Membership[],
    plan: SigningPlan,
  ) => exclusive(() => signNow(who, device, memberships, plan));

  /**
   * Records a revocation and ends what was held: for one user on every device, or with `only`,
   * on that device alone. What each device held is ended in the log every peer folds, from now,
   * whether or not the record could be kept; the grant it wrote under is kept as it is.
   *
   * @param devices What the user is held for now: every device, or the one named.
   * @returns Per device, the partitions it was hung up in; an error when the record was not kept.
   */
  const revoke = (user: string, only: PeerId | undefined, devices: readonly Grant[]) =>
    exclusive(async () => {
      const recorded = await revoked.add(only, user, now());
      const left: { readonly device: PeerId; readonly partitions: readonly PartitionKey[] }[] = [];
      for (const held of devices)
        left.push({
          device: held.device,
          partitions: await end(held.device, held.partitions, "access ended"),
        });
      return { recorded, left } satisfies Revoking;
    });

  return { serve, sign, served, revoke, end, withdrawn, revokedUser: revoked.hasUser };
}

/** What a revocation did: whether it was kept, and where each device was cut off. */
interface Revoking {
  readonly recorded: ResultType<void, RevocationsUnread | RevocationUnkept>;
  readonly left: readonly {
    readonly device: PeerId;
    readonly partitions: readonly PartitionKey[];
  }[];
}
