/* oxlint-disable anti-slop/no-unknown-parameters -- the tab's end of a `postMessage`: an event's payload arrives as `unknown` and its topic is the parse */

import type { DutyAsks, GroupAccess } from "@syncmesh/procedures/device";
import type { Result as ResultType } from "@syncmesh/result";
import type { Partition } from "@syncmesh/schema";

import { GroupRefused } from "@syncmesh/procedures/device";
import { Temporal } from "@syncmesh/temporal";

import type { GroupBody, GroupReading } from "./member-protocol.js";
import type { MeshWire } from "./wire.js";

import { askResult } from "./remote-members.js";

const IN_NONE: GroupReading = { group: undefined, members: [], requests: [] };

/** A partition as a port carries it: its name, and the kinds around it. */
const plain = ({ name, outer }: Partition) => ({ name, outer: [...outer] });

/** `client.access` in a tab, and what its copy waits for before it is opened again. */
export interface RemoteGroup {
  readonly access: GroupAccess;
  /**
   * Runs something once no call that may change the group is out: the answer to one arrives
   * after the device has said its copy opens again, over the wire that copy is read through.
   */
  readonly whenStill: (run: () => void) => void;
}

/**
 * `client.access` in a tab: the group its device is in, read from the reading the device pushes,
 * and every call made on the device itself, which holds the group's key.
 */
export function remoteGroup(
  wire: Pick<MeshWire, "ask" | "listen">,
  onLinked?: (listener: () => void) => () => void,
): RemoteGroup {
  const listeners = new Set<() => void>();
  let reading = IN_NONE;
  let out = 0;
  const still: (() => void)[] = [];

  const accept = (payload: unknown): void => {
    // SAFETY: the host answers `reading` and posts the `group` topic with its own `groupReading`
    reading = payload as GroupReading;
    for (const listener of listeners) listener();
  };
  const read = (): Promise<void> =>
    wire
      .ask<GroupReading>({ kind: "group", verb: "reading", args: [] })
      .then(accept)
      .catch(() => undefined);
  wire.listen("group", accept);
  if (onLinked === undefined) void read();
  else onLinked(() => void read());

  const call = async <T>(
    verb: GroupBody["verb"],
    ...args: readonly unknown[]
  ): Promise<ResultType<T, GroupRefused>> => {
    // one that waits for somebody to say yes changes nothing here until they have
    const changes = verb !== "ask";
    if (changes) out += 1;
    const answered = await askResult<T>(wire, { kind: "group", verb, args });
    // `group` reads what the call came to as soon as it has answered
    if (answered.isOk()) await read();
    if (changes) out -= 1;
    if (out === 0) for (const run of still.splice(0)) run();
    return answered.mapError((error) =>
      error instanceof GroupRefused ? error : new GroupRefused({ message: error.message }),
    );
  };

  const access: GroupAccess = {
    get group() {
      return reading.group;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    members: (group) => (group.id === reading.group?.id ? reading.members : []),
    requests: (group) =>
      group.id === reading.group?.id
        ? reading.requests.map(({ at, ...request }) => ({
            ...request,
            at: Temporal.Instant.fromEpochNanoseconds(at),
          }))
        : [],
    create: (partition, options) => call("create", plain(partition), options),
    ask: (partition, options) => call("ask", plain(partition), options),
    restore: (words, { partition, ...options } = {}) =>
      call("restore", words, {
        ...options,
        ...(partition !== undefined && { partition: plain(partition) }),
      }),
    own: (group) => call("own", group),
    export: (group) => call("export", group),
    invite: (group, { expiresIn, ...options }) =>
      call("invite", group, {
        ...options,
        // a duration crosses as its text, which the device reads as any other
        ...(expiresIn !== undefined && { expiresIn: Temporal.Duration.from(expiresIn).toString() }),
      }),
    linkDevice: () => call("linkDevice"),
    accept: (invite) => call("accept", invite),
    // the device is what is let in: what else a request holds is what it said of itself
    approve: ({ device }, options) => call("approve", { device }, options),
    setRole: (group, user, role) => call("setRole", group, user, role),
    remove: (group, user) => call("remove", group, user),
    addOwner: (group, user, options) => call("addOwner", group, user, options),
    replaceKey: (group, { since, ...options }) =>
      call("replaceKey", group, {
        ...options,
        ...(since !== undefined && { since: since.epochNanoseconds }),
      }),
  };
  return {
    access,
    whenStill: (run) => {
      if (out === 0) run();
      else still.push(run);
    },
  };
}

/** What `client.erase` and `client.restrict` are asked of in a tab: the device's own. */
export const remoteDuties = (wire: Pick<MeshWire, "ask">): DutyAsks => ({
  make: (asked) => askResult(wire, { kind: "duty", verb: "make", args: [asked] }),
  get: (id) => askResult(wire, { kind: "duty", verb: "get", args: [id] }),
  list: (kind) => askResult(wire, { kind: "duty", verb: "list", args: [kind] }),
  end: (id) => askResult(wire, { kind: "duty", verb: "end", args: [id] }),
  read: (id, reason) => askResult(wire, { kind: "duty", verb: "read", args: [id, reason] }),
});
