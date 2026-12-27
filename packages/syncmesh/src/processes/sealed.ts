import type { Result as ResultType } from "@syncmesh/result";

import { Result } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";
import { bytesToHex, hexToBytes, openPayload, randomBytes, sealPayload } from "@syncmesh/wire";

import { decode, encode } from "./codec.js";

/**
 * What one process of a server says to another, sealed under the key of the owner's run. Every
 * process reads that key beside the lock in the database, and nobody else can: a request that
 * will not open came from outside, and an answer that will not open did not come from the owner.
 *
 * @module
 */

/** How far apart two processes' clocks may be, and how long a sealed message can be used at all. */
export const MESSAGE_GOOD_FOR = Temporal.Duration.from({ minutes: 2 });
const GOOD_MS = MESSAGE_GOOD_FOR.total("milliseconds");

const text = new TextEncoder();
const ASKED = text.encode("syncmesh process: asked");
const answering = (nonce: string): Uint8Array => text.encode(`syncmesh process: answer ${nonce}`);

/** A message was not one this process may act on; the sentence says why. */
export type Unread = "unsealed" | "stale" | "replayed";

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unknown-type-aliases -- a message is opened here and given its shape by whoever asked for it */
interface Envelope {
  readonly at: number;
  readonly nonce: string;
  readonly said: unknown;
}

const isEnvelope = (value: unknown): value is Envelope =>
  Object(value) === value &&
  // SAFETY: an object, as the line above has just read
  ["at", "nonce", "said"].every((field) => field in (value as object));

const keyBytes = (key: string): Uint8Array => hexToBytes(key).unwrap();

/** Seals one question under a run's key, and names it, so that its answer can be told from another's. */
export const sealQuestion = (key: string, said: unknown) => {
  const nonce = bytesToHex(randomBytes(16));
  const at = Temporal.Now.instant().epochMilliseconds;
  const envelope = { at, nonce, said } satisfies Envelope;
  return { nonce, bytes: sealPayload(keyBytes(key), encode(envelope), ASKED) };
};

/**
 * Opens questions under one run's key, each once: one sealed by nobody of this server, one
 * older than {@link MESSAGE_GOOD_FOR} and one heard before are not answered.
 */
export function createQuestions(key: string) {
  const bytes = keyBytes(key);
  const heard = new Map<string, number>();
  return {
    open: (sealed: Uint8Array): ResultType<{ nonce: string; said: unknown }, Unread> => {
      const opened = openPayload(bytes, sealed, ASKED).andThen((plain) =>
        Result.try({ try: () => decode(plain), catch: () => new Error("not a message") }),
      );
      if (opened.isErr() || !isEnvelope(opened.value)) return Result.err("unsealed");
      const { at, nonce, said } = opened.value;
      const now = Temporal.Now.instant().epochMilliseconds;
      if (Math.abs(now - at) > GOOD_MS) return Result.err("stale");
      for (const [old, until] of heard) {
        if (until > now) break;
        heard.delete(old);
      }
      if (heard.has(nonce)) return Result.err("replayed");
      // kept for as long as a clock ahead of this one could still make it look fresh
      heard.set(nonce, now + 2 * GOOD_MS);
      return Result.ok({ nonce, said });
    },
    answer: (nonce: string, said: unknown): Uint8Array =>
      sealPayload(bytes, encode(said), answering(nonce)),
  };
}
export type Questions = ReturnType<typeof createQuestions>;

/** Opens the answer to one question; an error when it was not sealed by the run that was asked. */
export const openAnswer = (
  key: string,
  nonce: string,
  sealed: Uint8Array,
): ResultType<unknown, Error> =>
  openPayload(keyBytes(key), sealed, answering(nonce)).andThen((plain) =>
    Result.try({
      try: () => decode(plain),
      catch: (cause) => new Error("the answer could not be read", { cause }),
    }),
  );
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unknown-type-aliases */
