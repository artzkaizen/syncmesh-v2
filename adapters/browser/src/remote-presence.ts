/* oxlint-disable anti-slop/no-unknown-parameters -- the tab's end of a `postMessage`: who is at a topic arrives as `unknown` and is the host's own reading, revived here */

import type { Peer, Topic, Topics } from "@syncmesh/client";
import type { PresenceMap, PresenceTopic } from "@syncmesh/schema";

import { Temporal } from "@syncmesh/temporal";

import type { PeerReading, PresenceBody } from "./member-protocol.js";
import type { MeshWire } from "./wire.js";

import { MeshHostGone } from "./protocol.js";

/** One topic in one partition as this tab holds it: who was last said to be there, and who is listening. */
interface Slot {
  peers: readonly Peer<unknown>[];
  readonly listeners: Set<() => void>;
  /** The value this tab last set, so another host is told it too. */
  mine: { readonly value: unknown } | undefined;
  watching: boolean;
}

const revive = (readings: readonly PeerReading[]): readonly Peer<unknown>[] =>
  readings.map((reading) => ({
    peerId: reading.peerId,
    account: reading.account,
    value: reading.value,
    at: Temporal.Instant.fromEpochNanoseconds(reading.at),
  }));

/**
 * The device's presence as one tab reaches it: `set` and `clear` are said to the device, and who
 * is at a topic is pushed back while anything here reads it.
 *
 * A value that fails its topic's shape is a mistake in the code that set it, and is thrown from
 * a later turn, where the device said so.
 */
export function remotePresence<PC extends PresenceMap>(
  wire: Pick<MeshWire, "ask" | "onMember">,
  topics: readonly PresenceTopic[],
  onLinked?: (listener: () => void) => () => void,
): (partition: string) => Topics<PC> {
  const slots = new Map<string, Slot>();
  const held = new Map<string, Topics<PC>>();

  const say = (body: PresenceBody): void =>
    void wire.ask(body).catch((cause: unknown) => {
      // a host that went away took nothing with it: the next one is told what this tab last set
      if (cause instanceof MeshHostGone) return;
      queueMicrotask(() => {
        throw cause;
      });
    });

  const watch = (slot: Slot, body: Omit<PresenceBody, "verb" | "value">): void => {
    slot.watching = true;
    void wire
      .ask<readonly PeerReading[]>({ ...body, verb: "watch" })
      .then((readings) => {
        slot.peers = revive(readings);
        for (const listener of slot.listeners) listener();
      })
      .catch(() => undefined);
  };

  wire.onMember((push) => {
    if (push.member !== "presence") return;
    const slot = slots.get(push.key);
    if (slot === undefined) return;
    // SAFETY: the host posts a presence push with its own reading of that topic
    slot.peers = revive(push.payload as readonly PeerReading[]);
    for (const listener of slot.listeners) listener();
  });

  const topicAt = (name: string, partition: string): Topic<unknown> => {
    const key = `${name} ${partition}`;
    const body = { kind: "presence", topic: name, partition } as const;
    const slot: Slot = { peers: [], listeners: new Set(), mine: undefined, watching: false };
    slots.set(key, slot);
    onLinked?.(() => {
      if (slot.watching) watch(slot, body);
      if (slot.mine !== undefined) say({ ...body, verb: "set", value: slot.mine.value });
    });
    return {
      set: (value) => {
        slot.mine = { value };
        say({ ...body, verb: "set", value });
      },
      clear: () => {
        slot.mine = undefined;
        say({ ...body, verb: "clear" });
      },
      peers: () => {
        // whoever reads once keeps being told, so the next read is current
        if (!slot.watching) watch(slot, body);
        return slot.peers;
      },
      subscribe: (listener) => {
        slot.listeners.add(listener);
        if (!slot.watching) watch(slot, body);
        return () => void slot.listeners.delete(listener);
      },
    };
  };

  return (partition) => {
    const kept = held.get(partition);
    if (kept !== undefined) return kept;
    // SAFETY: one entry per declared topic, each typed by the shape the schema gave it
    const made = Object.fromEntries(
      topics.map((topic) => [topic.name, topicAt(topic.name, partition)]),
    ) as Topics<PC>;
    held.set(partition, made);
    return made;
  };
}
