import type { Logger } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { Temporal } from "@syncmesh/temporal";
import type { Identity } from "@syncmesh/wire";

import { DeviceOfAnother } from "@syncmesh/client";
import { parsePeerId } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import type { ActivePartitions } from "../acting.js";
import type { Auth, AuthUser } from "../auth.js";
import type { Caller } from "../caller.js";
import type { ToldKeys } from "../keys/server-keys.js";
import type { AccessSchema } from "./choice.js";
import type { Challenge, DeviceProof } from "./proof.js";
import type { OpenedAccess } from "./server.js";

import { authHooks } from "../auth.js";
import { toBase64 } from "../bytes.js";
import { SignedOut } from "../errors.js";
import {
  SERVER_ACCOUNT,
  choiceCovers,
  chooseAccess,
  membershipKey,
  personalKey,
  workingKeys,
} from "./choice.js";
import { createChallenge, provesDevice } from "./proof.js";
import { RevocationsUnread } from "./revoked.js";
import { RESERVED_ID } from "./server.js";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- the wire boundary of enrolment: a device's question arrives as untyped JSON and each field is narrowed here before anything is signed */

/** What follows the sync path in the address a device asks for its access at. */
const ACCESS = "/access";

/** Where a device asks who it is and what it may sync: `POST <path>/access`. */
export const accessPath = (path: string): string => `${path.replace(/\/+$/, "")}${ACCESS}`;

/**
 * What a device asks the server: itself, by its id, and where its person is working. Naming no
 * device asks only who is signed in and which device the server is.
 */
export interface AccessQuestion {
  readonly device?: PeerId;
  readonly working?: ActivePartitions;
  /**
   * The device's own key over a challenge this server made. Without it the server signs nothing
   * for the device named, and answers {@link PROOF_REQUIRED} with a challenge to sign.
   */
  readonly proof?: DeviceProof;
}

/** The status of a question that named a device and did not prove it: the answer carries a challenge. */
export const PROOF_REQUIRED = 428;

/**
 * What the server answers a device that asked: who it is signed in as, which device is the
 * server, where a new tab starts, and its signed access when it named itself.
 */
export interface AccessAnswer {
  readonly user: AuthUser;
  /** The server's own device: the key that signs access, and whose receipt reads `accepted`. */
  readonly server: PeerId;
  /** Which keys the server has had; absent on one that has had the one key. */
  readonly keys?: AnsweredKeys;
  /** Which partition of each kind the sign-in session has active. */
  readonly active: ActivePartitions;
  /** The signed access, base64; absent when the device did not name itself. */
  readonly access?: string;
  /** The server ended this device's access somewhere its user still belongs. */
  readonly withdrawn: boolean;
  /**
   * Where the server ended this device's access, each with the server's signed record of it,
   * base64: the device folds it, and from then on refuses its own writes there as every other
   * device does.
   */
  readonly ended?: readonly { readonly partition: string; readonly notice?: string }[];
  /** What the device signs to prove itself the next time it asks. */
  readonly challenge: Challenge;
}

/** The server's keys in an answer: who may replace the signing key, and the records that say which it is. */
export interface AnsweredKeys {
  readonly recovery?: PeerId;
  readonly signing: PeerId;
  /** Each record as its core and its signature, base64. */
  readonly records: readonly (readonly [core: string, sig: string])[];
}

const answeredKeys = (told: ToldKeys | undefined) =>
  told === undefined
    ? {}
    : {
        keys: {
          ...(told.recovery !== undefined && { recovery: told.recovery }),
          signing: told.signing,
          records: told.records.map(({ core, sig }) => [toBase64(core), toBase64(sig)] as const),
        } satisfies AnsweredKeys,
      };

