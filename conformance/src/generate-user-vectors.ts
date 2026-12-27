/**
 * Regenerates conformance/user-vectors.json from fixed seeds. Run only when event key 14
 * deliberately changes (README rule 3): `bun conformance/src/generate-user-vectors.ts`.
 *
 * The user a write was made for (plan/decisions/D54.md, E2), as each build reads it: whole, or
 * the event is refused. A build that read an odd value as absent would take a write made for a
 * member as the server's own, which the members' rules do not bind. Who may name anybody is the
 * ladder's to say, in `policy-vectors.json`.
 */
import type { EventUser } from "@syncmesh/kernel";

import {
  bytesToHex,
  decodeCbor,
  decodeEventCore,
  encodeCbor,
  encodeEventCore,
  type CborKey,
  type CborValue,
} from "@syncmesh/wire";

import { createTransfer } from "./generate-basis-vectors.js";

const plain = createTransfer();

/** The core with key 14 replaced by `value`. */
function withKey14(value: CborValue): Uint8Array {
  const map = decodeCbor(encodeEventCore(plain)).unwrap();
  if (!(map instanceof Map)) throw new Error("fixture: a core is a map");
  return encodeCbor(new Map<CborKey, CborValue>([...map, [14, value]]));
}

const users: readonly { readonly description: string; readonly user: EventUser }[] = [
  {
    description: "an id, a role and the vouched fields",
    user: { id: "ada", role: "admin", claims: { name: "Ada", teams: ["a", "b"], level: 2 } },
  },
  { description: "nobody's role, and nothing vouched for", user: { id: "ada", claims: {} } },
];

const none = new Map<CborKey, CborValue>();
const odd: readonly (readonly [string, CborValue])[] = [
  ["null", null],
  ["an id alone", "ada"],
  ["a short list", ["ada", "admin"]],
  ["a fourth value", ["ada", "admin", none, 1]],
  ["an empty id", ["", "admin", none]],
  ["a role that is a number", ["ada", 1, none]],
  ["fields that are a list", ["ada", null, []]],
  ["fields that carry bytes", ["ada", null, new Map([["name", Uint8Array.of(1)]])]],
];

export function userVectors() {
  return {
    absent: bytesToHex(encodeEventCore(plain)),
    users: users.map(({ description, user }) => ({
      description,
      coreHex: bytesToHex(encodeEventCore({ ...plain, user })),
      user: { id: user.id, role: user.role ?? null, claims: user.claims },
    })),
    refused: odd.map(([description, value]) => {
      const core = withKey14(value);
      if (decodeEventCore(core).isOk()) throw new Error(`fixture: ${description} was read`);
      return { description, coreHex: bytesToHex(core) };
    }),
  };
}

if (import.meta.main) {
  const out = new URL("../user-vectors.json", import.meta.url);
  await Bun.write(out, `${JSON.stringify(userVectors(), null, 2)}\n`);
}
