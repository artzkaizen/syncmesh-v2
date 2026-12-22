/** The grants `grant-vectors.json` freezes: what each says, and the wires no peer may believe. */
import type { PartitionKey } from "@syncmesh/kernel";

import { parsePartitionKey } from "@syncmesh/kernel";
import { Temporal } from "@syncmesh/temporal";
import {
  createIdentity,
  encodeCbor,
  encodeGrantRecord,
  issueGrant,
  joinGrant,
  parseGrant,
  splitGrant,
  type CborKey,
  type CborValue,
  type Grant,
  type GrantRequest,
  type SignedRecord,
} from "@syncmesh/wire";

const ISSUER_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const DEVICE_SEED = Uint8Array.from({ length: 32 }, (_, i) => 101 + i);
export const ISSUER = createIdentity(ISSUER_SEED).unwrap();
export const DEVICE = createIdentity(DEVICE_SEED).unwrap();
const STRANGER = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 201 + i)).unwrap();
export const NOW = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);

const key = (text: string) => parsePartitionKey(text).unwrap();
export const ACME = key("organization:acme");
export const GLOBEX = key("organization:globex");
export const INITECH = key("organization:initech");
const HOUR = Temporal.Duration.from({ hours: 1 });
const base = { device: DEVICE.peerId, now: NOW, validFor: HOUR, account: "acct_a" };

const open = (wire: Uint8Array): Grant => parseGrant(wire, ISSUER.peerId).unwrap();
const minutes = (later: number) => NOW.add({ minutes: later });
/** Ada's access, re-issued over what it was: a role per partition named, at some minute. */
const reissued = (
  replaces: Grant | undefined,
  later: number,
  roles: Readonly<Record<string, string>>,
  over: Partial<GrantRequest> = {},
) =>
  issueGrant(ISSUER, {
    ...base,
    now: minutes(later),
    // SAFETY: every name a case here uses is one of the partition keys above
    partitions: Object.keys(roles) as PartitionKey[],
    roles,
    claims: { name: "Ada" },
    replaces,
    ...over,
  });

const both = reissued(undefined, 0, { [ACME]: "admin", [GLOBEX]: "member" });
const lowered = reissued(open(both), 10, { [ACME]: "member", [GLOBEX]: "member" });
const left = reissued(open(lowered), 20, { [GLOBEX]: "admin" }, { withdrawnAt: () => minutes(15) });
const back = reissued(open(left), 30, { [ACME]: "member", [GLOBEX]: "admin" });

/** Grants every peer reads whole. */
export const issued = [
  {
    description: "member of one org, one hour",
    wire: issueGrant(ISSUER, { ...base, role: "member", partitions: [key("org:acme")] }),
  },
  {
    description: "no role, claims with a permission matrix and entity ids",
    wire: issueGrant(ISSUER, {
      ...base,
      account: "u_42",
      partitions: [key("org:acme"), key("shelf:s1")],
      claims: {
        member: "m_9001",
        permissions: { controls: ["read", "update"] },
        entities: ["e_root", "e_berlin"],
      },
      validFor: Temporal.Duration.from({ hours: 4 }),
    }),
  },
  {
    description: "personal: no partitions, thirty days",
    wire: issueGrant(ISSUER, {
      ...base,
      partitions: [],
      validFor: Temporal.Duration.from({ days: 30 }),
    }),
  },
  { description: "admin of one organization and member of another", wire: both },
  { description: "a role lowered: the earlier one is kept as past", wire: lowered },
  { description: "left one organization: it is ended, from the withdrawal", wire: left },
  { description: "readmitted: the time before and the new standing", wire: back },
];

const [own, acme, globex] = splitGrant(both).unwrap();
// SAFETY: `both` is a record that names no partition and one for each of its two
const records = [own, acme, globex] as [SignedRecord, SignedRecord, SignedRecord];

