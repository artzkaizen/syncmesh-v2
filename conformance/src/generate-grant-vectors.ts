/**
 * Regenerates conformance/grant-vectors.json from fixed seeds. Run only when the grant wire
 * deliberately changes (README rule 3): `bun conformance/src/generate-grant-vectors.ts`.
 *
 * A grant is a list of records, one per partition and one that names none, each signed by itself
 * (plan/decisions/D54.md). The file pins what each wire says, which records of a wire are left
 * out, which wires are refused, what a reader is sent of one, and what a registry holds after
 * several.
 */
import {
  bytesToHex,
  createGrantRegistry,
  parseGrant,
  sliceGrant,
  type Grant,
} from "@syncmesh/wire";

import {
  DEVICE,
  ISSUER,
  NOW,
  both,
  issued,
  mixed,
  partial,
  refused,
  sequences,
  slices,
} from "./grant-cases.js";

/** What a grant says, as data either runtime can compare. */
export const said = (grant: Grant) => ({
  account: grant.account,
  role: grant.role ?? null,
  partitions: grant.partitions,
  roles: grant.roles,
  claims: grant.claims,
  entries: Object.fromEntries(
    [...grant.entries].map(([partition, entry]) => [
      partition,
      {
        role: entry.role ?? null,
        issuedAtMs: entry.issuedAt.epochMilliseconds,
        endedAtMs: entry.endedAt?.epochMilliseconds ?? null,
        past: entry.past.map((was) => ({
          untilMs: was.until.epochMilliseconds,
          role: was.role ?? null,
          claims: was.claims,
        })),
      },
    ]),
  ),
});

const read = ({
  description,
  wire,
}: {
  readonly description: string;
  readonly wire: Uint8Array;
}) => ({
  description,
  wireHex: bytesToHex(wire),
  says: said(parseGrant(wire, ISSUER.peerId).unwrap()),
});

export function grantVectors() {
  return {
    issuerId: ISSUER.peerId,
    deviceId: DEVICE.peerId,
    vectors: issued.map(read),
    partial: partial.map(read),
    mixed: mixed.map(read),
    refused: refused.map(({ description, wire }) => ({
      description,
      wireHex: bytesToHex(wire),
      error: parseGrant(wire, ISSUER.peerId).match({
        ok: () => "",
        err: (error) => error._tag,
      }),
    })),
    slices: {
      wireHex: bytesToHex(both),
      readers: slices.map(({ description, partitions }) => {
        const cut = sliceGrant(both, { partitions });
        return { description, partitions, wireHex: cut === undefined ? null : bytesToHex(cut) };
      }),
    },
    sequences: sequences.map(({ description, wires }) => {
      const registry = createGrantRegistry({ issuer: ISSUER.peerId, now: () => NOW });
      for (const wire of wires) registry.register(wire).unwrap();
      const held = registry.latest(DEVICE.peerId);
      return {
        description,
        wiresHex: wires.map(bytesToHex),
        says: held === undefined ? null : said(held),
      };
    }),
  };
}

if (import.meta.main) {
  const out = new URL("../grant-vectors.json", import.meta.url);
  await Bun.write(out, `${JSON.stringify(grantVectors(), null, 2)}\n`);
}
