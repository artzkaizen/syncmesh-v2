import type { ForcedMedium, MeshHealth, MeshStatus } from "@syncmesh/client";
import type { LinkEvent, Transport, TransportCondition, TransportKind } from "@syncmesh/transport";
import type { Accessor } from "solid-js";

import { fromExternal } from "./external.js";

/** The slice of a client this reads — `$status`, and `$transports` for what each medium reaches. */
export interface StatusSource {
  readonly $status: {
    readonly get: () => MeshStatus;
    readonly subscribe: (listener: () => void) => () => void;
  };
  readonly $transports: {
    readonly list: () => readonly Transport[];
    readonly onLinkEvent: (listener: (event: LinkEvent) => void) => () => void;
    readonly forced: () => readonly ForcedMedium[];
  };
}

/** One medium, as a settings screen renders it: what it is, how it is, and who it reaches. */
export interface Source {
  readonly kind: TransportKind;
  /** `ok`, or a word a person can act on — `radio-off`, `no-permission-central`, `backgrounded`. */
  readonly condition: TransportCondition;
  /** Distinct peers with a proven link; `undefined` for a medium that cannot count them (a relay socket). */
  readonly reaches: number | undefined;
  /** Somebody put this medium in its condition by hand — the difference between a bug and a switch. */
  readonly forced: boolean;
}

export interface Reading {
  /** Worst first: `blocked-recovery`, `offline`, `catching-up`, `local-ready`. */
  readonly health: MeshHealth;
  /** Keyed by the transport's own name — `ble({ id: "nearby" })` is `nearby` — not by medium. */
  readonly sources: ReadonlyMap<string, Source>;
}

const sameSource = (a: Source, b: Source): boolean =>
  a.kind === b.kind &&
  a.condition === b.condition &&
  a.reaches === b.reaches &&
  a.forced === b.forced;

const same = (a: Reading, b: Reading): boolean => {
  if (a.health !== b.health || a.sources.size !== b.sources.size) return false;
  for (const [name, source] of a.sources) {
    const other = b.sources.get(name);
    if (other === undefined || !sameSource(source, other)) return false;
  }
  return true;
};

const read = (client: StatusSource): Reading => {
  const status = client.$status.get();
  const media = client.$transports.list();
  const held = new Set(client.$transports.forced().map((one) => one.name));
  const sources = new Map<string, Source>();
  for (const [name, source] of status.sources) {
    const medium = media.find((one) => one.name === name);
    sources.set(name, {
      condition: source.condition,
      forced: held.has(name),
      kind: source.kind,
      reaches: medium?.reaches?.().size,
    });
  }
  return { health: status.health, sources };
};

/**
 * How the mesh is doing, per medium — the reading a header badge and a "why is nothing syncing"
 * panel draw from. Moves when a source changes state or a link is proven or lost, and not
 * otherwise: the reading keeps its identity until a field differs.
 *
 * ```tsx
 * const status = mesh.createStatus();
 * <Show when={status().sources.get("nearby")?.condition === "radio-off"}>Bluetooth is off.</Show>
 * ```
 */
export function createStatus(client: StatusSource): Accessor<Reading> {
  return fromExternal(
    (notify) => {
      const offStatus = client.$status.subscribe(notify);
      // a link proven or closed moves `reaches` without moving any source's condition
      const offLinks = client.$transports.onLinkEvent(notify);
      return () => {
        offStatus();
        offLinks();
      };
    },
    () => read(client),
    same,
  );
}
