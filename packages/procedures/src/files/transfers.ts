import type { PeerId } from "@syncmesh/kernel";
import type { FileRef } from "@syncmesh/schema";
import type { FileStore } from "@syncmesh/storage";
import type { HeldFiles } from "@syncmesh/storage";

import { FILE_PART } from "@syncmesh/storage";

import type { PeerLine } from "./peer-line.js";
import type { ServerLine } from "./server-line.js";

import { inParts, storedStream, streamDigest } from "./digest.js";

/** What became of a file this device went for. */
export type Fetched = "here" | "nobody" | "slow" | "stopped";

export interface TransferDeps {
  readonly bytes: FileStore;
  readonly held: HeldFiles;
  readonly server: ServerLine;
  readonly peers: PeerLine;
  readonly onProgress: (hash: string, share: number) => void;
  readonly signal: AbortSignal;
}

/**
 * One file brought to this device, from the server where it is reached and from a device beside
 * this one where it is not. Whatever was brought before is kept, and the rest is asked for.
 */
export function createTransfers(deps: TransferDeps) {
  const { bytes, held, peers, signal } = deps;
  /** Devices that handed over bytes that were not the file's: not asked for it again. */
  const wrong = new Map<string, Set<PeerId | "server">>();

  /** Whether what is here is the file; what is not is dropped, and whoever sent it is remembered. */
  const settled = async (
    ref: FileRef,
    partition: string,
    from: PeerId | "server",
  ): Promise<boolean> => {
    if ((await bytes.held(ref.hash)) < ref.size) return false;
    if ((await streamDigest(storedStream(bytes, ref.hash, 0, ref.size))) !== ref.hash) {
      await bytes.remove(ref.hash);
      wrong.set(ref.hash, (wrong.get(ref.hash) ?? new Set()).add(from));
      return false;
    }
    await held.note(ref.hash, { whole: true });
    await held.home(ref.hash, partition, from === "server");
    return true;
  };

  const fromServer = async (ref: FileRef, partition: string): Promise<boolean> => {
    const { server } = deps;
    if (wrong.get(ref.hash)?.has("server") === true) return false;
    let at = await bytes.held(ref.hash);
    if (at >= ref.size && ref.size > 0) return settled(ref, partition, "server");
    const stream = await server.take(partition, ref, at, signal);
    if (stream === undefined) return false;
    for await (const part of inParts(stream)) {
      if (at + part.byteLength > ref.size)
        throw new Error("the server sent more than the file has");
      await bytes.append(ref.hash, at, part);
      at += part.byteLength;
      deps.onProgress(ref.hash, at / ref.size);
    }
    return settled(ref, partition, "server");
  };

  const fromPeer = async (peer: PeerId, ref: FileRef, partition: string): Promise<boolean> => {
    let at = await bytes.held(ref.hash);
    while (at < ref.size && !signal.aborted) {
      const got = await peers.ask(peer, ref.hash, partition, at);
      if (got === "none" || got === undefined || got.bytes.byteLength === 0) return false;
      const part = got.bytes.subarray(0, Math.min(FILE_PART, ref.size - at));
      await bytes.append(ref.hash, at, part);
      at += part.byteLength;
      deps.onProgress(ref.hash, at / ref.size);
    }
    return settled(ref, partition, peer);
  };

  return {
    /** Brings one file here, asking in each partition a row names it in. */
    fetch: async (ref: FileRef, partitions: readonly string[]): Promise<Fetched> => {
      const near = peers.near(ref.size);
      let failure: Error | undefined;
      for (const partition of partitions) {
        const reached = await fromServer(ref, partition).catch((cause: unknown) => {
          failure = cause instanceof Error ? cause : new Error(String(cause));
          return false;
        });
        if (reached) return "here";
        for (const peer of near.peers) {
          if (signal.aborted) return "stopped";
          if (wrong.get(ref.hash)?.has(peer) === true) continue;
          if (await fromPeer(peer, ref, partition)) return "here";
        }
      }
      if (near.slow) return "slow";
      if (failure !== undefined) throw failure;
      return "nobody";
    },
  };
}
