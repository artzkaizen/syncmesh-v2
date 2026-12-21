/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- the tab's end of a `postMessage`: an answer arrives as `unknown` and a serialized tagged error has no shape until the class that declared it revives */

import type { FileRef, Files, Recovery } from "@syncmesh/procedures/device";
import type { Result as ResultType } from "@syncmesh/result";

import { NoSuchCapability } from "@syncmesh/client";
import {
  AdapterMissing,
  BlobUnavailable,
  FlushRefused,
  HandleInvalidated,
  NotADocColumn,
  UpdateRejected,
  UpdateTooLarge,
} from "@syncmesh/docs";
import { StrandedWrites } from "@syncmesh/engine";
import { readSource } from "@syncmesh/procedures/device";
import { ForeignTagged, Result, createTaggedCatalog } from "@syncmesh/result";
import {
  BlobCorrupt,
  BlobNotFound,
  BlobNotGranted,
  BlobQuotaExceeded,
  BlobTimeout,
} from "@syncmesh/storage";

import type { MemberBody, ResultWire } from "./member-protocol.js";
import type { RecoveryReading } from "./recovery-reading.js";
import type { MeshWire } from "./wire.js";

import { reviveResult } from "./member-protocol.js";
import { failures } from "./protocol.js";

/** The failures of files, documents and recovery, revived on the tab as the classes they were. */
const memberFailures = createTaggedCatalog([
  BlobCorrupt,
  BlobNotFound,
  BlobTimeout,
  BlobQuotaExceeded,
  BlobNotGranted,
  NoSuchCapability,
  AdapterMissing,
  NotADocColumn,
  UpdateRejected,
  UpdateTooLarge,
  FlushRefused,
  HandleInvalidated,
  BlobUnavailable,
  StrandedWrites,
]);

/** An error as the host sent it, back as what it was: the declared class, or its sentence. */
export const reviveFailure = (wire: Record<string, unknown>): Error => {
  if (wire["_tag"] === "Error") return new Error(String(wire["message"]));
  const own = memberFailures.revive(wire);
  const revived = own instanceof ForeignTagged ? (failures.revive(wire) ?? own) : own;
  return revived ?? new Error("the device refused without saying why");
};

const asError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause));

/** One ask whose answer is a `Result` on the host: the same `Result` here, or why it never arrived. */
export const askResult = async <T>(
  wire: Pick<MeshWire, "ask">,
  body: MemberBody,
): Promise<ResultType<T, Error>> => {
  const answered = await Result.tryPromise({
    try: () => wire.ask<ResultWire>(body),
    catch: asError,
  });
  return answered.andThen((sent) => reviveResult<T>(sent, reviveFailure));
};

/** `client.files` in a tab: the bytes are kept and fetched by the device that holds the copy. */
export const remoteFiles = (wire: Pick<MeshWire, "ask">): Files => ({
  put: async (source) => {
    // a `File` does not cross to the device as itself: its bytes do, and what it said stays here
    const read = await Result.tryPromise({ try: () => readSource(source), catch: asError });
    if (read.isErr()) return Result.err(read.error);
    const { bytes, said } = read.value;
    const kept = await askResult<FileRef>(wire, { kind: "file", verb: "put", bytes });
    return kept.map((ref) => ({ ...ref, ...said }));
  },
  get: (ref) => askResult(wire, { kind: "file", verb: "get", hash: ref.hash }),
  keep: (ref) =>
    void wire.ask({ kind: "file", verb: "keep", hash: ref.hash }).catch(() => undefined),
  release: (ref) =>
    void wire.ask({ kind: "file", verb: "release", hash: ref.hash }).catch(() => undefined),
});

const NOTHING: RecoveryReading = { plans: [], belowFloor: [], torn: [] };

/**
 * `client.recovery` in a tab. What is stuck is pushed by the device and read from the last
 * reading, so `list`, `explain`, `belowFloor` and `torn` answer at once; they are empty until the
 * first reading lands, and both listeners are told when one does.
 */
export function remoteRecovery(
  wire: Pick<MeshWire, "ask" | "listen">,
  onLinked?: (listener: () => void) => () => void,
): Recovery {
  let reading = NOTHING;
  let issues = reading.plans.map((plan) => plan.issue);
  const listeners = new Set<() => void>();
  let watching = false;

  const accept = (payload: unknown): void => {
    // SAFETY: the host answers `reading` and posts the `recovery` topic with its own `recoveryReading`
    reading = payload as RecoveryReading;
    issues = reading.plans.map((plan) => plan.issue);
    for (const listener of listeners) listener();
  };
  const read = (): void =>
    void wire
      .ask<RecoveryReading>({ kind: "recovery", verb: "reading", args: [] })
      .then(accept)
      .catch(() => undefined);
  /** Starts following the device's reading, the first time anything here is read. */
  const watch = (): void => {
    if (watching) return;
    watching = true;
    wire.listen("recovery", accept);
    read();
    onLinked?.(read);
  };
  const subscribe = (listener: () => void): (() => void) => {
    watch();
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  /** One ask the device answers plainly; what is stuck is read again after it. */
  const act = async <T>(verb: "export" | "acceptState" | "acceptTorn", ...args: unknown[]) => {
    const answered = await wire.ask<T>({ kind: "recovery", verb, args });
    read();
    return answered;
  };
  const tried = async <T>(verb: "run" | "rebuild" | "stranded", arg?: unknown) => {
    const answered = await askResult<T>(wire, { kind: "recovery", verb, args: [arg ?? null] });
    read();
    return answered;
  };

  return {
    list: () => {
      watch();
      return issues;
    },
    explain: (event) => {
      watch();
      return reading.plans.find((plan) => plan.issue.event === event);
    },
    export: async (event) => (await act<Uint8Array | null>("export", event)) ?? undefined,
    stranded: async () => {
      const runs = await tried<Record<string, unknown>[]>("stranded");
      // SAFETY: the device answers with its own stranded runs, each revived as the class it was
      return runs.map((each) =>
        each.map((run) => memberFailures.revive(run) as StrandedWrites),
      ) as Awaited<ReturnType<Recovery["stranded"]>>;
    },
    run: () => {
      // SAFETY: the device answers with what its own `recovery.run()` returned
      return tried("run") as ReturnType<Recovery["run"]>;
    },
    belowFloor: () => {
      watch();
      return reading.belowFloor;
    },
    onBelowFloor: subscribe,
    acceptState: (...args) => act("acceptState", ...args),
    torn: () => {
      watch();
      return reading.torn;
    },
    onTorn: subscribe,
    acceptTorn: (run) => act("acceptTorn", run),
    rebuild: (options) => {
      // SAFETY: the device answers with what its own `recovery.rebuild()` returned
      return tried("rebuild", options) as ReturnType<Recovery["rebuild"]>;
    },
  };
}
