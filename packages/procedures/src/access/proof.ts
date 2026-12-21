import type { PeerId } from "@syncmesh/kernel";
import type { Identity } from "@syncmesh/wire";

import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import { bytesToHex, hexToBytes, randomBytes, verify } from "@syncmesh/wire";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- the wire boundary of enrolment: a challenge and a proof arrive as untyped JSON, and each field is narrowed here before a signature is checked */

/**
 * What the server hands a device to sign before it signs anything for that device: fresh, and
 * made for whoever was signed in when it was asked for.
 */
export interface Challenge {
  /** When the server made it, by the server's own clock. */
  readonly at: string;
  readonly nonce: string;
  /** The server's signature over the two and the user it was made for. */
  readonly seal: string;
}

/** A device's proof that it holds the key its id names: its signature over a challenge. */
export interface DeviceProof {
  readonly challenge: Challenge;
  readonly signature: string;
}

/** How long a challenge stays good: the time a device takes to sign it and ask again, with room. */
export const CHALLENGE_LIFETIME = Temporal.Duration.from({ minutes: 2 });

const NONCE_BYTES = 32;
const text = new TextEncoder();

/** The bytes the server seals: the user is last, so nothing in an id reads as another field. */
const sealed = (at: string, nonce: string, user: string): Uint8Array =>
  text.encode(`syncmesh/access/challenge/v1\n${at}\n${nonce}\n${user}`);

/** The bytes a device signs: the whole challenge, and the id it claims. */
const proven = (challenge: Challenge, device: PeerId): Uint8Array =>
  text.encode(
    `syncmesh/access/proof/v1\n${challenge.at}\n${challenge.nonce}\n${challenge.seal}\n${device}`,
  );

type Signer = Pick<Identity, "sign">;

/** A fresh challenge for one user's session, sealed by the server's own key. */
export const createChallenge = (server: Signer, user: string, now: Temporal.Instant): Challenge => {
  const at = now.toString();
  const nonce = bytesToHex(randomBytes(NONCE_BYTES));
  return { at, nonce, seal: bytesToHex(server.sign(sealed(at, nonce, user))) };
};

/** The proof a device sends with its question: its own key over the server's challenge. */
export const proveDevice = (device: Signer, id: PeerId, challenge: Challenge): DeviceProof => ({
  challenge,
  signature: bytesToHex(device.sign(proven(challenge, id))),
});

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

/** A challenge as it arrived, when every field of it is text; `undefined` for anything else. */
export const parseChallenge = (sent: unknown): Challenge | undefined => {
  const { at, nonce, seal } = record(sent);
  return typeof at === "string" && typeof nonce === "string" && typeof seal === "string"
    ? { at, nonce, seal }
    : undefined;
};

/** Whether text that should be a signature is one this key made over these bytes. */
const signedBy = (key: PeerId, bytes: Uint8Array, signature: string): boolean => {
  const made = hexToBytes(signature);
  const by = hexToBytes(key);
  return made.isOk() && by.isOk() && verify(bytes, made.value, by.value);
};

/**
 * Whether a challenge is one this server sealed for this user. A copy checks it before it signs:
 * its key proves itself for its own person and for nobody else.
 */
export const namesUser = (challenge: Challenge, user: string, server: PeerId): boolean =>
  signedBy(server, sealed(challenge.at, challenge.nonce, user), challenge.seal);

export interface ProofCheck {
  /** The proof as the device sent it: untyped until read here. */
  readonly proof: unknown;
  /** The device the question names. */
  readonly device: PeerId;
  /** Whoever the request is signed in as. */
  readonly user: string;
  /** The server's own device: the key that sealed the challenge. */
  readonly server: PeerId;
  readonly now: Temporal.Instant;
}

/**
 * Whether a question comes from the device it names: its proof is over a challenge this server
 * made for this user within {@link CHALLENGE_LIFETIME}, signed by the key the device id is.
 * Never throws: anything that does not verify is simply not a proof.
 */
export function provesDevice(check: ProofCheck): boolean {
  const sent = record(check.proof);
  const challenge = parseChallenge(sent["challenge"]);
  const signature = sent["signature"];
  if (challenge === undefined || typeof signature !== "string") return false;
  const made = Result.try({
    try: () => Temporal.Instant.from(challenge.at),
    catch: () => undefined,
  }).unwrapOr(undefined);
  if (made === undefined) return false;
  const age = made.until(check.now);
  // a challenge from ahead of this clock was not made by it
  if (age.sign < 0 || Temporal.Duration.compare(age, CHALLENGE_LIFETIME) > 0) return false;
  return (
    namesUser(challenge, check.user, check.server) &&
    signedBy(check.device, proven(challenge, check.device), signature)
  );
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
