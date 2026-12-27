import type { Topic } from "@syncmesh/client";
import type { CellValue } from "@syncmesh/kernel";

import type { MemberPush, PeerReading, PresenceBody } from "./member-protocol.js";
import type { MemberAnswer } from "./protocol.js";

import { MeshCallFailed } from "./protocol.js";

/** A topic of any shape, as the host reads one a tab named. */
type AnyTopic = Topic<Readonly<Record<string, CellValue>>>;

/** The device's presence, by partition: the topics the schema declared, whatever their shapes. */
export type ServedPresence = (partition: string) => object;

const reading = (topic: AnyTopic): readonly PeerReading[] =>
  topic.peers().map((peer) => ({
    peerId: peer.peerId,
    account: peer.account,
    value: peer.value,
    at: peer.at.epochNanoseconds,
  }));

/**
 * The device's presence as its tabs reach it. The device is one person at a topic however many
 * tabs it has, so a value set in any tab is the device's; it is cleared when the tab that set it
 * last goes away, so a closed tab does not stay on screen elsewhere.
 */
export function hostPresence<Owner>(
  presence: ServedPresence,
  send: (owner: Owner, push: MemberPush) => void,
) {
  const watches = new Map<string, { readonly off: () => void; readonly watchers: Set<Owner> }>();
  const setters = new Map<string, { readonly owner: Owner; readonly clear: () => void }>();

  const resolve = (body: PresenceBody): AnyTopic => {
    const topics = presence(body.partition);
    // SAFETY: read by the name a tab sent; a name the schema does not declare reads as `undefined`
    const topic = (topics as Readonly<Record<string, AnyTopic | undefined>>)[body.topic];
    if (topic === undefined)
      throw new MeshCallFailed({
        path: "presence",
        message: `the schema declares no presence topic "${body.topic}"`,
      });
    return topic;
  };

  const watch = (owner: Owner, key: string, topic: AnyTopic): void => {
    const held = watches.get(key);
    if (held !== undefined) return void held.watchers.add(owner);
    const watchers = new Set([owner]);
    const off = topic.subscribe(() => {
      const payload = reading(topic);
      for (const watcher of watchers)
        send(watcher, { kind: "member", member: "presence", key, payload });
    });
    watches.set(key, { off, watchers });
  };

  const unwatch = (owner: Owner, key: string): void => {
    const held = watches.get(key);
    if (held === undefined || !held.watchers.delete(owner) || held.watchers.size > 0) return;
    held.off();
    watches.delete(key);
  };

  return {
    answer: (owner: Owner, body: PresenceBody): MemberAnswer => {
      const key = `${body.topic} ${body.partition}`;
      const topic = resolve(body);
      if (body.verb === "set") {
        // SAFETY: the value a tab's own typed `set` took; the topic checks it against its shape
        topic.set(body.value as Readonly<Record<string, CellValue>>);
        setters.set(key, { owner, clear: topic.clear });
        return null;
      }
      if (body.verb === "clear") {
        topic.clear();
        setters.delete(key);
        return null;
      }
      if (body.verb === "unwatch") {
        unwatch(owner, key);
        return null;
      }
      watch(owner, key, topic);
      return reading(topic);
    },
    leave: (owner: Owner): void => {
      for (const key of Array.from(watches.keys())) unwatch(owner, key);
      for (const [key, setter] of Array.from(setters)) {
        if (setter.owner !== owner) continue;
        setter.clear();
        setters.delete(key);
      }
    },
  };
}
