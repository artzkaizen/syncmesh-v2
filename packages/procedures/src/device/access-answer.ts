import type { PartitionKey, PeerId } from "@syncmesh/kernel";

import { parsePartitionKey, parsePeerId } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";

import type { ActivePartitions } from "../acting.js";
import type { Answered } from "./carrier.js";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- the wire boundary of enrolment on the device's end: the server's answer is untyped JSON, and each field is narrowed here before the device believes any of it */

/** The server's answer to a device that named itself, as far as the device can read it. */
export type AccessAnswered =
  | { readonly kind: "signed-out" }
  | { readonly kind: "unreadable" }
  | {
      readonly kind: "signed";
      readonly server: PeerId;
      readonly user: string;
      readonly active: ActivePartitions;
      readonly access: Uint8Array;
      readonly withdrawn: boolean;
      readonly ended: readonly EndedAccess[];
    };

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

/** One answer to `POST <path>/access`, read field by field. */
export function readAnswer(answered: Answered): AccessAnswered {
  const body = record(answered.body);
  // only the server's own word signs a device out: a 401 from something on the way is not it
  if (answered.status === 401)
    return body["code"] === "SignedOut" ? { kind: "signed-out" } : { kind: "unreadable" };
  const server = readServer(answered);
  const user = record(body["user"])["id"];
  const access = typeof body["access"] === "string" ? fromBase64(body["access"]) : undefined;
  if (
    answered.status !== 200 ||
    server === undefined ||
    typeof user !== "string" ||
    access === undefined
  )
    return { kind: "unreadable" };
  return {
    kind: "signed",
    server,
    user,
    active: readActive(body["active"]),
    access,
    withdrawn: body["withdrawn"] === true,
    ended: readEnded(body["ended"]),
  };
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion */
