import type { PeerId } from "@syncmesh/kernel";
import type { Result as ResultType } from "@syncmesh/result";
import type { Identity, SignedRecord } from "@syncmesh/wire";

import { entropyToMnemonic, mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { parsePeerId } from "@syncmesh/kernel";
import { Result, TaggedError } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import {
  bytesToHex,
  createIdentity,
  decodeCbor,
  encodeCbor,
  hexToBytes,
  randomBytes,
  sha256,
  signSigningKey,
} from "@syncmesh/wire";

import { fromBase64, toBase64 } from "../bytes.js";

/** What a server's secret says could not be read, or cannot be replaced as asked. */
export class SecretRefused extends TaggedError("SecretRefused")<{ message: string }> {}

/** A server's secret, read: the key it signs access with, and how that key came to be the one. */
export interface ServerSecret {
  readonly signing: Identity;
  readonly seed: Uint8Array;
  /** Who alone may replace the signing key; absent for a secret that is a bare key. */
  readonly recovery?: PeerId | undefined;
  /** How many times the signing key was replaced. */
  readonly n: number;
  /** The recovery key's word for each replacement, the newest last. */
  readonly records: readonly SignedRecord[];
  /**
   * What the content keys of sealed partitions are made from, oldest first. It outlives the
   * signing key, and gains one when that key was stolen.
   */
  readonly sealing: readonly Uint8Array[];
  /** The last replacement was because the key before it was stolen, and since when. */
  readonly stolen?: { readonly since: Temporal.Instant | undefined } | undefined;
}

/** What a secret that says nothing of sealing makes content keys from: its own signing key. */
export const ownSealing = (signing: Identity): readonly Uint8Array[] => [
  sha256(signing.sign(new TextEncoder().encode("syncmesh/sealing"))),
];

const PREFIX = "syncmesh-1-";
const HEX = /^[\da-f]{64}$/;

/* oxlint-disable anti-slop/no-runtime-typeof -- the operator's own text, parsed here before anything believes it */
const unpack = (text: string): ServerSecret | undefined => {
  const packed = Result.try(() =>
    fromBase64(text.slice(PREFIX.length).replaceAll("-", "+").replaceAll("_", "/")),
  );
  const read = packed.andThen(decodeCbor).unwrapOr(undefined);
  if (!Array.isArray(read)) return undefined;
  const [seed, recovery, n, records, since, sealing] = read;
  const signing = seed instanceof Uint8Array ? createIdentity(seed).unwrapOr(undefined) : undefined;
  if (signing === undefined || !(seed instanceof Uint8Array)) return undefined;
  const replaced =
    typeof since === "number"
      ? { since: since === 0 ? undefined : Temporal.Instant.fromEpochMilliseconds(since) }
      : undefined;
  return {
    signing,
    seed,
    recovery:
      recovery instanceof Uint8Array
        ? parsePeerId(bytesToHex(recovery)).unwrapOr(undefined)
        : undefined,
    n: typeof n === "number" ? n : 0,
    records: (Array.isArray(records) ? records : []).flatMap((each) => {
      const [core, sig] = Array.isArray(each) ? each : [];
      return core instanceof Uint8Array && sig instanceof Uint8Array ? [{ core, sig }] : [];
    }),
    sealing: Array.isArray(sealing)
      ? sealing.filter((each) => each instanceof Uint8Array)
      : ownSealing(signing),
    stolen: replaced,
  };
};
/* oxlint-enable anti-slop/no-runtime-typeof */

const pack = ({
  seed,
  recovery,
  n,
  records,
  sealing,
  stolen,
}: Omit<ServerSecret, "signing">): string =>
  PREFIX +
  toBase64(
    encodeCbor([
      seed,
      recovery === undefined ? null : hexToBytes(recovery).unwrap(),
      n,
      records.map(({ core, sig }) => [core, sig]),
      stolen === undefined ? null : (stolen.since?.epochMilliseconds ?? 0),
      [...sealing],
    ]),
  )
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

/** A secret as an operator pastes it: white space around it, and a bare key in either case. */
export const readSecret = (given: string): ServerSecret | undefined => {
  const text = given.trim();
  if (text.startsWith(PREFIX)) return unpack(text);
  const bare = text.toLowerCase();
  if (!HEX.test(bare)) return undefined;
  const seed = hexToBytes(bare).unwrap();
  const signing = createIdentity(seed).unwrap();
  return { signing, seed, n: 0, records: [], sealing: ownSealing(signing) };
};

/** A new secret, and the words that alone can replace its signing key. */
export const makeSecret = () => {
  const kept = randomBytes(32);
  return {
    secret: pack({
      seed: randomBytes(32),
      recovery: createIdentity(kept).unwrap().peerId,
      n: 0,
      records: [],
      sealing: [randomBytes(32)],
    }),
    words: entropyToMnemonic(kept, wordlist),
  };
};

export interface ReplaceOptions {
  /** The key was stolen: what it signed is believed no longer, from when a device hears of it. */
  readonly stolen?: boolean;
  /** Since when, for a stolen one: writes accepted after it are judged again. */
  readonly since?: Temporal.Instant | undefined;
  readonly now: Temporal.Instant;
  /** How long what the old key signed is still believed, for one that was not stolen. */
  readonly overlap: Temporal.Duration;
}

/** `secret` with a new signing key, which the recovery key vouches for: what a server is started with next. */
export function replaceSecret(
  secret: string,
  words: string,
  { stolen = false, since, now, overlap }: ReplaceOptions,
): ResultType<string, SecretRefused> {
  const refuse = (message: string) => Result.err(new SecretRefused({ message }));
  const held = readSecret(secret);
  if (held === undefined) return refuse("the secret given is not one `syncmesh secret` made");
  if (held.recovery === undefined)
    return refuse(
      "this secret is a bare key and has no words: only `syncmesh secret reset` replaces it, and every device then has to accept the new one",
    );
  const entropy = Result.try(() => mnemonicToEntropy(words.trim().toLowerCase(), wordlist));
  const recovery = entropy.isErr() ? undefined : createIdentity(entropy.value).unwrapOr(undefined);
  if (recovery?.peerId !== held.recovery)
    return refuse("these are not the 24 words this secret was made with");
  const seed = randomBytes(32);
  const n = held.n + 1;
  const record = signSigningKey(recovery, {
    n,
    key: createIdentity(seed).unwrap().peerId,
    at: now,
    overlap: stolen ? now : now.add({ milliseconds: overlap.total("milliseconds") }),
  });
  return Result.ok(
    pack({
      seed,
      recovery: held.recovery,
      n,
      records: [...held.records, record],
      // a thief holds what the old ones were made from, so what is written from now on has another
      sealing: stolen ? [...held.sealing, randomBytes(32)] : held.sealing,
      ...(stolen && { stolen: { since } }),
    }),
  );
}
