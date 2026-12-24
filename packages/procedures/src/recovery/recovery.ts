import type { Mesh } from "@syncmesh/client";
import type { Logger } from "@syncmesh/engine";
import type { PartitionKey, PeerId } from "@syncmesh/kernel";
import type { SqlDriver } from "@syncmesh/storage";

import { TaggedError } from "@syncmesh/result";
import { skipSequences } from "@syncmesh/storage";
import { Temporal, durationMs } from "@syncmesh/temporal";

import type { DeviceMemory } from "../install-memory.js";

import { openMemory } from "../install-memory.js";
import { organizationIn } from "./organization.js";
import { openUnsettled, type OpenUnsettled } from "./unsettled.js";

/**
 * The call is about an organization whose data is coming back from its devices after a restore.
 * It is to be made again once that is over.
 */
export class Recovering extends TaggedError("Recovering")<{
  readonly organization: string;
  message: string;
}> {}

/** One organization the server listens to first, and answers later. */
export interface RecoveringOrganization {
  readonly organization: string;
  readonly devices: { readonly back: number; readonly of: number };
  /** When it is released whatever has come back; absent for one an operator paused. */
  readonly releases: Temporal.Instant | undefined;
}

/** What an operator says of organizations: one by its id, or every one. */
export interface RecoveryControls {
  readonly release: (organization?: string) => Promise<void>;
  readonly pause: (organization?: string) => Promise<void>;
  readonly resume: (organization?: string) => Promise<void>;
}

export interface Recovery extends RecoveryControls {
  /** Whether the server only listens to the organization a partition is in, for now. */
  readonly listening: (partition: string | undefined) => boolean;
  readonly status: () => readonly RecoveringOrganization[];
  /** What a restore left that a person has to settle. */
  readonly unsettled: OpenUnsettled;
  /** Calls `listener` whenever an organization is released, paused or resumed. */
  readonly onMoved: (listener: () => void) => () => void;
  readonly close: () => void;
}

const KEPT = "server.recovery";
const EVERY = "*";
/** The longest an organization waits for devices that may never come back. */
const LONGEST = Temporal.Duration.from({ hours: 24 });
const LOOK_EVERY = Temporal.Duration.from({ seconds: 5 });

interface KeptRecovery {
  /** When the restored server started; absent on one that is not recovering. */
  readonly since?: number;
  readonly backup?: number;
  readonly released: readonly string[];
  readonly paused: readonly string[];
}

const NOTHING: KeptRecovery = { released: [], paused: [] };

export interface RecoveryDeps {
  readonly mesh: Pick<Mesh, "engine" | "grants">;
  readonly memory: DeviceMemory;
  readonly now: () => Temporal.Instant;
  readonly log: Logger;
  /** The time of the backup the database went back to, on the first start since. */
  readonly restored: Temporal.Instant | undefined;
}

/**
 * Has a restored server listen before it speaks (plan/api-redesign.md, 15.2): an organization is
 * recovering until every device it knew at the backup has come back, for a day at most, or until
 * an operator says so. Meanwhile it takes everything its devices send, signs no new access
 * there, runs no watcher and answers no call about it.
 */
