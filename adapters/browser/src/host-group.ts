/* oxlint-disable anti-slop/no-unknown-parameters -- the far side of a `postMessage`: every argument arrives as `unknown` and the verb is the parse, exactly as in protocol.ts */

import type { DutyAsks, GroupAccess } from "@syncmesh/procedures/device";
import type { Result } from "@syncmesh/result";
import type { Partition } from "@syncmesh/schema";

import { Temporal } from "@syncmesh/temporal";

import type { DutyBody, GroupBody, GroupReading, ResultWire } from "./member-protocol.js";

import { resultWire } from "./member-protocol.js";
import { MeshCallFailed } from "./protocol.js";

/** The group a device is in, as its tabs read it; nothing on a device that is in none. */
export const groupReading = (access: GroupAccess | undefined): GroupReading => {
  const group = access?.group;
  if (access === undefined || group === undefined)
    return { group: undefined, members: [], requests: [] };
  return {
    group: { ...group },
    members: access.members(group),
    requests: access
      .requests(group)
      .map((request) => ({ ...request, at: request.at.epochNanoseconds })),
  };
};

/** Re-sends the reading whenever the group says it changed; silent on a device that meets nobody. */
export const groupFeed = (
  access: GroupAccess | undefined,
  emit: (payload: unknown) => void,
): (() => void) => access?.subscribe(() => emit(groupReading(access))) ?? (() => undefined);

const absent = (kind: string): never => {
  throw new MeshCallFailed({ path: kind, message: `this host serves no ${kind}` });
};

/** One call of `client.access` on the device, by the name and the plain arguments a tab sent. */
export async function answerGroup(
  access: GroupAccess | undefined,
  { verb, args }: Pick<GroupBody, "verb" | "args">,
): Promise<ResultWire | GroupReading> {
  if (verb === "reading") return groupReading(access);
  if (access === undefined) return absent("group");
  // SAFETY: each argument is what the tab's own typed `client.access` method took, made plain by
  // `remote-group.ts`, whose every line has its other half here
  const [first, second, third, fourth] = args as [never, never, never, never];
  if (verb === "create" || verb === "ask") {
    // SAFETY: a partition crosses as its name and the kinds around it, which is all a group reads
    const partition = first as Partition;
    return resultWire(await access[verb](partition, second));
  }
  if (verb === "replaceKey") {
    // SAFETY: the options as they were, but for the instant, which crossed as epoch nanoseconds
    const { since, ...options } = second as { readonly since?: bigint; readonly words: string };
    const at = since === undefined ? {} : { since: Temporal.Instant.fromEpochNanoseconds(since) };
    return resultWire(await access.replaceKey(first, { ...options, ...at }));
  }
  if (verb === "linkDevice") return resultWire(await access.linkDevice());
  if (verb === "accept" || verb === "own" || verb === "export")
    return resultWire(await access[verb](first));
  if (verb === "setRole") return resultWire(await access.setRole(first, second, third));
  if (verb === "addOwner") return resultWire(await access.addOwner(first, second, third));
  if (fourth !== undefined) return absent(verb);
  return resultWire(await access[verb](first, second));
}

/** One ask of the device's erasures and restrictions. */
export async function answerDuty(
  duties: DutyAsks | undefined,
  { verb, args }: DutyBody,
): Promise<ResultWire> {
  if (duties === undefined) return absent("duty");
  // SAFETY: as above: the arguments of the same ask on the tab, all plain already
  const [first, second] = args as [never, never];
  const answered: Result<unknown, Error> =
    verb === "read" ? await duties.read(first, second) : await duties[verb](first);
  return resultWire(answered);
}
