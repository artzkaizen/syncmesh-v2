import type { Result as ResultType } from "@syncmesh/result";
import type { Identity } from "@syncmesh/wire";

import type { AccessQuestion } from "../access/http.js";
import type { Challenge } from "../access/proof.js";
import type { ActivePartitions } from "../acting.js";
import type { Answered, Carrier } from "./carrier.js";

import { PROOF_REQUIRED } from "../access/http.js";
import { parseChallenge, proveDevice } from "../access/proof.js";

/** This device's own key, as enrolment uses it: the id it names, and its signature. */
export type DeviceKey = Pick<Identity, "peerId" | "sign">;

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
 */
export function createProver(carrier: Carrier, key: DeviceKey) {
  /** The last challenge the server handed over; one answer's is the next question's. */
  let challenge: Challenge | undefined;

  const once = async (working: ActivePartitions): Promise<ResultType<Answered, Error>> => {
    const question = { device: key.peerId, working } satisfies AccessQuestion;
    if (challenge !== undefined)
      Object.assign(question, { proof: proveDevice(key, key.peerId, challenge) });
    const answered = await carrier.ask(question);
    // spent either way: a challenge is signed once
    challenge = answered.isOk() ? challengeIn(answered.value) : undefined;
    return answered;
  };

  return async (working: ActivePartitions): Promise<ResultType<Answered, Error>> => {
    const answered = await once(working);
    const wanted = answered.isOk() && answered.value.status === PROOF_REQUIRED;
    return wanted && challenge !== undefined ? once(working) : answered;
  };
}
