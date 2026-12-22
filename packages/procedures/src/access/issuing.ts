import type { IssueRequest, Mesh } from "@syncmesh/client";
import type { PeerId } from "@syncmesh/kernel";

import { omitUndefined } from "@syncmesh/result";
import { Temporal, durationMs } from "@syncmesh/temporal";
import { readGrantOrigin } from "@syncmesh/wire";

import type { AccessSchema } from "./choice.js";

import { SERVER_ACCOUNT, topRole } from "./choice.js";

type Grants = Pick<Mesh, "grants">["grants"];

export const SERVER_LIFETIME = Temporal.Duration.from({ days: 365 });
/** How long a changed grant waits for the signing clock to pass the one it replaces. */
const CLOCK_WAIT = Temporal.Duration.from({ milliseconds: 2 });
const CLOCK_TRIES = 4;

/** The most senior role the schema names: what the server's own node holds wherever it serves. */
export const serverRole = (schema: AccessSchema): string | undefined =>
  schema.kinds.map((kind) => topRole(schema, kind)).find((name) => name);

/**
 * Whoever the server's own node acts as: the account its own access is signed for, with the most
 * senior role of each partition it serves, and of the first that declares any where it serves none.
 */
export const serverPrincipal = (schema: AccessSchema, partitions: readonly string[] = []) => {
  const role = serverRole(schema);
  const roles = Object.fromEntries(
    partitions.flatMap((key) => {
      const held = topRole(schema, partitionKind(key));
      return held === undefined ? [] : [[key, held]];
    }),
  );
  return { account: SERVER_ACCOUNT, claims: {}, ...omitUndefined({ role }), roles };
};

// a key's kind ends at its first colon, and the id after it may hold more
const partitionKind = (key: string): string => key.slice(0, key.indexOf(":"));

/** Signs, waiting out the millisecond a changed grant must be later than the one it replaces. */
export const issueWith = async (grants: Grants, request: IssueRequest) => {
  let minted = grants.issue(request);
  for (let tried = 1; tried < CLOCK_TRIES && minted.isErr(); tried += 1) {
    if (minted.error._tag !== "GrantClockConflict") break;
    await new Promise((resolve) => setTimeout(resolve, durationMs(CLOCK_WAIT)));
    minted = grants.issue(request);
  }
  return minted;
};

/** The signed bytes held for a device, lapsed or not: a grant that ended is still its record. */
export const heldWire = (grants: Grants, device: PeerId): Uint8Array | undefined =>
  grants.wire(device) ??
  grants.allWires().find((wire) => readGrantOrigin(wire).unwrapOr(undefined)?.device === device);

/**
 * One signing at a time. A device asking by itself reads what it may be signed and then signs;
 * run beside a re-issue the app asked for, it would sign the older answer over the newer one.
 */
export const createTurns = () => {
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
