import type { Files } from "@syncmesh/procedures/device";

import type { FileBody, FileReading, MemberPush } from "./member-protocol.js";
import type { MemberAnswer } from "./protocol.js";

import { errorWire, resultWire } from "./member-protocol.js";
import { MeshCallFailed } from "./protocol.js";

/** The device's files, answered for the tabs a host serves, each told how the ones it follows stand. */
export function hostFiles<Owner>(
  files: Files | undefined,
  send: (owner: Owner, push: MemberPush) => void,
) {
  const following = new Map<Owner, Map<string, () => void>>();
  const reading = (from: Files, hash: string): FileReading => {
    const { error, ...standing } = from["~standing"]({ hash });
    return { ...standing, error: error === undefined ? undefined : errorWire(error) };
  };
  const unfollow = (owner: Owner, hash: string): void => {
    following.get(owner)?.get(hash)?.();
    following.get(owner)?.delete(hash);
  };
  const follow = (from: Files, owner: Owner, hash: string): FileReading => {
    unfollow(owner, hash);
    const held = following.get(owner) ?? new Map<string, () => void>();
    following.set(owner, held);
    const tell = (): void =>
      send(owner, { kind: "member", member: "file", key: hash, payload: reading(from, hash) });
    held.set(hash, from["~follow"]({ hash }, tell));
    return reading(from, hash);
  };
  return {
    answer: async (owner: Owner, body: FileBody): Promise<MemberAnswer> => {
      if (files === undefined)
        throw new MeshCallFailed({ path: "file", message: "this host serves no files" });
      const { hash = "" } = body;
      if (body.verb === "put") return resultWire(await files.put(body.source ?? new Uint8Array()));
      if (body.verb === "get") {
        const got = await files.get({ hash });
        if (got.isErr()) return resultWire(got);
        const { type, name } = got.value;
        return { ok: true, value: { blob: await got.value.blob(), type, name } };
      }
      if (body.verb === "follow") return follow(files, owner, hash);
      if (body.verb === "keep") files.keep({ hash });
      else if (body.verb === "release") files.release({ hash });
      else unfollow(owner, hash);
      return null;
    },
    leave: (owner: Owner): void => {
      for (const off of following.get(owner)?.values() ?? []) off();
      following.delete(owner);
    },
  };
}
