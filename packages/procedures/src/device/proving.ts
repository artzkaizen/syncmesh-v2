import type { PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { Identity } from "@syncmesh/wire";

import type { AccessQuestion } from "../access/http.js";
import type { Challenge } from "../access/proof.js";
import type { ActivePartitions } from "../acting.js";
import type { Answered, Carrier } from "./carrier.js";

import { PROOF_REQUIRED } from "../access/http.js";
import { namesUser, parseChallenge, proveDevice } from "../access/proof.js";

/** This device's own key, as enrolment uses it: the id it names, and its signature. */
export type DeviceKey = Pick<Identity, "peerId" | "sign">;

export interface ProverDeps {
  readonly carrier: Carrier;
  readonly key: DeviceKey;
  /** The key this device recorded as its server's: the only one whose challenge is signed. */
  readonly server: PeerId;
  /**
   * Whose copy this key belongs to, read at each question: their id, `null` for the copy nobody
   * is signed in on, and `undefined` for a copy that is nobody's yet.
   */
  readonly person: () => string | null | undefined;
}

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- the wire boundary of enrolment on the device's end: the server's answer is untyped JSON, and the challenge is narrowed by its own parse */
const challengeIn = (answered: Answered): Challenge | undefined =>
  typeof answered.body === "object" && answered.body !== null
    ? parseChallenge((answered.body as Record<string, unknown>)["challenge"])
    : undefined;
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */

/**
 * Asks the server for this device's access, as the device: each question carries the device's
 * signature over the server's last challenge, and a server that wants a fresher one is asked
 * once more with it.
 *
 * A key proves itself for one person. A challenge the server sealed for anybody but the person
 * this copy belongs to is not signed, so the server is never handed this key under another name;
 * the copy nobody is signed in on names no device at all, and asks only who is signed in.
 */
export function createProver(deps: ProverDeps) {
  const { carrier, key } = deps;
  /** The last challenge the server handed over; one answer's is the next question's. */
  let challenge: Challenge | undefined;

  /** Whether this copy's key may sign a challenge: only one sealed for the person it belongs to. */
  const signs = (made: Challenge): boolean => {
    const person = deps.person();
    return person === undefined || (person !== null && namesUser(made, person, deps.server));
  };

  const once = async (working: ActivePartitions): Promise<ResultType<Answered, Error>> => {
    // nobody's copy has no key the server should ever hold under a person's name
    if (deps.person() === null) return carrier.ask({});
    const question = { device: key.peerId, working } satisfies AccessQuestion;
    if (challenge !== undefined && signs(challenge))
      Object.assign(question, { proof: proveDevice(key, key.peerId, challenge) });
    const answered = await carrier.ask(question);
    // spent either way: a challenge is signed once
    challenge = answered.isOk() ? challengeIn(answered.value) : undefined;
    return answered;
  };

  return async (working: ActivePartitions): Promise<ResultType<Answered, Error>> => {
    const answered = await once(working);
    const wanted = answered.isOk() && answered.value.status === PROOF_REQUIRED;
    return wanted && challenge !== undefined && signs(challenge) ? once(working) : answered;
  };
}