const signed = (core: Uint8Array, by = ISSUER): SignedRecord => ({ core, sig: by.sign(core) });
const core = (over: readonly (readonly [CborKey, CborValue])[]) =>
  encodeCbor(
    new Map<CborKey, CborValue>([
      [0, 2],
      [1, "acct_a"],
      [2, DEVICE.publicKey],
      [3, "admin"],
      [5, minutes(40).epochMilliseconds],
      [6, minutes(90).epochMilliseconds],
      ...over,
    ]),
  );
/** Acme's record with globex's name in it: what lifting one partition's right into another takes. */
const lifted = encodeGrantRecord({
  account: "acct_a",
  device: DEVICE.peerId,
  role: "admin",
  claims: { name: "Ada" },
  scope: { kind: "partition", partition: GLOBEX },
  issuedAt: minutes(40),
  expiresAt: minutes(90),
});
const workspaces = signed(core([[4, [1, "workspace", ACME]]]));

/** Wires that carry a record nobody may believe beside ones that stand. */
export const partial = [
  {
    description: "a scope this build does not know is skipped",
    wire: joinGrant([...records, workspaces]),
  },
  {
    description: "a newer record with another record's signature is not believed",
    wire: joinGrant([...records, { core: lifted, sig: records[1].sig }]),
  },
  {
    description: "a newer record signed by a device and not the issuer is not believed",
    wire: joinGrant([...records, signed(lifted, STRANGER)]),
  },
  {
    description: "the issuer's record of another device does not become this one's",
    wire: joinGrant([
      records[0],
      records[1],
      ...splitGrant(
        issueGrant(ISSUER, {
          ...base,
          device: STRANGER.peerId,
          role: "admin",
          partitions: [GLOBEX],
        }),
      ).unwrap(),
    ]),
  },
];

/** Wires with no record left to believe, and what a peer says of each. */
export const refused = [
  {
    description: "one partition's words under another's signature",
    wire: joinGrant([{ core: lifted, sig: records[1].sig }]),
  },
  {
    description: "a record its own device signed",
    wire: joinGrant([signed(lifted, DEVICE)]),
  },
  { description: "only a scope this build does not know", wire: joinGrant([workspaces]) },
  {
    description: "an end after the record was issued",
    wire: joinGrant([
      signed(
        core([
          [4, [0, ACME]],
          [10, minutes(41).epochMilliseconds],
        ]),
      ),
    ]),
  },
  {
    description: "past standings out of order",
    wire: joinGrant([
      signed(
        core([
          [4, [0, ACME]],
          [
            9,
            [
              [2, "admin", new Map()],
              [1, "member", new Map()],
            ],
          ],
        ]),
      ),
    ]),
  },
  { description: "a core of the first version", wire: joinGrant([signed(core([[0, 1]]))]) },
  { description: "a bare record and no list", wire: encodeCbor([records[0].core, records[0].sig]) },
  { description: "an empty list", wire: joinGrant([]) },
];

/** What each reader may be sent of the grant of two organizations. */
export const slices = [
  { description: "a member of acme", partitions: [ACME] },
  { description: "a member of both, asked in another order", partitions: [GLOBEX, ACME] },
  { description: "a member of neither", partitions: [INITECH] },
];
export { both };

/** Grants handed to one registry in order, and what it holds after them. */
export const sequences = [
  {
    description: "an older grant replayed after the role was lowered",
    wires: [both, lowered, both],
  },
  {
    description: "one organization's older record replayed after the access there ended",
    wires: [both, lowered, left, joinGrant([records[0], records[1]])],
  },
  {
    description: "two parts of one grant, by two carriers",
    wires: [joinGrant([records[0], records[1]]), joinGrant([records[0], records[2]])],
  },
  {
    description: "a newer part of one partition leaves the other as it was held",
    wires: [
      both,
      joinGrant(
        splitGrant(lowered)
          .unwrap()
          .filter((_, at) => at < 2),
      ),
    ],
  },
  {
    description: "a device signed over to another account keeps nothing of the first",
    wires: [both, reissued(undefined, 25, { [ACME]: "member" }, { account: "acct_b" }), both],
  },
];
