import type { PeerId } from "@syncmesh/kernel";
import type { SqlDriver } from "@syncmesh/storage";
import type { Temporal } from "@syncmesh/temporal";

import { parsePeerId } from "@syncmesh/kernel";
import { panic } from "@syncmesh/result";
import {
  bytesToHex,
  createIdentity,
  hexToBytes,
  randomBytes,
  sha256,
  signingKeyCore,
  verify,
} from "@syncmesh/wire";

import type { ServerSecret } from "./secret.js";

import { fromBase64, toBase64 } from "../bytes.js";
import { openMemory } from "../install-memory.js";
import { ownSealing } from "./secret.js";

/** Asks a key service to sign some bytes, and answers the 64 bytes of the signature. */
type SignBytes = (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array;

/** What `signer(…)` returns: a key the server signs with and never holds. */
export interface Signer {
  readonly kind: "signer";
  readonly publicKey: PeerId;
  readonly sign: SignBytes;
}

/**
 * A server's key that stays in a key service: an Ed25519 key that service signs with and does not
 * hand over, in place of a `secret` in the environment.
 *
 * The service is asked twice at the server's first start and once at each one after, and never
 * while it runs: its key vouches for one the server signs with, which is made again from the
 * service's signature each time and is stored nowhere. Whoever may have the service sign may
 * therefore act as the server, and so may nobody else, a copy of the database included.
 *
 * @param key.publicKey The key's public half, as its 32 bytes or as hex.
 * @param key.sign Signs exactly the bytes it is given. The same bytes have to give the same
 *   signature each time, as Ed25519 is defined; a service that randomizes them is refused.
 *
 * @example
 * createServer({
 *   database, schema, procedures, auth,
 *   secret: signer({ publicKey: process.env.SYNC_PUBLIC_KEY, sign: (bytes) => vault.sign(bytes) }),
 * });
 */
export function signer(key: {
  readonly publicKey: Uint8Array | string;
  readonly sign: SignBytes;
}): Signer {
  const text = key.publicKey instanceof Uint8Array ? bytesToHex(key.publicKey) : key.publicKey;
  const publicKey = parsePeerId(text.trim().toLowerCase()).unwrapOr(undefined);
  if (publicKey === undefined)
    return panic("signer: `publicKey` is the 32 bytes of an Ed25519 public key, or their hex");
  return { kind: "signer", publicKey, sign: key.sign };
}

/** Where a server keeps which of its keys the service vouched for. The key itself is not in it. */
const KEPT = "server.signer";

interface KeptSigner {
  readonly publicKey: PeerId;
  readonly nonce: string;
  /** The service's word for the key this one signs with. */
  readonly record: readonly [core: string, sig: string];
}

/** The seed of the key a server signs with, from what the service says to a text of its own. */
const workingSeed = async ({ sign, publicKey }: Signer, nonce: string): Promise<Uint8Array> => {
  const about = new TextEncoder().encode(`syncmesh/working-key/${nonce}`);
  const signature = await sign(about);
  if (!verify(about, signature, hexToBytes(publicKey).unwrap()))
    panic("signer: what `sign` answered is no signature of those bytes by `publicKey`");
  return sha256(signature);
};

/** Makes the key a server signs with from here on, and has the service vouch for it. */
const vouched = async (
  service: Signer,
  now: Temporal.Instant,
): Promise<KeptSigner & { readonly seed: Uint8Array }> => {
  const nonce = bytesToHex(randomBytes(16));
  const seed = await workingSeed(service, nonce);
  if (bytesToHex(seed) !== bytesToHex(await workingSeed(service, nonce)))
    panic(
      "signer: `sign` answers another signature for the same bytes each time, so the server could not find its key again after a restart. Use a key that signs plain Ed25519",
    );
  const key = createIdentity(seed).unwrap().peerId;
  const core = signingKeyCore({ n: 1, key, at: now, overlap: now });
  const sig = await service.sign(core);
  if (!verify(core, sig, hexToBytes(service.publicKey).unwrap()))
    panic("signer: what `sign` answered is no signature of those bytes by `publicKey`");
  return { publicKey: service.publicKey, nonce, seed, record: [toBase64(core), toBase64(sig)] };
};

/** The secret a server with its key in a service starts with, made in memory and kept nowhere. */
export async function openSigner(
  service: Signer,
  { driver, now }: { readonly driver: SqlDriver | undefined; readonly now: Temporal.Instant },
): Promise<ServerSecret> {
  if (driver === undefined)
    return panic("a server whose key is in a key service needs a database, and was given none");
  const memory = openMemory(driver);
  const read = (await memory.read(KEPT)).unwrap();
  // SAFETY: only the line below writes this value, in this form
  const known = read === undefined ? undefined : (JSON.parse(read) as KeptSigner);
  const held = known?.publicKey === service.publicKey ? known : undefined;
  const made = held === undefined ? await vouched(service, now) : undefined;
  if (made !== undefined) {
    const { seed: _seed, ...kept } = made;
    (await memory.keep(KEPT, JSON.stringify(kept))).unwrap();
  }
  const { nonce, record } = held ?? made ?? panic("a signer that is neither kept nor made");
  const seed = made?.seed ?? (await workingSeed(service, nonce));
  const signing = createIdentity(seed).unwrap();
  return {
    signing,
    seed,
    recovery: service.publicKey,
    n: 1,
    records: [{ core: fromBase64(record[0]), sig: fromBase64(record[1]) }],
    sealing: ownSealing(signing),
  };
}
