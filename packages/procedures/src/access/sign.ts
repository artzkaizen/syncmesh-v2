import type { IssueRequest, Mesh } from "@syncmesh/client";
import type { Logger } from "@syncmesh/engine";
import type { JsonValue, PartitionKey, PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { Membership } from "@syncmesh/schema";
import type { Grant } from "@syncmesh/wire";

import { revocations, revokeDevices, revokedAt } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";
import { Temporal, durationMs } from "@syncmesh/temporal";
import { readGrantOrigin } from "@syncmesh/wire";

import type { DeviceMemory } from "../install-memory.js";
import type { AccessChoice, AccessSchema } from "./choice.js";

import { asError } from "../errors.js";
import { chooseAccess, membershipKey, personalKey, topRole } from "./choice.js";
import { rememberRevoked } from "./revoked.js";

export interface SignerDeps {
  readonly schema: AccessSchema;
  /** The server's own node: the registry it signs into, and the log a withdrawal is written to. */
  readonly mesh: Pick<Mesh, "grants" | "engine">;
  /** Where the server keeps what it must remember beside its key: the devices it revoked. */
  readonly memory: DeviceMemory;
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

/** One partition a device's access ended in, and the signed record that says so, where it is kept. */
export interface Ended {
  readonly partition: PartitionKey;
  readonly notice?: Uint8Array | undefined;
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

/** The account the server's own node writes under, in every partition it serves. */
const SERVER_ACCOUNT = "server";
const SERVER_LIFETIME = Temporal.Duration.from({ days: 365 });
/** How long a changed grant waits for the signing clock to pass the one it replaces. */
const CLOCK_WAIT = Temporal.Duration.from({ milliseconds: 2 });
const CLOCK_TRIES = 4;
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

/** The most senior role the schema names: what the server's own node holds wherever it serves. */
const serverRole = (schema: AccessSchema): string | undefined =>
  schema.kinds.map((kind) => topRole(schema, kind)).find((name) => name);

/** Whoever the server's own node acts as: the account its own access is signed for. */
export const serverPrincipal = (schema: AccessSchema) => {
  const role = serverRole(schema);
  const principal = { account: SERVER_ACCOUNT, claims: {} };
  return role === undefined ? principal : { ...principal, role };
};

/** Signs, waiting out the millisecond a changed grant must be later than the one it replaces. */
const issueWith = async (grants: SignerDeps["mesh"]["grants"], request: IssueRequest) => {
  let minted = grants.issue(request);
  for (let tried = 1; tried < CLOCK_TRIES && minted.isErr(); tried += 1) {
    if (minted.error._tag !== "GrantClockConflict") break;
    await new Promise((resolve) => setTimeout(resolve, durationMs(CLOCK_WAIT)));
    minted = grants.issue(request);
  }
  return minted;
};

/** The signed bytes held for a device, lapsed or not: a grant that ended is still its record. */
const heldWire = (grants: SignerDeps["mesh"]["grants"], device: PeerId): Uint8Array | undefined =>
  grants.wire(device) ??
  grants.allWires().find((wire) => readGrantOrigin(wire).unwrapOr(undefined)?.device === device);

/**
 * One signing at a time. A device asking by itself reads what it may be signed and then signs;
 * run beside a re-issue the app asked for, it would sign the older answer over the newer one.
 */
const createTurns = () => {
  let turn: Promise<void> = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const next = turn.then(run);
    turn = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
};

/** Signing itself: the server's own access, a device's, and the record of a withdrawal. */
export function createSigner(deps: SignerDeps) {
  const { schema, mesh, log, now } = deps;
  const { grants, engine } = mesh;
  const self = engine.peerId;
  const revoked = rememberRevoked(deps.memory);
  /** The partitions the server's own node writes in, as its own access names them. */
  const served = new Set<string>(grants.latest(self)?.partitions ?? []);
  const issue = (request: IssueRequest) => issueWith(grants, request);
  const exclusive = createTurns();

  /** Lets the server's own node write in these partitions too. */
  const serve = async (partitions: readonly string[]): Promise<void> => {
    const fresh = partitions.filter((partition) => !served.has(partition));
    if (fresh.length === 0) return;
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

  /** Whether the server ended this device's access in a partition and has not signed it back in. */
  const withdrawn = (device: PeerId, partition: string): boolean => {
    // SAFETY: a membership's key is `<kind>:<id>` of a kind the schema declares, which is a partition key
    const key = partition as PartitionKey;
    const at = revokedAt(engine, key, device);
    if (at === undefined) return false;
    const held = grants.latest(device);
    return !(
      held !== undefined &&
      held.partitions.includes(key) &&
      Temporal.Instant.compare(held.issuedAt, at) > 0
    );
  };

  /** The partitions a grant still gives its device: the ones it names that the server has not ended since. */
  const live = (held: Grant): readonly PartitionKey[] =>
    held.partitions.filter((partition) => !withdrawn(held.device, partition));

  /** Every partition the server ended for this device and has not signed it back into, with the record. */
  const ended = async (device: PeerId): Promise<readonly Ended[]> => {
    const rows = revocations(engine).filter(
      (row) => row.device === device && withdrawn(device, row.partition),
    );
    return Promise.all(
      rows.map(async (row) => {
        // SAFETY: a revocation's partition is the key it was filed under
        const partition = row.partition as PartitionKey;
        return { partition, notice: await engine.notices?.read(partition, device) };
      }),
    );
  };

  /**
   * Writes, in the log every peer folds, that a device's access to these partitions ended now.
   * One it already ended in is left as it was: writing it again would move the end forward, and
   * take what the device wrote in between.
   */
  const end = async (device: PeerId, partitions: readonly PartitionKey[], reason: string) => {
    const fresh = partitions.filter((partition) => !withdrawn(device, partition));
    const outcomes = await revokeDevices(
      engine,
      fresh.map((partition) => ({ device, partition, reason, at: now() })),
      grants,
    );
    for (const outcome of outcomes)
      if (outcome.status === "failed")
        log.error("access.failed", "the end of a device's access could not be written", {
          cause: outcome.error,
        });
    return fresh;
  };

  const stillFresh = (held: Grant): boolean =>
    now().epochMilliseconds - held.issuedAt.epochMilliseconds <
    durationMs(deps.lifetime) / FRESH_SHARE;

  /**
   * The memberships a device may be signed for: none for a device revoked for this user, all of
   * them when the app said memberships changed, and otherwise those it was not withdrawn from.
   */
  const admitted = async (
    who: Vouched,
    device: PeerId,
    memberships: readonly Membership[],
    deliberate: boolean,
  ) => {
    if (await revoked.has(device, who.id)) return [];
    return deliberate
      ? memberships
      : memberships.filter((held) => !withdrawn(device, membershipKey(held)));
  };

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

  /** Signs one device's access from what its user belongs to. */
  const signNow = async (
    who: Vouched,
    device: PeerId,
    memberships: readonly Membership[],
    plan: SigningPlan,
  ): Promise<ResultType<Issued, Error>> => {
    const allowed = await admitted(who, device, memberships, plan.deliberate);
    const refused = allowed.length < memberships.length;
    const chosen = chooseAccess(allowed, plan.prefer);
    // what is the person's own is theirs on every device they are signed in on, bar one revoked
    const own = (await revoked.has(device, who.id)) ? undefined : personalKey(schema, who.id);
    const choice =
      own === undefined ? chosen : { ...chosen, partitions: [...chosen.partitions, own] };
    await serve(choice.partitions);
    const held = grants.latest(device);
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
   * Ends one device's access for one user and records it as revoked: what it held is ended in
   * the log every peer folds, from now. The grant it wrote under is kept as it is.
   */
  const revoke = (held: Grant) =>
    exclusive(async () => {
      await revoked.add(held.device, held.account, now());
      return end(held.device, held.partitions, "access ended");
    });

  return { serve, sign, served, revoke, withdrawn };
}
