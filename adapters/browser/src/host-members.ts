import type { Mesh } from "@syncmesh/client";
import type { DutyAsks, Files, GroupAccess } from "@syncmesh/procedures/device";

import { Temporal, durationMs } from "@syncmesh/temporal";

import type { HostDocsDeps } from "./host-docs.js";
import type { ServedPresence } from "./host-presence.js";
import type { MemberBody, MemberPush } from "./member-protocol.js";
import type { MemberAnswer } from "./protocol.js";

import { hostDocs } from "./host-docs.js";
import { hostFiles } from "./host-files.js";
import { answerDuty, answerGroup } from "./host-group.js";
import { hostPresence } from "./host-presence.js";
import { MeshCallFailed } from "./protocol.js";
import { answerRecovery } from "./recovery-reading.js";

/**
 * What a host serves beyond the device's tables: its presence, files, documents and recovery.
 * A host handed none refuses each of them by name.
 */
export interface ServedMembers extends Pick<HostDocsDeps, "adapterAt"> {
  /** The device's own mesh, or the part of one these four are read from. */
  readonly mesh: Pick<Mesh, "docs" | "recovery" | "status"> & {
    readonly presence: ServedPresence;
    readonly engine: Pick<Mesh["engine"], "peerId">;
  };
  /** The device's own `client.files`; absent, a tab's are refused. */
  readonly files?: Files;
  /** The device's own `client.access`; absent, its tabs are told of no group. */
  readonly group?: GroupAccess | undefined;
  /** What the device's own `client.erase` and `client.restrict` are asked of. */
  readonly duties?: DutyAsks | undefined;
}

/** How often a tab waiting on something slow is told its host is still there. */
const PULSE = Temporal.Duration.from({ seconds: 2 });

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
  const files = hostFiles<Owner>(served.files, send);
  const docs = hostDocs<Owner>(
    { docs: mesh.docs, adapterAt: served.adapterAt, peerId: mesh.engine.peerId },
    send,
  );

  const dispatch = async (owner: Owner, body: MemberBody): Promise<MemberAnswer> => {
    if (body.kind === "presence") return presence.answer(owner, body);
    if (body.kind === "file") return files.answer(owner, body);
    if (body.kind === "doc") return docs.answer(owner, body);
    if (body.kind === "group") return answerGroup(served.group, body);
    if (body.kind === "duty") return answerDuty(served.duties, body);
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
      files.leave(owner);
    },
  };
}
