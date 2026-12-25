import type { Transport } from "@syncmesh/transport";

import { MB } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";

import type { ServerLine } from "./server-line.js";

import { oneStream } from "./source.js";

/** What a relay takes in one message: a file larger than this meets no other device there. */
const MOST = 7 * MB;
const PATIENCE = Temporal.Duration.from({ seconds: 30 });

/**
 * Files over a relay (`syncmesh/relay`), for a group with no server. It takes a file whole and
 * hands it whole, and judges nothing: what comes back is held against its hash, as everything is.
 */
export function openRelayLine(transports: () => readonly Transport[]): ServerLine {
  const relays = () => transports().flatMap(({ blobs }) => blobs ?? []);
  return {
    give: async (partition, ref, bytes) => {
      const [relay] = relays();
      if (relay === undefined) throw new Error("no relay is connected");
      if (ref.size > MOST) return { refused: `a relay carries files of at most ${MOST / MB} MB` };
      // SAFETY: a partition a live row is in, which is its key
      const under = { partition: partition as NonNullable<UploadUnder["partition"]> };
      const refused = await relay.upload(ref.hash, await bytes.read(ref.hash, 0, ref.size), under);
      return refused === undefined ? "whole" : { refused: "the relay has no room for this file" };
    },
    take: async (_partition, ref, from) => {
      for (const relay of relays()) {
        const got = await relay.download(ref.hash, { timeoutMs: PATIENCE.total("milliseconds") });
        if (got instanceof Uint8Array) return oneStream(got.subarray(from));
      }
      return undefined;
    },
    address: () => Promise.resolve(undefined),
  };
}

type UploadUnder = NonNullable<Parameters<NonNullable<Transport["blobs"]>["upload"]>[2]>;
