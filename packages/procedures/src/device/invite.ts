import type { Result as ResultType } from "@syncmesh/result";
import type { GroupName, SignedRecord } from "@syncmesh/wire";

import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import { parseGrant, readGroups } from "@syncmesh/wire";

import type { GroupRecord } from "./group-record.js";

import { fromBase64, toBase64 } from "../bytes.js";
import { asError } from "../errors.js";
import { readRecordText, writeRecordText } from "./group-record.js";

/** Everything one device needs to be in a group: whose group, a key of its own, and access signed for it. */
export interface Invite extends Pick<GroupRecord, "account"> {
  /** Who owns the group, as its words said it: what names the group as well. */
  readonly records: readonly SignedRecord[];
  readonly device: Uint8Array;
  readonly access: Uint8Array;
  readonly until: Temporal.Instant;
}

/** An invite as it was read, and found signed by an owner of the group it names. */
export interface ReadInvite extends Invite, GroupName, Pick<GroupRecord, "recovery"> {}

/** An invite as bytes: short enough for a QR code. Whoever has them is in, so they are a secret. */
export const writeInvite = ({ records, account, device, access, until }: Invite): Uint8Array =>
  new TextEncoder().encode(
    JSON.stringify({
      v: 2,
      records: writeRecordText(records),
      account,
      device: toBase64(device),
      access: toBase64(access),
      until: until.epochMilliseconds,
    }),
  );

/** The one group some records are of, and who owns it now. */
export const namedGroup = (records: readonly SignedRecord[]) => {
  const [group] = readGroups(records);
  const [first] = group?.owners ?? [];
  if (group === undefined || first === undefined) return undefined;
  const { mesh, partition, id, name } = first;
  const owners = group.owners.filter(({ signing }) => !group.ended.has(signing));
  return { recovery: group.recovery, mesh, partition, id, name, owners };
};

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type -- an invite is bytes from outside, read field by field here */
/** What an invite's bytes say; an error for anything else, and for one no owner of its group signed. */
export const readInvite = (bytes: Uint8Array): ResultType<ReadInvite, Error> =>
  Result.try({
    try: () => {
      // SAFETY: narrowed field by field below
      const read = JSON.parse(new TextDecoder().decode(bytes)) as Readonly<Record<string, unknown>>;
      const text = (name: string): string => {
        const value = read[name];
        if (typeof value !== "string") throw new Error(`an invite has no ${name}`);
        return value;
      };
      if (read["v"] !== 2 || typeof read["until"] !== "number")
        throw new Error("an invite of another version");
      const records = readRecordText(text("records"));
      const access = fromBase64(text("access"));
      const group = namedGroup(records);
      if (group?.owners.some(({ signing }) => parseGrant(access, signing).isOk()) !== true)
        throw new Error("an invite no owner of its group signed");
      const { owners: _owners, ...named } = group;
      return {
        ...named,
        records,
        access,
        account: text("account"),
        device: fromBase64(text("device")),
        until: Temporal.Instant.fromEpochMilliseconds(read["until"]),
      };
    },
    catch: asError,
  });
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
