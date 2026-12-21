import type { IssueRequest, Mesh } from "@syncmesh/client";
import type { Logger } from "@syncmesh/engine";
import type { JsonValue, PartitionKey, PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { Membership } from "@syncmesh/schema";
import type { Temporal } from "@syncmesh/temporal";
import type { Grant } from "@syncmesh/wire";

import { Result, TaggedError } from "@syncmesh/result";
import { durationMs } from "@syncmesh/temporal";

import type { AccessChoice, AccessSchema } from "./choice.js";
import type { Ended } from "./endings.js";
import type { RevocationKeep, RevocationUnkept, RevocationsUnread } from "./revoked.js";

import { asError } from "../errors.js";
import { SERVER_ACCOUNT, chooseAccess, membershipKey, personalKey } from "./choice.js";
import { createEndings } from "./endings.js";
import { SERVER_LIFETIME, createTurns, heldWire, issueWith, serverRole } from "./issuing.js";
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
  /** Partition keys, most wanted first: where the device works, then what it held. */
  readonly prefer: readonly string[];
  /**
   * The app said memberships changed, which lets a device back in where its access ended with a
   * membership. A device asking by itself is never let back in, and a device the app revoked is
   * let back in by neither.
   */
  readonly deliberate: boolean;
}

/**
 * The device asking is held for another account. A device's key is one person's copy: signing it
 * for a second person would hand them the first one's earlier writes to answer for.
 */
export class DeviceOfAnother extends TaggedError("DeviceOfAnother")<{
  device: PeerId;
  message: string;
}> {}

const ANOTHERS =
  "this device's key was signed for somebody else, and a device's key is one person's: whoever is signed in now works in a copy of their own, under a key of its own";

/** The share of its lifetime an access keeps before a device asking again is signed a fresh one. */
const FRESH_SHARE = 4;

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((each) => b.includes(each));

const sameClaims = (held: Grant, who: Vouched): boolean =>
  JSON.stringify(held.claims) === JSON.stringify(who.claims);

/** The partitions a device held that its user has since left: set aside for another role is not left. */
const departed = (
  held: Grant | undefined,
  who: Vouched,
  kept: readonly string[],
  memberships: readonly Membership[],
): readonly PartitionKey[] =>
  held?.account === who.id
    ? held.partitions.filter(
        (partition) =>
          !kept.includes(partition) &&
          !memberships.some((each) => membershipKey(each) === partition),
      )
    : [];

/** Signing itself: the server's own access, a device's, and the record of a withdrawal. */
export function createSigner(deps: SignerDeps) {
  const { schema, mesh, log, now } = deps;
  const { grants, engine } = mesh;
  const self = engine.peerId;
  const revoked = rememberRevoked(deps.keep);
  /** The partitions the server's own node writes in, as its own access names them. */
  const served = new Set<string>(grants.latest(self)?.partitions ?? []);
  const issue = (request: IssueRequest) => issueWith(grants, request);
  const exclusive = createTurns();

  /** Lets the server's own node write in these partitions too. */
  const serve = async (partitions: readonly string[]): Promise<void> => {
    const fresh = partitions.filter((partition) => !served.has(partition));
    // with nothing new to name it is still signed once: what belongs to no partition is the
    // server's to write from the start, and every device judges that by its access too
    if (fresh.length === 0 && grants.latest(self) !== undefined) return;
    const role = serverRole(schema);
    const request = {
      account: SERVER_ACCOUNT,
      device: self,
      partitions: [...served, ...fresh],
      validFor: SERVER_LIFETIME,
    };
    (await issue(role === undefined ? request : { ...request, role })).unwrap();
    for (const partition of fresh) served.add(partition);
  };

  const { withdrawn, live, ended, end } = createEndings(deps);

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
   * Whether what a device holds stands for what it would be signed. A grant is what its device's
   * earlier writes are judged by, on every device that receives them later, so it is not replaced
   * to name less: where access ended, the end is in the log, and the grant goes on naming it.
   */
  const stands = (held: Grant | undefined, who: Vouched, choice: AccessChoice): held is Grant => {
    if (held === undefined || held.account !== who.id) return false;
    if (!sameSet(live(held), choice.partitions)) return false;
    // nothing is left to sign for: a fresh grant would only erase what the ended one records
    if (choice.partitions.length === 0 && held.partitions.length > 0) return true;
    return held.role === choice.role && sameClaims(held, who) && stillFresh(held);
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
    const allowed = barred ? [] : admitted(device, memberships, plan.deliberate);
    const refused = barred || allowed.length < memberships.length;
    const chosen = chooseAccess(allowed, plan.prefer);
    // what is the person's own is theirs on every device they are signed in on, bar one revoked
    const own = barred ? undefined : personalKey(schema, who.id);
    const choice =
      own === undefined ? chosen : { ...chosen, partitions: [...chosen.partitions, own] };
    await serve(choice.partitions);
    const left = await end(
      device,
      departed(held, who, choice.partitions, memberships),
      "membership ended",
    );
    const wire = heldWire(grants, device);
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
    const request = {
      account: who.id,
      device,
      partitions: choice.partitions,
      claims: who.claims,
      validFor: deps.lifetime,
    };
    const minted = await issue(
      choice.role === undefined ? request : { ...request, role: choice.role },
    );
    if (minted.isErr()) return Result.err(asError(minted.error));
    const grant = grants.latest(device);
    if (grant === undefined) return Result.err(new Error("the access just signed is not held"));
    log.info("access.changed", "a device's access was signed", {
      fields: { partitions: choice.partitions.length, role: choice.role ?? "" },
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

  return { serve, sign, served, revoke, withdrawn, revokedUser: revoked.hasUser };
}

/** What a revocation did: whether it was kept, and where each device was cut off. */
interface Revoking {
  readonly recorded: ResultType<void, RevocationsUnread | RevocationUnkept>;
  readonly left: readonly {
    readonly device: PeerId;
    readonly partitions: readonly PartitionKey[];
  }[];
}