export interface ServedAccessDeps {
  readonly auth: Auth;
  readonly opened: OpenedAccess;
  readonly schema: AccessSchema;
  readonly self: PeerId;
  /** The server's own key: what seals the challenge a device signs. */
  readonly key: Pick<Identity, "sign">;
  readonly now: () => Temporal.Instant;
  /** Joins the server's own node to a partition's room. */
  readonly join: (room: string) => Promise<void>;
  readonly log: Logger;
  /** What a device is told of the server's keys, on one that has more than the one. */
  readonly told?: ToldKeys | undefined;
}

const refused = (status: number, code: string, message: string): Response =>
  Response.json({ code, message }, { status });

/** Why nothing was signed, as an answer: whose device it is, a record that cannot be read, or a fault. */
const unsigned = (error: Error): Response => {
  if (error instanceof DeviceOfAnother) return refused(409, error._tag, error.message);
  return refused(error instanceof RevocationsUnread ? 503 : 500, "AccessFailed", error.message);
};

/** The ids a device says it works in, when it said any: strings by name, and nothing else. */
const readWorking = (sent: unknown): ActivePartitions => {
  if (typeof sent !== "object" || sent === null) return {};
  return Object.fromEntries(
    Object.entries(sent).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
};

/**
 * The server's `auth` option as the three things a request can ask of it: a device's access, who
 * is calling a route, and whether a socket may open onto a partition.
 */
export function serveAccess(deps: ServedAccessDeps) {
  const { auth, opened, schema, self } = deps;
  const hooks = authHooks(auth);
  const keys = answeredKeys(deps.told);

  /** Who a request is from, or nobody. A sign-in that throws is nobody, and is said in the log. */
  const signedIn = async (request: Request): Promise<AuthUser | undefined> => {
    const user = await auth.user(request);
    if (user === null || user === undefined || user === false) return undefined;
    return typeof user.id === "string" && user.id !== "" ? user : undefined;
  };

  const answer = async (request: Request): Promise<Response> => {
    const text = await request.text();
    const body = Result.try({
      try: (): unknown => (text === "" ? {} : JSON.parse(text)),
      catch: () => undefined,
    }).unwrapOr(undefined);
    if (typeof body !== "object" || body === null)
      return refused(400, "InputInvalid", "the request body is not a JSON object");
    const sent = body as Record<string, unknown>;
    const user = await signedIn(request);
    if (user === undefined)
      // which device the server is travels even here: a device opens its copy before anybody signs in
      return Response.json(
        {
          code: "SignedOut",
          message: "nobody is signed in, so there is no access to sign",
          server: self,
          ...keys,
        },
        { status: 401 },
      );
    if (user.id === SERVER_ACCOUNT) return refused(403, "AccessFailed", RESERVED_ID);
    const claims = opened.vouch(user);
    if (claims.isErr())
      return refused(
        500,
        "AccessFailed",
        `the server's sign-in does not say what the schema says is known about a user: ${claims.error.message}`,
      );
    const active = (await auth.active?.(user, request)) ?? {};
    const challenge = createChallenge(deps.key, user.id, deps.now());
    const known = {
      user: { ...claims.value, id: user.id },
      server: self,
      ...keys,
      active,
      challenge,
    };
    if (sent["device"] === undefined)
      return Response.json({ ...known, withdrawn: false } satisfies AccessAnswer);
    const device = parsePeerId(typeof sent["device"] === "string" ? sent["device"] : "");
    if (device.isErr()) return refused(400, "InputInvalid", "device is not a device id");
    // a device id is public: only the key it names, signing for this session, speaks for it
    const proof = { proof: sent["proof"], device: device.value, user: user.id, server: self };
    if (!provesDevice({ ...proof, now: deps.now() }))
      return Response.json(
        {
          code: "ProofRequired",
          message:
            "a device is signed access only when it proves the key its id names: sign the challenge and ask again",
          server: self,
          ...keys,
          // whose session the challenge is sealed for: a copy that is somebody else's does not sign it
          user: { id: user.id },
          challenge,
        },
        { status: PROOF_REQUIRED },
      );
    // only `devAuth()` reads these: everybody belongs wherever they say they work
    const working = [
      ...workingKeys(readWorking(sent["working"]), schema),
      ...workingKeys(active, schema),
    ];
    const memberships = await opened.belongs(user, working);
    const signed = await opened.sign(
      { id: user.id, claims: claims.value },
      device.value,
      memberships,
      { deliberate: false },
    );
    if (signed.isErr()) return unsigned(signed.error);
    return Response.json({
      ...known,
      access: toBase64(signed.value.wire),
      withdrawn: signed.value.withdrawn,
      ended: signed.value.ended.map(({ partition, notice }) =>
        notice === undefined ? { partition } : { partition, notice: toBase64(notice) },
      ),
    } satisfies AccessAnswer);
  };

  /**
   * Who a request acts as: whoever is signed in, unless the server answers them as nobody (their
   * access was revoked, their id is the server's own, or the record of revocations cannot be
   * read), which is said in the log.
   */
  const acting = async (request: Request): Promise<AuthUser | undefined> => {
    const user = await signedIn(request);
    if (user === undefined) return undefined;
    const why = await opened.shut(user.id);
    if (why === undefined) return user;
    deps.log.warn("access.failed", `a signed-in user is answered as nobody: ${why}`);
    return undefined;
  };

  /**
   * One user as a caller: the role they hold in each partition, asked of the app now, so a
   * membership that has ended since they signed in is not one. `input` is what their call says.
   */
  const callerAs = async (
    user: AuthUser,
    active: ActivePartitions,
    input?: unknown,
  ): Promise<ResultType<Caller, Error>> => {
    const claims = opened.vouch(user);
    if (claims.isErr()) return Result.err(claims.error);
    // with `devAuth()` a caller holds the top role wherever the call says it is about: the id
    // in its input, where a route's path has already been put over its query and its body
    const asked =
      hooks.everyPartition === true
        ? [...workingKeys(active, schema), ...workingKeys(readWorking(input), schema)]
        : [];
    const memberships = await opened.belongs(user, asked);
    const own = personalKey(schema, user.id);
    const keys = [...memberships.map(membershipKey), ...(own === undefined ? [] : [own])];
    // the server's own node writes for a caller, so its access has to name the partition too
    await opened.serve(keys);
    const { roles, abilities, outer, within } = chooseAccess(schema, memberships);
    return Result.ok({
      account: user.id,
      claims: claims.value,
      partitions: keys,
      roles,
      abilities,
      outer,
      within,
      active,
    });
  };

  /** Who is calling a route: the signed-in user, with the role they hold in each partition. */
  const caller = async (request: Request, input?: unknown): Promise<Caller | undefined> => {
    const user = await acting(request);
    if (user === undefined) return undefined;
    const active = (await auth.active?.(user, request)) ?? {};
    return (await callerAs(user, active, input)).unwrapOr(undefined);
  };

  /** {@link caller} for a user the app's own code names: `server.as(user)`. */
  const callerNamed = async (
    user: AuthUser,
    input?: unknown,
  ): Promise<ResultType<Caller, Error>> => {
    const why = await opened.shut(user.id);
    if (why !== undefined) return Result.err(new SignedOut({ message: why }));
    return callerAs(user, {}, input);
  };

  /** Whether a socket may open onto one partition's room: only for somebody who belongs to it. */
  const admitsJoin = async (request: Request, room: string): Promise<boolean> => {
    const user = await acting(request);
    if (user === undefined) return false;
    // what is one person's own is open to that person and to nobody else
    const own = room === personalKey(schema, user.id);
    const memberships = own ? [] : await opened.belongs(user, [room]);
    if (!own && !choiceCovers(chooseAccess(schema, memberships), room)) return false;
    await opened.serve([room]);
    await deps.join(room);
    return true;
  };

  return { answer, caller, callerNamed, admitsJoin };
}

/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
