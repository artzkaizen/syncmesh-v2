import type { FileRef } from "@syncmesh/schema";
import type { FileStore } from "@syncmesh/storage";

import { Result } from "@syncmesh/result";
import { FILE_PART } from "@syncmesh/storage";
import { hexToBytes } from "@syncmesh/wire";

import type { FileProgress } from "./arrivals.js";
import type { SignedUpload } from "./served-bytes.js";
import type { FileAddress } from "./server-files.js";

import { ADDRESS, ARRIVED, DIRECT, HELD } from "./address.js";
import { storedStream, streamDigest } from "./digest.js";

/** Sends one request to an address under the server's sync path, with the session on it. */
export type SendUnder = (under: string, init?: RequestInit) => Promise<Response>;

/** Where a device's files are kept for the others: its server, or a relay where it has none. */
export interface ServerLine {
  /** Hands over a file this device holds whole, or proves it holds one that is there elsewhere. */
  readonly give: (
    partition: string,
    ref: FileRef,
    bytes: Pick<FileStore, "read">,
  ) => Promise<Handed>;
  /** The rest of a file from one place in it; nothing where there is none for this device. */
  readonly take: (
    partition: string,
    ref: FileRef,
    from: number,
    signal: AbortSignal,
  ) => Promise<ReadableStream<Uint8Array> | undefined>;
  /** Where a page shows a whole file from without it being here; nothing where there is no such place. */
  readonly address: (partition: string, ref: Pick<FileRef, "hash">) => Promise<string | undefined>;
}

/** What became of a file this device handed its server. */
export type Handed = "whole" | { readonly refused: string };

const address = (partition: string, hash: string): string =>
  `/files/${encodeURIComponent(partition)}/${hash}`;

/** Statuses that say no for good: asking again changes nothing. */
const REFUSED = new Set([400, 405, 413, 415, 422]);

const sentence = async (answered: Response): Promise<string> => {
  const said = await answered.text();
  // SAFETY: the server's own refusal, `{ code, message }`, or what a proxy in between wrote
  const { message = said } = await Promise.resolve()
    .then(() => JSON.parse(said) as { readonly message?: string })
    .catch(() => ({ message: said }));
  return message;
};

type Answered = FileProgress | { readonly refused: string };
/** One request about the file being sent, with the next part of it or something said of it. */
type Put = (more: Readonly<Record<string, string>>, body?: Uint8Array) => Promise<Answered>;
/** A way for a file to be there without its parts being sent to the server; how much is there after it. */
type Quicker = (
  put: Put,
  now: FileProgress,
  ref: FileRef,
  bytes: Pick<FileStore, "read">,
) => Promise<Answered>;

/** A file of one part gains nothing from two more requests around it. */
const WORTH_A_DOOR = FILE_PART;

/** Sends a whole file to an address a store signed for it; whether the store took it. */
const sendThrough = async (
  door: SignedUpload,
  ref: FileRef,
  bytes: Pick<FileStore, "read">,
): Promise<boolean> => {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let at = 0; at < ref.size;) {
    const part = Uint8Array.from(await bytes.read(ref.hash, at, FILE_PART));
    if (part.byteLength === 0) return false;
    parts.push(part);
    at += part.byteLength;
  }
  // a store wants to be told the length first, which a stream does not know
  const whole = new Blob(parts, { type: ref.type });
  const sent = await Result.tryPromise(async () => {
    if (door.method === "PUT")
      return fetch(door.url, { method: "PUT", headers: { ...door.headers }, body: whole });
    const form = new FormData();
    for (const [name, value] of Object.entries(door.fields)) form.set(name, value);
    // the store reads the fields as they come, and takes nothing after the file
    form.set("file", whole);
    return fetch(door.url, { method: "POST", body: form });
  });
  return sent.map((answer) => answer.ok).unwrapOr(false);
};

