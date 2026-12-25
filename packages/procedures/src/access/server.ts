import type { JsonValue, PartitionKey, PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { Membership } from "@syncmesh/schema";
import type { Grant } from "@syncmesh/wire";

import { Result, TaggedError } from "@syncmesh/result";

import type { Auth, AuthUser, ServerAccess } from "../auth.js";
import type { AccessFacts, OpenUnsettled } from "../recovery/unsettled.js";
import type { SignerDeps } from "./sign.js";

import { authHooks } from "../auth.js";
import { validate } from "../validate.js";
import {
  SERVER_ACCOUNT,
  currentAbilities,
  everyAbility,
  fitsSchema,
  membershipKey,
  topRole,
} from "./choice.js";
import { createSigner } from "./sign.js";

export interface AccessDeps extends SignerDeps {
  readonly auth: Auth;
  /** Hangs up on one device in the rooms named, so the join it makes next is judged again. */
  readonly hangUp: (device: PeerId, rooms: readonly string[]) => Promise<void>;
  /** Who a restore left out of a partition its app's tables list them in, until somebody says. */
  readonly keptOut?: Pick<OpenUnsettled, "isOut" | "agreed"> | undefined;
}

/** `revoke(userId, { device })` named a device the server holds no access on for that user. */
export class NoAccessHeld extends TaggedError("NoAccessHeld")<{
  user: string;
  device: PeerId;
  message: string;
}> {}

/** Why nobody may sign in under the id the server's own node writes as. */
export const RESERVED_ID = `the id \`${SERVER_ACCOUNT}\` is the server's own, under which it writes in every partition it serves: no user may have it`;

// the membership's kind, and its id, which may itself hold a colon
const splitKey = (key: string) => {
  const at = key.indexOf(":");
  return { partition: key.slice(0, at), id: key.slice(at + 1) };
};

/**
 * What the server signs for devices, from the one `auth` option: enrolment and renewal for a
 * device that asks, and re-issue, narrowing and withdrawal for every device of a user.
 */
export function openAccess(deps: AccessDeps) {
  const { auth, schema, mesh, log } = deps;
  const { grants } = mesh;
  const self = mesh.engine.peerId;
  const hooks = authHooks(auth);
  const signer = createSigner(deps);

  const told = new Set<string>();
  /** Says once that a role kept by the app names an ability the schema calls something else, or has not. */
  const stale = (name: string, became: "renamed" | "unknown"): void => {
    if (told.has(name)) return;
    told.add(name);
    const table = name.slice(0, name.indexOf("."));
    const why =
      became === "renamed"
        ? "is a table's old name: it is read as the new one until the role is rewritten"
        : schema.dropped?.has(table) === true
          ? "is of a table that was dropped, and gives nothing"
          : "is not in the schema, and gives nothing";
    log.warn("access.ability", `a role holds the ability ${name}, which ${why}`);
  };

  /**
   * What somebody belongs to, as far as the schema declares it. Where every partition is
   * everyone's (`devAuth()`), that is whatever was asked for and whatever the server serves.
   */
  const listed = async (user: AuthUser, asked: readonly string[]): Promise<Membership[]> => {
    const said =
      hooks.everyPartition === true
        ? [...new Set([...asked, ...signer.served])].map((key) => {
            const { partition, id } = splitKey(key);
            const every = everyAbility(schema);
            const top = { partition, id, role: topRole(schema, partition) };
            return every === undefined ? top : { ...top, abilities: every };
          })
        : await auth.memberships(user);
    return said
      .map((each) => currentAbilities(schema, each, stale))
      .filter((held) => {
        const fits = fitsSchema(schema, held);
        if (!fits && hooks.everyPartition !== true)
          log.warn(
            "access.failed",
            `a membership of ${user.id} names ${membershipKey(held)} with the role ${String(held.role)}, which the schema does not declare`,
          );
        return fits;
      });
  };

  /** The same, less where a removal that came back after a restore still stands. */
  const belongs = async (user: AuthUser, asked: readonly string[]): Promise<Membership[]> => {
    const all = await listed(user, asked);
    const { keptOut } = deps;
    if (keptOut === undefined) return all;
    const keys = new Set(all.map(membershipKey));
    for (const partition of asked)
      if (!keys.has(partition)) await keptOut.agreed(partition, user.id);
    return all.filter((each) => !keptOut.isOut(membershipKey(each), user.id));
  };

  /** What the schema says is known about a user, checked: what every device will judge rules by. */
  const vouch = (user: AuthUser): ResultType<Readonly<Record<string, JsonValue>>, Error> => {
    // a schema that says nothing is known about a user is signed nothing about them
    if (schema.user === undefined) return Result.ok({});
    const { id: _id, ...fields } = user;
    return validate<Readonly<Record<string, JsonValue>>>(schema.user, fields);
  };

  /** Every device the server has signed access for one user on. */
  const devices = (userId: string, only?: PeerId): readonly Grant[] =>
    grants
      .all()
      .filter(
        (held) =>
          held.account === userId &&
          held.device !== self &&
          (only === undefined || held.device === only),
      );

  /** Signs, then hangs up where this signing ended the device's access: its next join is judged again. */
  const sign: typeof signer.sign = async (who, device, memberships, plan) => {
    const signed = await signer.sign(who, device, memberships, plan);
    if (signed.isOk() && signed.value.left.length > 0) {
      await deps.hangUp(device, signed.value.left);
      await renewKeys(signed.value.left);
    }
    return signed;
  };

  /**
   * Starts another content key for each sealed partition among these and signs it to whoever still
   * belongs there: a device that left goes on reading what it had, and nothing written after.
   */
  const renewKeys = async (partitions: readonly PartitionKey[]): Promise<void> => {
    const { sealedKeys } = deps;
    for (const partition of partitions) {
      if (sealedKeys?.sealed(partition) !== true) continue;
      sealedKeys.rotate(partition);
      for (const held of grants.all()) {
        if (held.device === self || !held.partitions.includes(partition)) continue;
        if (signer.withdrawn(held.device, partition)) continue;
        const who = { id: held.account, claims: held.claims };
        const memberships = await belongs({ ...held.claims, id: held.account }, held.partitions);
        const signed = await sign(who, held.device, memberships, { deliberate: false });
        if (signed.isErr())
          log.error("access.failed", "a sealed partition's new key could not be handed over", {
            cause: signed.error,
          });
      }
    }
  };

  const access: ServerAccess = {
    refresh: async (userId) => {
      for (const held of devices(userId)) {
        const memberships = await belongs({ ...held.claims, id: userId }, held.partitions);
        const signed = await sign({ id: userId, claims: held.claims }, held.device, memberships, {
          deliberate: true,
        });
        if (signed.isErr())
          log.error("access.failed", "a device's access could not be re-issued", {
            cause: signed.error,
          });
      }
    },
    revoke: async (userId, only = {}) => {
      const held = devices(userId, only.device);
      // one device was named, and it is not that user's: nothing was ended, and that is said
      if (only.device !== undefined && held.length === 0)
        return Result.err(
          new NoAccessHeld({
            user: userId,
            device: only.device,
            message: `the server holds no access for ${userId} on the device named, so there was nothing to revoke: \`revoke(userId)\` with no device ends that user's access on every device, now and later`,
          }),
        );
      const { recorded, left } = await signer.revoke(userId, only.device, held);
      for (const each of left) await deps.hangUp(each.device, each.partitions);
      await renewKeys([...new Set(left.flatMap((each) => each.partitions))]);
      if (recorded.isErr())
        log.error("access.failed", "a revocation was not kept", { cause: recorded.error });
      return recorded;
    },
  };

  /**
   * Why a signed-in user is answered as nobody: their id is the server's own, they were revoked,
   * or the record that would say cannot be read. `undefined` for anybody else.
   */
  const shut = async (userId: string): Promise<string | undefined> => {
    if (userId === SERVER_ACCOUNT) return RESERVED_ID;
    const revoked = await signer.revokedUser(userId);
    if (revoked.isErr()) return revoked.error.message;
    return revoked.value ? `the server revoked the access of ${userId}` : undefined;
  };

  /** Has every device of one user ask again who it is: what a session that ended calls for. */
  const recheck = async (userId: string): Promise<void> => {
    for (const held of devices(userId)) await deps.hangUp(held.device, held.partitions);
  };

  return {
    access,
    recheck,
    shut,
    serve: signer.serve,
    renewKeys,
    belongs,
    vouch,
    sign,
    /** What holds what comes back after a restore against the app's own tables. */
    facts: {
      memberships: (held) => listed({ ...held.claims, id: held.account }, held.partitions),
      end: async (device, partitions) => {
        const left = await signer.end(device, partitions, "removed before the restore");
        if (left.length > 0) await deps.hangUp(device, left);
      },
      refresh: access.refresh,
    } satisfies AccessFacts,
    /** Whether the server ended one device's access to a partition and has not signed it back in. */
    withdrawn: signer.withdrawn,
  };
}

export type OpenedAccess = ReturnType<typeof openAccess>;
