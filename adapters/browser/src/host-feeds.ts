/* oxlint-disable anti-slop/no-unknown-parameters -- the far side of a `postMessage`: what a feed emits is posted as it is, exactly as in host.ts */

import type { Unsubscribe } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";

import type { HostMesh, ServeOptions } from "./host.js";
import type { MeshInspector } from "./inspect.js";
import type { Topic } from "./protocol.js";

import { deviceFeed } from "./device.js";
import { accessFeed, uncaughtFeed } from "./host-calls.js";
import { groupFeed } from "./host-group.js";
import { recoveryFeed } from "./recovery-reading.js";

/** A feed this host cannot supply: subscribed, counted and silent, so nothing else has to branch. */
const nothing: Unsubscribe = () => undefined;

export interface FeedSource extends Pick<ServeOptions, "access" | "members"> {
  readonly mesh: HostMesh;
  readonly inspector: MeshInspector | undefined;
}

/**
 * What moves a query that says where its rows' writes got to: a device acknowledged one, or
 * something was heard of one of this device's own, which touches no row.
 */
const ackFeed = (
  { engine, operations }: FeedSource["mesh"],
  emit: (peer: PeerId) => void,
): Unsubscribe => {
  const offAcks = engine.onAcknowledge(emit);
  const offHeard = operations?.onChange(() => emit(engine.peerId));
  return () => {
    offAcks();
    offHeard?.();
  };
};

/** A feed of the mesh itself, by its topic. */
const meshFeed = (
  { mesh, inspector }: FeedSource,
  topic: Exclude<Topic, "access" | "recovery" | "uncaught" | "group">,
  emit: (payload: unknown) => void,
): Unsubscribe => {
  if (topic === "fold") return mesh.engine.onFoldBatch(emit);
  if (topic === "ack") return ackFeed(mesh, emit);
  if (topic === "grant") return mesh.grants.onRegistered(() => emit(null));
  if (topic === "writes") return mesh.operations?.onChange(() => emit(null)) ?? nothing;
  if (topic === "inspect") return inspector?.watch(emit) ?? nothing;
  // pushed rather than asked: a handler reads `principal` synchronously, and a port cannot answer
  // synchronously — so every window is told, and the device's session is the only one there is
  if (topic === "auth") return mesh.auth.subscribe(() => emit(mesh.auth.principal() ?? null));
  // the device's facts, whole, on any of the feeds that move one of them; and each link event
  if (topic === "device" || topic === "links") return deviceFeed(mesh, topic, emit);
  return inspector?.onForced(emit) ?? nothing;
};

/**
 * The one mesh subscription behind a {@link Topic}, however many tabs asked for it.
 *
 * Opening is the acquisition as well as the wiring, which is what the last two arms are for: the
 * inspector's feeds are the only ones whose *cost* is paid on subscribe — the origin's
 * `DevtoolsSource` takes several engine hooks and one telemetry listener — so they are opened
 * here and released by the same refcount that releases `fold`.
 */
export const openFeed = (
  source: FeedSource,
  topic: Topic,
  emit: (payload: unknown) => void,
): Unsubscribe => {
  // the feeds that are the device's own and not the mesh's: its access, what is stuck, its group
  if (topic === "access") return accessFeed(source.access, emit);
  if (topic === "recovery") return recoveryFeed(source.members?.mesh, emit);
  if (topic === "group") return groupFeed(source.members?.group, emit);
  if (topic === "uncaught") return uncaughtFeed(source.mesh, source.access, emit);
  return meshFeed(source, topic, emit);
};
