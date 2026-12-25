/* oxlint-disable anti-slop/no-unknown-parameters -- the far side of a `postMessage`: every argument arrives as `unknown` and the verb is the parse, exactly as in protocol.ts */

import type { Mesh, RecoveryView } from "@syncmesh/client";

import { serializeTagged } from "@syncmesh/result";

import type { MemberAnswer } from "./protocol.js";

import { resultWire } from "./member-protocol.js";

type Plan = NonNullable<ReturnType<RecoveryView["explain"]>>;

/**
 * What is stuck on the device, whole, as the host pushes it to every tab that watches: each
 * stuck event with what would move it, and where the device is below a floor or missing a run.
 */
export interface RecoveryReading {
  readonly plans: readonly Plan[];
  readonly belowFloor: ReturnType<RecoveryView["belowFloor"]>;
  readonly torn: ReturnType<RecoveryView["torn"]>;
}

export const recoveryReading = (view: RecoveryView): RecoveryReading => ({
  plans: view.list().flatMap((issue) => view.explain(issue.event) ?? []),
  belowFloor: view.belowFloor(),
  torn: view.torn(),
});

/** The device's recovery as a host reads it: the view, and the status that moves when it does. */
export type RecoverySource = Pick<Mesh, "recovery" | "status">;

/** Re-sends the reading whenever something that could change it moves. */
export const recoveryFeed = (
  mesh: RecoverySource | undefined,
  emit: (payload: unknown) => void,
): (() => void) => {
  if (mesh === undefined) return () => undefined;
  const tell = (): void => emit(recoveryReading(mesh.recovery));
  const offs = [
    mesh.status.subscribe(tell),
    mesh.recovery.onBelowFloor(tell),
    mesh.recovery.onTorn(tell),
  ];
  return () => {
    for (const off of offs) off();
  };
};

/** One ask of the device's recovery, by the verb a tab sent. */
export const answerRecovery = async (
  view: RecoveryView,
  verb: string,
  args: readonly unknown[],
): Promise<MemberAnswer> => {
  // SAFETY: each argument is what the tab's own typed `client.recovery` method took before it was posted
  const [first] = args as [never];
  if (verb === "export") return view.export(first) ?? null;
  if (verb === "acceptState") {
    // SAFETY: the tab forwards the device and optional position map by structured clone.
    return view.acceptState(...(args as Parameters<RecoveryView["acceptState"]>));
  }
  if (verb === "acceptTorn") return view.acceptTorn(first);
  if (verb === "run") return resultWire(await view.run());
  if (verb === "rebuild") return resultWire(await view.rebuild(first));
  if (verb === "stranded")
    // a stranded run is a tagged value, which would cross as a bare `Error`
    return resultWire((await view.stranded()).map((runs) => runs.map(serializeTagged)));
  return recoveryReading(view);
};
