import type { PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";

import { Result } from "@syncmesh/result";

import type { OperatedServer } from "../operations/node.js";

/** One device the server has signed access for. */
export interface KnownDevice {
  readonly device: PeerId;
  readonly user: string;
  /** Where its access reaches: `["organization:acme"]`. */
  readonly partitions: readonly string[];
  /** When the server last signed its access: at a sign-in, a change, and as it renews every few days. */
  readonly signedAt: string;
  /** When that access ends unless it is renewed. */
  readonly expiresAt: string;
}

/** The devices the server has signed for, the ones signed last first; one user's, or one partition's. */
export function listDevices(
  { mesh }: Pick<OperatedServer, "mesh">,
  only: { readonly user?: string | undefined; readonly partition?: string | undefined },
): readonly KnownDevice[] {
  return mesh.grants
    .all()
    .filter(
      ({ device, account, partitions }) =>
        device !== mesh.engine.peerId &&
        (only.user === undefined || account === only.user) &&
        (only.partition === undefined || partitions.some((each) => each === only.partition)),
    )
    .map(({ device, account, partitions, issuedAt, expiresAt }) => ({
      device,
      user: account,
      partitions: partitions.map(String),
      signedAt: issuedAt.toString(),
      expiresAt: expiresAt.toString(),
    }))
    .sort((a, b) => (a.signedAt < b.signedAt ? 1 : -1));
}

/** Ends a device's access and takes its record away: a phone that is lost, or was replaced. */
export async function forgetDevice(
  { mesh, access }: Pick<OperatedServer, "mesh" | "access">,
  device: PeerId,
): Promise<ResultType<void, Error>> {
  const held = mesh.grants.latest(device);
  if (held === undefined)
    return Result.err(new Error(`the server has signed nothing for the device ${device}`));
  const ended = await access.revoke(held.account, { device });
  if (ended.isOk()) mesh.grants.revoke(device);
  return ended;
}
