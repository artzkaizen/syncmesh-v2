import type { Result as ResultType } from "@syncmesh/result";
import type { Identity } from "@syncmesh/wire";

import { entropyToMnemonic, mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { Result } from "@syncmesh/result";
import { bytesToHex, createIdentity, randomBytes, sha256 } from "@syncmesh/wire";

import type { GroupRefused } from "./group-types.js";

import { refused } from "./group-types.js";

/** The key a group's words are. Nothing keeps it: it is made from them each time they are given. */
export const freshWords = () => {
  const seed = randomBytes(32);
  return {
    recovery: createIdentity(seed).unwrap(),
    words: entropyToMnemonic(seed, wordlist),
  };
};

export const readWords = (words: string): ResultType<Identity, GroupRefused> => {
  const seed = Result.try(() => mnemonicToEntropy(words.trim().toLowerCase(), wordlist));
  const key = seed.isOk() ? createIdentity(seed.value).unwrapOr(undefined) : undefined;
  return key === undefined ? refused("these are not the 24 words of a group") : Result.ok(key);
};

/** The id of a group its words started: the words alone say which one they are of. */
export const groupId = ({ peerId }: Pick<Identity, "peerId">): string =>
  bytesToHex(sha256(new TextEncoder().encode(peerId))).slice(0, 16);