export async function openRecovery(deps: RecoveryDeps): Promise<Recovery> {
  const { mesh, memory, now, log } = deps;
  const listeners = new Set<() => void>();
  const read = (await memory.read(KEPT)).unwrap();
  // SAFETY: only `keep` below writes this value, in this form
  let kept = read === undefined || read === "" ? NOTHING : (JSON.parse(read) as KeptRecovery);
  const keep = async (next: KeptRecovery): Promise<void> => {
    kept = next;
    (await memory.keep(KEPT, JSON.stringify(next))).unwrap();
    for (const listener of listeners) listener();
  };
  if (deps.restored !== undefined)
    await keep({
      since: now().epochMilliseconds,
      backup: deps.restored.epochMilliseconds,
      released: [],
      paused: kept.paused,
    });

  /** The devices each organization had when the backup was made, by the access it held then. */
  const known = new Map<string, Set<PeerId>>();
  if (kept.backup !== undefined)
    for (const grant of mesh.grants.all()) {
      if (grant.device === mesh.engine.peerId) continue;
      if (grant.expiresAt.epochMilliseconds < kept.backup) continue;
      for (const partition of grant.partitions) {
        const at = organizationIn(partition);
        known.set(at, (known.get(at) ?? new Set()).add(grant.device));
      }
    }
  const ends = (): number | undefined =>
    kept.since === undefined ? undefined : kept.since + durationMs(LONGEST);
  const recovering = (organization: string): boolean => {
    const until = ends();
    if (until === undefined || now().epochMilliseconds >= until) return false;
    return !kept.released.includes(organization) && !kept.released.includes(EVERY);
  };
  const paused = (organization: string): boolean =>
    kept.paused.includes(organization) || kept.paused.includes(EVERY);

  /** The devices of an organization that have spoken since the server started again. */
  const back = (organization: string): number => {
    const acks = mesh.engine.acksAt();
    const since = kept.since ?? 0;
    return [...(known.get(organization) ?? [])].filter(
      (device) => (acks.get(device)?.at.epochMilliseconds ?? 0) >= since,
    ).length;
  };
  /** Releases each organization whose devices are all back, and all of them once a day has passed. */
  const look = async (): Promise<void> => {
    const until = ends();
    if (until === undefined) return;
    if (now().epochMilliseconds >= until) return keep({ released: [], paused: kept.paused });
    const whole = [...known].flatMap(([organization, devices]) =>
      recovering(organization) && back(organization) === devices.size ? [organization] : [],
    );
    if (whole.length === 0) return;
    for (const organization of whole)
      log.info("storage.notice", "every device of an organization is back after a restore", {
        fields: { organization },
      });
    await keep({ ...kept, released: [...kept.released, ...whole] });
  };
  const unsettled = await openUnsettled({
    mesh,
    memory,
    log,
    now,
    backup: () => (kept.since === undefined ? undefined : kept.backup),
    since: () => kept.since,
    told: () => {
      for (const listener of listeners) listener();
    },
  });
  const timer = setInterval(
    () =>
      void look().catch((cause: unknown) =>
        log.warn("storage.notice", "a recovering organization could not be released", { cause }),
      ),
    durationMs(LOOK_EVERY),
  );

  return {
    unsettled,
    listening: (partition) => {
      if (partition === undefined) return false;
      const organization = organizationIn(partition);
      return paused(organization) || recovering(organization);
    },
    status: () => {
      const until = ends();
      const waiting = [...known.keys()].filter(recovering);
      const stopped = kept.paused.filter((each) => !waiting.includes(each));
      return [
        ...waiting.map((organization) => ({
          organization,
          devices: { back: back(organization), of: known.get(organization)?.size ?? 0 },
          releases: until === undefined ? undefined : Temporal.Instant.fromEpochMilliseconds(until),
        })),
        ...stopped.map((organization) => ({
          organization,
          devices: { back: 0, of: 0 },
          releases: undefined,
        })),
      ];
    },
    release: (organization = EVERY) =>
      keep({ ...kept, released: [...new Set([...kept.released, organization])] }),
    pause: (organization = EVERY) =>
      keep({ ...kept, paused: [...new Set([...kept.paused, organization])] }),
    resume: (organization) =>
      keep({
        ...kept,
        paused:
          organization === undefined ? [] : kept.paused.filter((each) => each !== organization),
      }),
    onMoved: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    close: () => {
      clearInterval(timer);
      unsettled.close();
    },
  };
}

/** Whether any partition some access names is one the server only listens to for now. */
export const anyListening = (
  recovery: Pick<Recovery, "listening"> | undefined,
  partitions: readonly (PartitionKey | string)[],
): boolean => recovery !== undefined && partitions.some((each) => recovery.listening(each));

/** {@link openRecovery} over the server's own database; nothing for a server that has none. */
export const startRecovery = async (
  storage: { readonly driver?: SqlDriver; readonly oneCopy?: boolean } | undefined,
  deps: Omit<RecoveryDeps, "memory"> & { readonly mesh: Pick<Mesh, "schema"> },
): Promise<Recovery | undefined> => {
  const driver = storage?.oneCopy === true ? storage.driver : undefined;
  if (driver === undefined) return undefined;
  if (deps.restored !== undefined)
    await skipSequences(
      driver,
      deps.mesh.schema.entries.map(({ table }) => table.relation ?? String(table.name)),
    );
  return openRecovery({ ...deps, memory: openMemory(driver) });
};
