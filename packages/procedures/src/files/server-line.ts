import type { FileRef } from "@syncmesh/schema";
import type { FileStore } from "@syncmesh/storage";

import { FILE_PART } from "@syncmesh/storage";
import { hexToBytes } from "@syncmesh/wire";

import type { FileProgress } from "./arrivals.js";

import { HELD } from "./address.js";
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

/** Files to and from the server over HTTP, a part at a time, each transfer going on where it stopped. */
export function openServerLine(send: SendUnder): ServerLine {
  const asked = async (partition: string, hash: string): Promise<FileProgress> => {
    const answered = await send(`${address(partition, hash)}?${HELD}`);
    if (!answered.ok) throw new Error(await sentence(answered));
    // SAFETY: the server's own answer to how much it holds
    return (await answered.json()) as FileProgress;
  };
  return {
    give: async (partition, ref, bytes) => {
      const said = new URLSearchParams({ size: String(ref.size), type: ref.type });
      if (ref.name !== undefined) said.set("name", ref.name);
      const put = async (
        more: Readonly<Record<string, string>>,
        body?: Uint8Array,
      ): Promise<FileProgress | { readonly refused: string }> => {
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
      const fresh = hexToBytes(now.challenge ?? "").unwrapOr(undefined);
      if (!now.whole && now.challenge !== undefined && fresh !== undefined) {
        const proof = await streamDigest(storedStream(bytes, ref.hash, 0, ref.size), fresh);
        const claimed = await put({ challenge: now.challenge, proof });
        if ("refused" in claimed) return claimed;
        now = claimed;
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
      const answered = await send(address(partition, ref.hash), {
        headers: from === 0 ? {} : { range: `bytes=${from}-` },
        signal,
      });
      if (answered.status === 404) return undefined;
      if (!answered.ok) throw new Error(await sentence(answered));
      // an answer to a part that is the whole file would be written in the wrong place
      if (from > 0 && answered.status !== 206) throw new Error("the server sent another part");
      return answered.body ?? new ReadableStream({ start: (controller) => controller.close() });
    },
  };
}
