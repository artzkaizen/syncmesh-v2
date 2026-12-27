import type { Mesh, Trust } from "@syncmesh/client";
import type { SqlDriver } from "@syncmesh/storage";
import type { SignedRecord } from "@syncmesh/wire";

import { Temporal, backoff, durationMs } from "@syncmesh/temporal";

import type { KeeperDeps } from "./access.js";
import type { AccessDesk, AccessKeeper, AccessReading } from "./access.js";
import type { ActiveKeep, KeptActive } from "./active.js";
import type { Carrier } from "./carrier.js";
import type { DeviceKey } from "./proving.js";

import { openMemory } from "../install-memory.js";
import { readKeys, readServer } from "./access-answer.js";
import { keepAccess } from "./access.js";
import { memoryKeep, parseKept } from "./active.js";
import {
  type Believed,
  type WrittenBelieved,
  believedTrust,
  firstBelieved,
  hearKeys,
  readBelieved,
  readRecords,
  rememberBelieved,
  writeBelieved,
} from "./believed.js";
import { heldGroup } from "./group-record.js";

/** Runs something later; answers what cancels it. */
export type Schedule = (run: () => void, after: Temporal.Duration) => () => void;

export interface EnrollingDeps {
  readonly carrier: Carrier;
  /** This device's own database: where it records which key its server signs with. */
  readonly driver?: SqlDriver | undefined;
  readonly kinds: KeeperDeps["kinds"];
  readonly clock?: (() => Temporal.Instant) | undefined;
  readonly schedule?: Schedule | undefined;
  /** Whose copy this is, on a device that keeps one per person: their id, or `null` for nobody's. */
  readonly owner?: string | null | undefined;
  /** What this device believes of its server's keys in another person's copy: this one records it too. */
  readonly server?: WrittenBelieved | undefined;
  /** This copy was opened because somebody signed out: nobody is signed in on it as it opens. */
  readonly signedOut?: boolean | undefined;
}

const ACTIVE = "active";
/** Which of the server's keys this device last forgot answers for. */
const RESTORED = "server.restored";
const RETRY = {
  first: Temporal.Duration.from({ seconds: 1 }),
  most: Temporal.Duration.from({ minutes: 1 }),
};
const UNASKED: AccessReading = { state: "unasked" };
const UNREAD =
  "this device cannot read which key it recorded as its server's, so it believes none: its copy opens once its own database can be read";
const UNRECORDED =
  "this device could not record which key its server signs with, so it does not open under one it would not know again";
const NEVER_REACHED =
  "This device has never reached its server, and its copy cannot open until it has once: the server says which key it signs with. It is asking again.";

const timer: Schedule = (run, after) => {
  const pending = setTimeout(run, durationMs(after));
  return () => clearTimeout(pending);
};

/**
 * One device's enrolment, from before its copy opens: which key it believes, then the keeper of
 * its access once there is a mesh to keep it on.
 */