/** Files to and from the server over HTTP, a part at a time, each transfer going on where it stopped. */
export function openServerLine(send: SendUnder): ServerLine {
  /** Whether the server's store takes files from this device itself, and hands them out; until one try says it does not. */
  let takesDirect = true;
  let handsOut = true;
  const asked = async (partition: string, hash: string): Promise<FileProgress> => {
    const answered = await send(`${address(partition, hash)}?${HELD}`);
    if (!answered.ok) throw new Error(await sentence(answered));
    // SAFETY: the server's own answer to how much it holds
    return (await answered.json()) as FileProgress;
  };
  /** Where the store hands a file out itself, as the server says now. */
  const handedOut = async (partition: string, hash: string): Promise<string | undefined> => {
    if (!handsOut) return undefined;
    const answered = await send(`${address(partition, hash)}?${ADDRESS}`);
    if (!answered.ok) return undefined;
    // SAFETY: the server's own answer to where a file is
    const { direct, url } = (await answered.json()) as FileAddress;
    handsOut = direct;
    return url;
  };
  /** Proves this device holds a file the server has in another partition, in place of sending it. */
  const proven: Quicker = async (put, now, ref, bytes) => {
    const fresh = hexToBytes(now.challenge ?? "").unwrapOr(undefined);
    if (now.challenge === undefined || fresh === undefined) return now;
    const proof = await streamDigest(storedStream(bytes, ref.hash, 0, ref.size), fresh);
    return put({ challenge: now.challenge, proof });
  };
  /** Sends the whole file to the server's store, where it takes one from a device. */
  const straight: Quicker = async (put, now, ref, bytes) => {
    if (now.held > 0 || !takesDirect || ref.size <= WORTH_A_DOOR) return now;
    const shown = await put({ [DIRECT]: "" });
    if ("refused" in shown || shown.whole) return shown;
    // a store this device cannot reach, or that takes nothing this way, is not tried again
    takesDirect = shown.door !== undefined && (await sendThrough(shown.door, ref, bytes));
    return takesDirect ? put({ [ARRIVED]: "" }) : shown;
  };
  return {
    give: async (partition, ref, bytes) => {
      const said = new URLSearchParams({ size: String(ref.size), type: ref.type });
      if (ref.name !== undefined) said.set("name", ref.name);
      const put: Put = async (more, body) => {
        const query = new URLSearchParams([...said, ...Object.entries(more)]);
        const answered = await send(`${address(partition, ref.hash)}?${query.toString()}`, {
          method: "PUT",
          ...(body !== undefined && { body: Uint8Array.from(body) }),
        });
        if (REFUSED.has(answered.status)) return { refused: await sentence(answered) };
        if (!answered.ok) throw new Error(await sentence(answered));
        // SAFETY: the server's own answer to a part
        return (await answered.json()) as FileProgress;
      };
      let now: FileProgress = await asked(partition, ref.hash);
      for (const quicker of [proven, straight]) {
        const went = now.whole ? now : await quicker(put, now, ref, bytes);
        if ("refused" in went) return went;
        now = went;
      }
      while (!now.whole) {
        const at = now.held;
        const answered = await put({ at: String(at) }, await bytes.read(ref.hash, at, FILE_PART));
        if ("refused" in answered) return answered;
        // the server says where to go on from; one that says the same place twice took nothing
        if (!answered.whole && answered.held <= at)
          throw new Error("the server took no more of this file");
        now = answered;
      }
      return "whole";
    },
    take: async (partition, ref, from, signal) => {
      const init = { headers: from === 0 ? {} : { range: `bytes=${from}-` }, signal };
      const url = ref.size > WORTH_A_DOOR ? await handedOut(partition, ref.hash) : undefined;
      if (url !== undefined) {
        const direct = await Result.tryPromise(() => fetch(url, init));
        const got = direct.unwrapOr(undefined);
        if (got?.body && got.status === (from === 0 ? 200 : 206)) return got.body;
        // a store that will not be read from here: the server hands the file over as it always could
        handsOut = false;
      }
      const answered = await send(address(partition, ref.hash), init);
      if (answered.status === 404) return undefined;
      if (!answered.ok) throw new Error(await sentence(answered));
      // an answer to a part that is the whole file would be written in the wrong place
      if (from > 0 && answered.status !== 206) throw new Error("the server sent another part");
      return answered.body ?? new ReadableStream({ start: (controller) => controller.close() });
    },
    address: async (partition, { hash }) =>
      (await Result.tryPromise(() => handedOut(partition, hash))).unwrapOr(undefined),
  };
}
