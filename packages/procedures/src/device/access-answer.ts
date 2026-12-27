import type { PartitionKey, PeerId } from "@syncmesh/kernel";

import { parsePartitionKey, parsePeerId } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import type { ActivePartitions } from "../acting.js";
import type { Answered } from "./carrier.js";

import { type AnsweredKeys, PROOF_REQUIRED } from "../access/http.js";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- the wire boundary of enrolment on the device's end: the server's answer is untyped JSON, and each field is narrowed here before the device believes any of it */

/** The server's signed answer to a device that named itself and proved it. */
export interface SignedAnswer {
  readonly server: PeerId;
  readonly user: string;
  readonly active: ActivePartitions;
  readonly access: Uint8Array;
  readonly withdrawn: boolean;
  readonly ended: readonly EndedAccess[];
}

/** What one answer asks of the copy it was sent to. */
export type AccessAnswered =
  | { readonly kind: "signed-out" }
  /** Nothing this copy can act on: said in the log, and asked again later. */
  | { readonly kind: "unusable"; readonly why: string }
  /** The server signs with another key than the one this device recorded. */
  | { readonly kind: "keys-changed"; readonly user: string; readonly server: PeerId }
  /** Somebody else is signed in than this copy belongs to: nothing was signed for it here. */
  | { readonly kind: "elsewhere"; readonly user: string }
  | { readonly kind: "signed"; readonly answer: SignedAnswer };

/** The copy an answer was sent to: the key it believes, and whose it is. */
export interface AnsweredCopy {
  /** The key this device recorded as its server's. */
  readonly server: PeerId;
  /** Their id; `null` for the copy nobody is signed in on; `undefined` for one that is nobody's yet. */
  readonly person: string | null | undefined;
}

/** One partition the server says it ended this device's access to, with its signed record of that. */
export interface EndedAccess {
  readonly partition: PartitionKey;
  readonly notice?: Uint8Array | undefined;
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

const fromBase64 = (text: string) =>
  Result.try({
    try: () => Uint8Array.from(atob(text), (char) => char.codePointAt(0) ?? 0),
    catch: () => undefined,
  }).unwrapOr(undefined);

/** The ids by name in what the server said is active; anything that is not a string is left out. */
const readActive = (sent: unknown): ActivePartitions =>
  Object.fromEntries(
    Object.entries(record(sent)).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );

/** Where the server says this device's access ended; anything that is not that is left out. */
const readEnded = (sent: unknown): EndedAccess[] =>
  (Array.isArray(sent) ? sent : []).flatMap((each: unknown) => {
    const { partition, notice } = record(each);
    const key = parsePartitionKey(typeof partition === "string" ? partition : "");
    if (key.isErr()) return [];
    return [
      { partition: key.value, notice: typeof notice === "string" ? fromBase64(notice) : undefined },
    ];
  });

/** Which device the server says it is, whether or not it signed anything. */
export const readServer = (answered: Answered): PeerId | undefined => {
  const named = record(answered.body)["server"];
  return typeof named === "string" ? parsePeerId(named).unwrapOr(undefined) : undefined;
};

/** What an answer says of the keys the server has had; nothing from one that has had the one. */
export const readKeys = (answered: Answered): AnsweredKeys | undefined => {
  const { recovery, signing, records } = record(record(answered.body)["keys"]);
  if (typeof signing !== "string") return undefined;
  return {
    ...(typeof recovery === "string" &&
      parsePeerId(recovery).isOk() && { recovery: parsePeerId(recovery).unwrap() }),
    signing: parsePeerId(signing).unwrapOr("" as PeerId),
    records: (Array.isArray(records) ? records : []).flatMap((each: unknown) =>
      Array.isArray(each) && typeof each[0] === "string" && typeof each[1] === "string"
        ? [[each[0], each[1]] as const]
        : [],
    ),
  };
};

/**
 * One answer to `POST <path>/access`, read field by field, as the copy it was sent to takes it.
 * An answer that names who is signed in and signs nothing is the server's to a copy that named
 * no device, and to one it wants a proof from that the copy did not give.
 */
export function readAnswer(answered: Answered, copy: AnsweredCopy): AccessAnswered {
  const body = record(answered.body);
  const said = (): string => {
    // the server's own sentence, where it gave one: why it signed nothing is said in the log
    const why = body["message"];
    return `the server answered ${answered.status}${typeof why === "string" ? `: ${why}` : ""}`;
  };
  // only the server's own word signs a device out: a 401 from something on the way is not it
  if (answered.status === 401)
    return body["code"] === "SignedOut"
      ? { kind: "signed-out" }
      : { kind: "unusable", why: said() };
  const server = readServer(answered);
  const user = record(body["user"])["id"];
  const asked = answered.status === 200 || answered.status === PROOF_REQUIRED;
  if (!asked || server === undefined || typeof user !== "string")
    return { kind: "unusable", why: said() };
  // before anything is made of what it signed or did not: this device proves itself to one key only
  if (server !== copy.server) return { kind: "keys-changed", user, server };
  const access = typeof body["access"] === "string" ? fromBase64(body["access"]) : undefined;
  const signed = answered.status === 200 && access !== undefined;
  const theirs = copy.person !== undefined && user !== copy.person;
  // signed nothing, and not because somebody else is here: it wants a proof it was not given
  if (!signed && !theirs)
    return { kind: "unusable", why: "the server asked this device to prove itself, twice" };
  if (!signed || theirs) return { kind: "elsewhere", user };
  return {
    kind: "signed",
    answer: {
      server,
      user,
      active: readActive(body["active"]),
      access,
      withdrawn: body["withdrawn"] === true,
      ended: readEnded(body["ended"]),
    },
  };
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
