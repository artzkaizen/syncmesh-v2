import type { Result as ResultType } from "@syncmesh/result";

import { parsePeerId } from "@syncmesh/kernel";
import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { GroupRecord } from "./group-record.js";

import { fromBase64, toBase64 } from "../bytes.js";
import { asError } from "../errors.js";

/** Everything one device needs to be in a group: which group, a key of its own, and access signed for it. */
export interface Invite extends Pick<
  GroupRecord,
  "partition" | "id" | "name" | "issuer" | "authority" | "account" | "device"
> {
  readonly access: Uint8Array;
  readonly until: Temporal.Instant;
}

/** An invite as bytes: short enough for a QR code. Whoever has them is in, so they are a secret. */
export const writeInvite = ({ device, access, until, ...said }: Invite): Uint8Array =>
  new TextEncoder().encode(
    JSON.stringify({
      v: 1,
      ...said,
      device: toBase64(device),
      access: toBase64(access),
      until: until.epochMilliseconds,
    }),
  );

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type -- an invite is bytes from outside, read field by field here */
/** What an invite's bytes say; an error for anything else. Whether it was signed is asked apart. */
export const readInvite = (bytes: Uint8Array): ResultType<Invite, Error> =>
  Result.try({
    try: () => {
      // SAFETY: narrowed field by field below
      const read = JSON.parse(new TextDecoder().decode(bytes)) as Readonly<Record<string, unknown>>;
      const text = (name: string): string => {
        const value = read[name];
        if (typeof value !== "string") throw new Error(`an invite has no ${name}`);
        return value;
      };
      if (read["v"] !== 1 || typeof read["until"] !== "number")
        throw new Error("an invite of another version");
      return {
        partition: text("partition"),
        id: text("id"),
        name: text("name"),
        issuer: parsePeerId(text("issuer")).unwrap(),
        authority: parsePeerId(text("authority")).unwrap(),
        account: text("account"),
        device: fromBase64(text("device")),
        access: fromBase64(text("access")),
        until: Temporal.Instant.fromEpochMilliseconds(read["until"]),
      };
    },
    catch: asError,
  });
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
