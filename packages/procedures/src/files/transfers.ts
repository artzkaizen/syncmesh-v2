import type { PeerId } from "@syncmesh/kernel";
import type { FileRef } from "@syncmesh/schema";
import type { FileStore } from "@syncmesh/storage";
import type { HeldFiles } from "@syncmesh/storage";

import { Result } from "@syncmesh/result";

import type { FileForm, Forms } from "./forms.js";
import type { PeerLine } from "./peer-line.js";
import type { ServerLine } from "./server-line.js";

import { asError } from "../errors.js";
import { storedStream, streamDigest } from "./digest.js";

/** What became of a file this device went for. */
export type Fetched = "here" | "nobody" | "slow" | "stopped";

export interface TransferDeps {
  readonly bytes: FileStore;
  readonly held: HeldFiles;
  readonly server: ServerLine;
  readonly peers: PeerLine;
  readonly forms: Forms;
  readonly onProgress: (hash: string, share: number) => void;
  /** Whether a person waits for this file now. */
  readonly asked: (hash: string) => boolean;
  readonly signal: AbortSignal;
}

/** Who a file comes from. */
type Sender = PeerId | "server";

/**
 * One file brought to this device, from the server where it is reached and from a device beside
 * this one where it is not. Whatever was brought before is kept, and the rest is asked for.
 */
export function createTransfers(deps: TransferDeps) {
  const { bytes, held, peers, forms, signal } = deps;
  /** Devices that handed over bytes that were not the file's: not asked for it again. */
  const wrong = new Map<string, Set<Sender>>();
  const distrust = (hash: string, from: Sender): void =>
    void wrong.set(hash, (wrong.get(hash) ?? new Set()).add(from));

  /** Whether what is here is the file; what is not is dropped, and whoever sent it is remembered. */
  const settled = async (ref: FileRef, partition: string, from: Sender): Promise<boolean> => {
    if ((await bytes.held(ref.hash)) < ref.size) return false;
    if ((await streamDigest(storedStream(bytes, ref.hash, 0, ref.size))) !== ref.hash) {
      await bytes.remove(ref.hash);
      distrust(ref.hash, from);
      return false;
    }
    await held.note(ref.hash, { whole: true });
    await held.home(ref.hash, partition, from === "server");
    return true;
  };

  /** Writes down what a sender hands over, from where this device's own part of the file ends. */
  const receive = async (
    { hash, size }: FileRef,
    form: FileForm,
    travelled: ReadableStream<Uint8Array>,
  ): Promise<void> => {
    let at = await bytes.held(hash);
    for await (const part of form.open(travelled, at)) {
      if (at + part.byteLength > size) throw new Error("more was sent than the file has");
      await bytes.append(hash, at, part);
      at += part.byteLength;
      deps.onProgress(hash, size === 0 ? 1 : at / size);
    }
  };

  const fromServer = async (ref: FileRef, partition: string): Promise<boolean> => {
    if (wrong.get(ref.hash)?.has("server") === true) return false;
    for (const form of forms.of(ref, partition)) {
      const at = await bytes.held(ref.hash);
      if (at >= ref.size && ref.size > 0) break;
      const sent = await deps.server.take(partition, form.ref, form.from(at), signal);
      if (sent === undefined) continue;
      await receive(ref, form, sent);
      break;
    }
    return settled(ref, partition, "server");
  };

  /** What a device beside this one hands over of a file, a part at a time; it fails where the device does. */
  const peerStream = (
    peer: PeerId,
    { ref }: FileForm,
    partition: string,
    { from, whole }: { readonly from: number; readonly whole: string },
  ): ReadableStream<Uint8Array> => {
    let at = from;
    /** Parts asked for ahead, by where each begins: a link is kept full while the last is written down. */
    const ahead = new Map<number, ReturnType<typeof peers.ask>>();
    const next = (): ReturnType<typeof peers.ask> => {
      const length = peers.part(peer);
      for (let n = 0; n < peers.ahead(peer); n += 1) {
        const begin = at + n * length;
        if (begin < ref.size && !ahead.has(begin))
          ahead.set(begin, peers.ask(peer, ref.hash, partition, begin));
      }
      const first = ahead.get(at);
      ahead.delete(at);
      return first ?? peers.ask(peer, ref.hash, partition, at);
    };
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (at >= ref.size) return controller.close();
        // nobody looks at it any more, and the link is slow: the rest keeps until there is a faster one
        if (!peers.suits(peer, ref.size, deps.asked(whole)))
          return controller.error(new Error("the rest waits for a faster link"));
        const got = signal.aborted ? undefined : await next();
        if (got === "none" || got === undefined || got.bytes.byteLength === 0)
          return controller.error(new Error("the device has no more of this file"));
        const part = got.bytes.subarray(0, ref.size - at);
        at += part.byteLength;
        controller.enqueue(part);
      },
    });
  };

  /** Whether a faster link can be had for what is left of it is no question of files. */
  const wants = async ({ hash, size }: FileRef, from: PeerId): Promise<void> =>
    peers.wants(hash, {
      awaited: () => deps.asked(hash),
      bytes: size - (await bytes.held(hash)),
      from,
    });

  const fromPeer = async (peer: PeerId, ref: FileRef, partition: string): Promise<boolean> => {
    await wants(ref, peer);
    for (const form of forms.of(ref, partition)) {
      const at = await bytes.held(ref.hash);
      if (at >= ref.size && ref.size > 0) break;
      const travelled = peerStream(peer, form, partition, {
        from: form.from(at),
        whole: ref.hash,
      });
      const came = await Result.tryPromise({
        try: () => receive(ref, form, travelled),
        catch: asError,
      });
      // what came before a device went away is kept, and is where the next one goes on from
      if (came.isOk()) break;
    }
    return settled(ref, partition, peer);
  };

  const fetchOnce = async (ref: FileRef, partitions: readonly string[]): Promise<Fetched> => {
    const near = peers.near(ref.size, deps.asked(ref.hash));
    let slow: PeerId | undefined;
    let failure: Error | undefined;
    for (const partition of partitions) {
      const reached = await fromServer(ref, partition).catch((cause: unknown) => {
        failure = asError(cause);
        return false;
      });
      if (reached) return "here";
      for (const peer of near.peers) {
        if (signal.aborted) return "stopped";
        if (wrong.get(ref.hash)?.has(peer) === true) continue;
        if (await fromPeer(peer, ref, partition)) return "here";
      }
      // a faster radio is worth switching on only for a file somebody has
      for (const peer of near.slow)
        if (!signal.aborted && (await peers.has(peer, ref.hash, partition))) slow ??= peer;
    }
    if (slow !== undefined) {
      await wants(ref, slow);
      return "slow";
    }
    if (failure !== undefined) throw failure;
    return "nobody";
  };

  return {
    /** Brings one file here, asking in each partition a row names it in. */
    fetch: async (ref: FileRef, partitions: readonly string[]): Promise<Fetched> => {
      const got = await fetchOnce(ref, partitions).catch((cause: unknown) => {
        peers.wants(ref.hash);
        throw cause;
      });
      if (got !== "slow") peers.wants(ref.hash);
      return got;
    },
  };
}
