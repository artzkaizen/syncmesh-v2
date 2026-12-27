import type { Mesh, SessionProvider } from "@syncmesh/client";
import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";

import { MB } from "@syncmesh/schema";

import type { ClientOptions as MeshClientOptions } from "../options.js";
import type { Router } from "../procedures.js";
import type { Joining } from "./joining.js";
import type { ClientOptions, InterimWiring } from "./options.js";

import { openMesh } from "../client.js";
import { asError } from "../errors.js";
import { named } from "../options.js";

/**
 * How many of its last writes a device can take back with `client.writes.undo`. The engine keeps
 * none unless told to; no option of section 5.5 says how many, so a client keeps this many.
 */
const UNDO_DEPTH = 32;
/** The most rows one write of a device may carry: what the server judges in one go beside everybody else's. */
const MOST_ROWS = 1000;

/** The mesh's own options, assembled field by field from what an app and its wiring said. */
export const meshOptions = <R extends Router, C extends ColumnsMap, PC extends PresenceMap>(
  options: ClientOptions<R, C, PC>,
  handed: Omit<
    InterimWiring<R, C, PC>,
    "session" | "server" | "carrier" | "schedule" | "keep" | "refusal" | "copy" | "fileStore"
  >,
  session: SessionProvider | undefined,
) => {
  const given = {
    schema: options.schema,
    undoDepth: UNDO_DEPTH,
    writeLimit: { rows: MOST_ROWS, bytes: options.limits?.write ?? MB },
    ...handed,
  };
  if (options.storage !== undefined) Object.assign(given, { storage: options.storage });
  if (options.documents !== undefined) Object.assign(given, { documents: options.documents });
  if (options.log !== undefined) Object.assign(given, { log: options.log });
  if (options.clock !== undefined) Object.assign(given, { now: options.clock });
  if (session !== undefined) Object.assign(given, { auth: session });
  if (options["~ranking"] !== undefined)
    Object.assign(given, { mesh: { ranking: options["~ranking"] } });
  // SAFETY: the mesh's own options, each field from one of the two typed sources above
  return given as MeshClientOptions<Record<never, never>, C, PC>;
};

/** A device's copy as it opens: after it has learned which key its server signs with. */
export function openCopy<C extends ColumnsMap, PC extends PresenceMap>(
  given: MeshClientOptions<Record<never, never>, C, PC>,
  enrolment: Joining | undefined,
  refusal?: Error,
) {
  let device: { readonly $close: () => Promise<void> } | undefined;
  let mesh: Mesh<"sqlite", PC> | undefined;
  let refused: Error | undefined;
  let issuer: string | undefined;
  let closed = false;
  const opening = async (): Promise<Mesh<"sqlite", PC>> => {
    if (refusal !== undefined) throw refusal;
    // which key signs access is the server's to say, once, before this device's copy opens
    const trust = await enrolment?.believed();
    if (closed) throw new Error("the client was closed before its copy opened");
    // the device's key is settled here, so the keeper of its access can prove it is this device
    issuer = trust?.trust.issuer ?? given.trust?.issuer;
    const keyed = await named({ ...given, ...trust });
    const made = openMesh(keyed);
    device = made;
    await made.$ready;
    // SAFETY: the mesh was opened with this schema, whose presence map is `PC`
    const open = made.$mesh as Mesh<"sqlite", PC>;
    mesh = open;
    enrolment?.keep(open, keyed.identity);
    return open;
  };
  const opened = opening().catch((cause: unknown) => {
    refused = asError(cause);
    throw refused;
  });
  opened.catch(() => undefined);
  return {
    opened,
    current: () => mesh,
    /** The key that signs access here: what every device of this mesh has in common. */
    issuer: () => issuer,
    refused: () => refused,
    close: async (): Promise<void> => {
      closed = true;
      enrolment?.stop();
      await opened.catch(() => undefined);
      await device?.$close();
    },
  };
}