export function enrolling(deps: EnrollingDeps) {
  const { carrier } = deps;
  const schedule = deps.schedule ?? timer;
  const memory = openMemory(deps.driver);
  const remembered = rememberBelieved(memory);
  const listeners = new Set<() => void>();
  let keeper: AccessKeeper | undefined;
  let stopped = false;
  /** Ends a wait between two tries, when the client is closed in the middle of one. */
  let release = (): void => undefined;
  let resolveKept = (_keeper: AccessKeeper): void => undefined;
  const kept = new Promise<AccessKeeper>((resolve) => (resolveKept = resolve));

  /**
   * The key this device's server signs with: the one it recorded when it first reached that
   * server, asked for until answered on a device that never has.
   */
  /**
   * Records the key this device believes. One it could not record it does not open under: the
   * next start would believe whichever key answered then.
   */
  const record = async (believed: Believed): Promise<Believed> => {
    const kept = await remembered.keep(believed);
    if (kept.isErr()) throw new Error(UNRECORDED, { cause: kept.error });
    return believed;
  };

  const learn = async (): Promise<Believed> => {
    const kept = await remembered.read();
    // unread is not "never recorded": asking again here would believe whichever key answers
    if (kept.isErr()) throw new Error(UNREAD, { cause: kept.error });
    if (kept.value !== undefined) return kept.value;
    const group = await heldGroup(memory);
    if (group !== undefined)
      throw new Error(
        `This device's copy is the one of ${group}, a group with no server, and opening it for a server would mix the two. Give the client with a \`url\` a \`name\` or a \`storage\` of its own: the group's rows go over with \`client.access.export\` and \`server.importGroup\`.`,
      );
    if (deps.server !== undefined) return record(readBelieved(deps.server));
    for (let failures = 1; !stopped; failures += 1) {
      const answered = await carrier.ask({});
      const named = answered.isOk() ? readServer(answered.value) : undefined;
      if (named !== undefined) return record(firstBelieved(named, readKeys(answered.unwrap())));
      // said, and to whoever watches the status: this is why the copy is not open yet
      unanswered = true;
      for (const listener of listeners) listener();
      await new Promise<void>((resolve) => {
        const cancel = schedule(resolve, backoff(RETRY, failures));
        release = () => {
          cancel();
          resolve();
        };
      });
    }
    throw new Error("the client was closed before it reached its server");
  };

  /** Forgets, once, what the server accepted after the backup it went back to: it may lack those writes. */
  const forgetRestored = async ({ restored, serverAt }: Believed): Promise<void> => {
    if (restored === undefined || deps.driver === undefined) return;
    if ((await memory.read(RESTORED)).unwrapOr(undefined) === String(serverAt)) return;
    const { forgetAccepted } = await import("@syncmesh/storage");
    await forgetAccepted(deps.driver, restored);
    await memory.keep(RESTORED, String(serverAt));
  };
  let believed: Believed | undefined;
  /** Told that this device believes other keys now, and has to open its copy again under them. */
  let moved = (): void => undefined;
  /** Takes in what somebody handed on about the server's keys; whether it says something new. */
  const hear = async (records: readonly SignedRecord[]): Promise<boolean> => {
    const next = believed && hearKeys(believed, records);
    if (next === undefined) return false;
    believed = await record(next);
    moved();
    return true;
  };
  /** The server was asked which key it signs with, and has not answered. */
  let unanswered = false;
  const inner = memoryKeep();
  const desk: AccessDesk = {
    get: () => ({
      ...(keeper?.get() ?? { ...UNASKED, ...(believed && { server: believed.server }) }),
      // what another person's copy on this device opens with, with no server in reach
      ...(believed !== undefined && { keys: writeBelieved(believed) }),
    }),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    // before the copy is open there is no keeper to wait on: the server is asked again now, where
    // it has never answered, and a call made meanwhile does not wait for an answer that may not come
    refresh: async () => {
      if (keeper === undefined) return release();
      await keeper.refresh();
    },
    work: async (active) => (await kept).work(active),
    hold: async (partition, held) => keeper?.hold(partition, held),
    signOut: async () => keeper?.signOut(),
    acceptKeys: async () => keeper?.acceptKeys(),
  };

  return {
    desk,
    /** Why the copy is not open yet, where that is this device waiting on its server. */
    waitingOn: (): string | undefined =>
      unanswered && believed === undefined ? NEVER_REACHED : undefined,
    /** Resolves once the open copy acts as whoever this device already held access for. */
    acting: async (): Promise<void> => (await kept).restored,
    /** The trust this device's copy opens with: its server signs access and writes the corrections. */
    believed: async (): Promise<{ readonly trust: Trust }> => {
      believed = await learn();
      await forgetRestored(believed);
      return {
        trust: believedTrust(believed, (records) => {
          void hear(records).catch(() => undefined);
        }),
      };
    },
    /** Starts keeping this device's access, on the mesh its copy opened as. */
    keep: (mesh: Pick<Mesh, "grants" | "auth" | "transports" | "engine">, key: DeviceKey): void => {
      if (believed === undefined || stopped) return;
      keeper = keepAccess({
        mesh,
        carrier,
        key,
        server: believed.server,
        keys: {
          held: () => (believed === undefined ? undefined : writeBelieved(believed)),
          hear: (told) => hear(readRecords(told)),
          accept: async (named, told) => {
            believed = await record(firstBelieved(named, told));
          },
          onMoved: (listener) => void (moved = listener),
        },
        kinds: deps.kinds,
        clock: deps.clock ?? (() => Temporal.Now.instant()),
        schedule,
        memory,
        owner: deps.owner,
        signedOut: deps.signedOut,
      });
      keeper.subscribe(() => {
        for (const listener of listeners) listener();
      });
      for (const listener of listeners) listener();
      resolveKept(keeper);
    },
    /** The active partitions of a device with no tab: kept beside its key, across restarts. */
    kept: {
      read: inner.read,
      write: (next) => {
        inner.write(next);
        // where a tab last worked is a convenience: unkept, the next start begins where sign-in says
        void memory.keep(ACTIVE, JSON.stringify(next ?? null)).then(() => undefined);
      },
    } satisfies ActiveKeep,
    restored: memory.read(ACTIVE).then(
      (kept): KeptActive | undefined => parseKept(kept.unwrapOr(undefined)),
      () => undefined,
    ),
    stop: (): void => {
      stopped = true;
      release();
      keeper?.stop();
    },
  };
}
