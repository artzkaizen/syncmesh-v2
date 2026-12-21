import type { Mesh } from "@syncmesh/client";
import type { BlobHash } from "@syncmesh/storage";

import { Temporal, durationMs } from "@syncmesh/temporal";

import type { HostDocsDeps } from "./host-docs.js";
import type { ServedPresence } from "./host-presence.js";
import type { FileBody, MemberBody, MemberPush } from "./member-protocol.js";
import type { MemberAnswer } from "./protocol.js";

import { hostDocs } from "./host-docs.js";
import { hostPresence } from "./host-presence.js";
import { resultWire } from "./member-protocol.js";
import { MeshCallFailed } from "./protocol.js";
import { answerRecovery } from "./recovery-reading.js";

/**
 * What a host serves beyond the device's tables: its presence, files, documents and recovery.
 * A host handed none refuses each of them by name.
 */
export interface ServedMembers extends Pick<HostDocsDeps, "adapterAt"> {
  /** The device's own mesh, or the part of one these four are read from. */
  readonly mesh: Pick<Mesh, "blobs" | "docs" | "recovery" | "status"> & {
    readonly presence: ServedPresence;
    readonly engine: Pick<Mesh["engine"], "peerId">;
  };
}

/** How often a tab waiting on something slow is told its host is still there. */
const PULSE = Temporal.Duration.from({ seconds: 2 });

const answerFile = async (blobs: Mesh["blobs"], body: FileBody): Promise<MemberAnswer> => {
  if (body.verb === "put") {
    const bytes = body.bytes ?? new Uint8Array();
    return resultWire((await blobs.put(bytes)).map((hash) => ({ hash, size: bytes.byteLength })));
  }
  // SAFETY: the hash a tab's own typed `client.files` call took, which names bytes or nothing
  const hash = (body.hash ?? "") as BlobHash;
  if (body.verb === "get") return resultWire(await blobs.fetch(hash));
  if (body.verb === "keep") blobs.retain(hash);
  else blobs.release(hash);
  return null;
};

/** The device's presence, files, documents and recovery, answered for the tabs a host serves. */
export function hostMembers<Owner>(
  served: ServedMembers | undefined,
  send: (owner: Owner, push: MemberPush) => void,
) {
  if (served === undefined)
    return {
      answer: (_owner: Owner, body: MemberBody): Promise<MemberAnswer> =>
        Promise.reject(
          new MeshCallFailed({
            path: body.kind,
            message: `this host serves no ${body.kind}: its windows read the device's tables and nothing else`,
          }),
        ),
      leave: (_owner: Owner): void => undefined,
    };
  const { mesh } = served;
  const presence = hostPresence<Owner>(mesh.presence, send);
  const docs = hostDocs<Owner>(
    { docs: mesh.docs, adapterAt: served.adapterAt, peerId: mesh.engine.peerId },
    send,
  );

  const dispatch = async (owner: Owner, body: MemberBody): Promise<MemberAnswer> => {
    if (body.kind === "presence") return presence.answer(owner, body);
    if (body.kind === "file") return answerFile(mesh.blobs, body);
    if (body.kind === "doc") return docs.answer(owner, body);
    return answerRecovery(mesh.recovery, body.verb, body.args);
  };

  return {
    /** Answers one ask, saying `busy` to the tab while it takes long: a fetch may outlast its patience. */
    answer: async (owner: Owner, body: MemberBody): Promise<MemberAnswer> => {
      const beat = setInterval(
        () => send(owner, { kind: "member", member: "busy", key: body.kind, payload: null }),
        durationMs(PULSE),
      );
      try {
        return await dispatch(owner, body);
      } finally {
        clearInterval(beat);
      }
    },
    leave: (owner: Owner): void => {
      presence.leave(owner);
      docs.leave(owner);
    },
  };
}
