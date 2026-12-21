import type { JsonValue, PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { Membership } from "@syncmesh/schema";
import type { Grant } from "@syncmesh/wire";

import { Result } from "@syncmesh/result";

import type { Auth, AuthUser, ServerAccess } from "../auth.js";
import type { SignerDeps } from "./sign.js";

import { authHooks } from "../auth.js";
import { validate } from "../validate.js";
import { fitsSchema, membershipKey, topRole } from "./choice.js";
import { createSigner } from "./sign.js";

export interface AccessDeps extends SignerDeps {
  readonly auth: Auth;
  /** Hangs up on one device in the rooms named, so the join it makes next is judged again. */
  readonly hangUp: (device: PeerId, rooms: readonly string[]) => Promise<void>;
}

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

  /**
   * What somebody belongs to, as far as the schema declares it. Where every partition is
   * everyone's (`devAuth()`), that is whatever was asked for and whatever the server serves.
   */
  const belongs = async (user: AuthUser, asked: readonly string[]): Promise<Membership[]> => {
    const said =
      hooks.everyPartition === true
        ? [...new Set([...asked, ...signer.served])].map((key) => {
            const { partition, id } = splitKey(key);
            return { partition, id, role: topRole(schema, partition) };
          })
        : await auth.memberships(user);
    return said.filter((held) => {
      const fits = fitsSchema(schema, held);
      if (!fits && hooks.everyPartition !== true)
        log.warn(
          "access.failed",
          `a membership of ${user.id} names ${membershipKey(held)} with the role ${String(held.role)}, which the schema does not declare`,
        );
      return fits;
    });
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
    if (signed.isOk() && signed.value.left.length > 0) await deps.hangUp(device, signed.value.left);
    return signed;
  };

  const access: ServerAccess = {
    refresh: async (userId) => {
      for (const held of devices(userId)) {
        const memberships = await belongs({ ...held.claims, id: userId }, held.partitions);
        const signed = await sign({ id: userId, claims: held.claims }, held.device, memberships, {
          prefer: held.partitions,
          deliberate: true,
        });
        if (signed.isErr())
          log.error("access.failed", "a device's access could not be re-issued", {
            cause: signed.error,
          });
      }
    },
    revoke: async (userId, only = {}) => {
      for (const held of devices(userId, only.device))
        await deps.hangUp(held.device, await signer.revoke(held));
    },
  };

  /** Has every device of one user ask again who it is: what a session that ended calls for. */
  const recheck = async (userId: string): Promise<void> => {
    for (const held of devices(userId)) await deps.hangUp(held.device, held.partitions);
  };

  return {
    access,
    recheck,
    serve: signer.serve,
    belongs,
    vouch,
    sign,
    /** Whether the server ended one device's access to a partition and has not signed it back in. */
    withdrawn: signer.withdrawn,
  };
}

export type OpenedAccess = ReturnType<typeof openAccess>;
