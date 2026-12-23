import type { Mesh, SessionProvider } from "@syncmesh/client";
import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";

import { createLogger } from "@syncmesh/engine";
import { MB } from "@syncmesh/schema";

import type { ClientOptions as MeshClientOptions } from "../options.js";
import type { Router } from "../procedures.js";
import type { AccessDesk } from "./access.js";
import type { ActiveKeep } from "./active.js";
import type { ActiveMode } from "./api.js";
import type { HttpCarrierOptions } from "./carrier.js";
import type { ClientCore, SeatFacts } from "./client.js";
import type { GroupAccess } from "./group-types.js";
import type { InspectDoor } from "./inspect-door.js";
import type { Joining } from "./joining.js";
import type { Members } from "./members.js";
import type { Nearby } from "./nearby.js";
import type { ClientOptions, InterimWiring } from "./options.js";

import { createClient as openMesh } from "../client.js";
import { heedActs } from "../duties/heed.js";
import { asError } from "../errors.js";
import { openFiles } from "../files/open.js";
import { serverLink } from "../link.js";
import { watchMoves } from "../moves/watch.js";
import { named } from "../options.js";
import { tabKeep } from "./active.js";
import { assembleClient } from "./client.js";
import { NO_GROUP } from "./group-types.js";
import { bearer, createEnrolment, createGroup } from "./joining.js";
import {
  createPresence,
  deviceDocuments,
  deviceFiles,
  deviceRecovery,
  rememberFiles,
} from "./members.js";
import { openNearby } from "./nearby.js";
import { laterCaughtUp, watchCaughtUp } from "./settling.js";

export { bearer } from "./joining.js";
export type { ClientOptions, InterimWiring } from "./options.js";

/** The client `createClient` returns: the procedures, and the members of section 5.5. */
export interface Client<
  R extends Router,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
>
  extends ClientCore<R, M>, Members<PC> {
  /** With no server: starting a group, letting devices in, and who is in it. */
  readonly access: GroupAccess;
  /** The radios this device reaches others over, and asking its owner to allow them. */
  readonly nearby: Nearby;
  /** What `syncmesh/devtools` reads this device through. Not for application code. */
  readonly "~inspect": InspectDoor;
}

/** The client of a device that holds its own copy on this thread. */
export interface DeviceClient<
  R extends Router,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
> extends Client<R, PC, M> {
  /** Adapter surface. Not for application code. */
  readonly "~mesh": {
    readonly opened: Promise<Mesh<"sqlite", PC>>;
    /**
     * Resolves once the open copy acts as whoever this device already held access for: when a
     * host may begin to serve it, so no tab is first answered as nobody.
     */
    readonly acting: Promise<void>;
    /** The keeper of this device's access, for a host that serves its tabs; none on a device handed its session. */
    readonly access: AccessDesk | undefined;
  };
}

/**
 * How many of its last writes a device can take back with `client.writes.undo`. The engine keeps
 * none unless told to; no option of section 5.5 says how many, so a client keeps this many.
 */
const UNDO_DEPTH = 32;
/** The most rows one write of a device may carry: what the server judges in one go beside everybody else's. */
const MOST_ROWS = 1000;

/** The mesh's own options, assembled field by field from what an app and its wiring said. */
const meshOptions = <R extends Router, C extends ColumnsMap, PC extends PresenceMap>(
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
  // SAFETY: the mesh's own options, each field from one of the two typed sources above
  return given as MeshClientOptions<Record<never, never>, C, PC>;
};

/** A device's copy as it opens: after it has learned which key its server signs with. */
function openCopy<C extends ColumnsMap, PC extends PresenceMap>(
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

/** What carries a device's `.server()` calls to the server it was given; none where it was given none. */
const reaching = (url: string | undefined, headers: HttpCarrierOptions) =>
  url === undefined ? undefined : serverLink(url, headers);

/** Where a device's active partitions are kept: what it was handed, the tab's own, or beside its key. */
const keeping = (
  keep: ActiveKeep | undefined,
  url: string | undefined,
  enrolment: Joining | undefined,
) => ({
  keep: keep ?? tabKeep(url ?? "") ?? enrolment?.kept,
  restored: keep === undefined ? enrolment?.restored : undefined,
});

/**
 * A device's client, with whatever it still has to be handed. `createClient` is this with nothing
 * handed.
 */
export function openClient<
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
>(
  options: ClientOptions<R, C, PC> & { readonly active?: M },
  interim: InterimWiring<R, C, PC> = {},
): DeviceClient<R, PC, M> {
  const { session, server, link, windows, keep, refusal, ...rest } = interim;
  const { carrier: _carrier, schedule: _schedule, copy: _copy, ...more } = rest;
  const { radios: _radios, fileStore: _fileStore, ...handed } = more;
  const { url } = options;
  const headers = bearer(options.auth?.token);
  const group = createGroup(options, interim);
  const enrolment = group ?? createEnrolment(options, interim, headers);
  const copy = openCopy<C, PC>(meshOptions(options, handed, session), enrolment, refusal);
  const nearby = openNearby(options.nearby ?? false, interim.radios);
  const { opened } = copy;
  // whoever a radio reaches is of the same mesh: the key that signs access is what they share
  void opened
    .then((mesh) => {
      heedActs(mesh, createLogger(options.log));
      return nearby.join(mesh, copy.issuer());
    })
    .catch(() => undefined);
  const mesh = copy.current;
  const facts = (): SeatFacts | undefined => {
    const open = mesh();
    return open === undefined ? undefined : { ...open, moves: watchMoves(open) };
  };
  const self = () => {
    const open = mesh();
    return open === undefined ? undefined : { ...open, self: open.engine.peerId };
  };
  // which partitions the server has finished sending, read off the connection each one has
  const caught = laterCaughtUp(opened.then(watchCaughtUp));
  const kept = openFiles(opened, options, interim, headers);
  const files = deviceFiles(kept, options.schema.entries);
  const forget = rememberFiles(files.surface);
  const core = assembleClient<R, PC, M>({
    seat: {
      lazy: { current: self, ready: opened.then(() => undefined), schema: options.schema },
      facts,
      refused: copy.refused,
      waitingOn: () => enrolment?.waitingOn(),
      stalled: () => enrolment?.waitingOn(),
      close: async () => {
        // before the copy they are read from; one that never opened has none, and is not waited for
        await files.close();
        await copy.close();
      },
    },
    files: files.surface,
    caught: enrolment === undefined ? undefined : caught,
    log: options.log,
    // SAFETY: absent procedures leave `R` at its default, the empty router, which `{}` is
    procedures: options.procedures ?? ({} as R),
    link: link ?? reaching(refusal === undefined ? url : undefined, headers),
    windows,
    server: () => server,
    expectsServer: url !== undefined || server !== undefined,
    access: enrolment?.desk,
    ...keeping(keep, url, enrolment),
    explicit: options.active === "explicit",
    signOut: async () => (await opened).auth.signOut(),
  });
  const reached = opened.then(() => undefined);
  const acting = reached.then(() => enrolment?.acting());
  // a copy that never opens is said by `status`: unread here, it must not be an unhandled rejection
  acting.catch(() => undefined);
  return {
    ...core,
    close: () => {
      forget();
      nearby.close();
      return core.close();
    },
    access: group?.access ?? NO_GROUP,
    nearby: { status: nearby.status, request: nearby.request },
    presence: createPresence<PC>({
      topics: options.schema.presence,
      active: core.active,
      at: (partition) => mesh()?.presence(partition),
      whenReached: (listener) => {
        let waiting = true;
        void reached.then(
          () => {
            if (waiting) listener();
          },
          () => undefined,
        );
        return () => {
          waiting = false;
        };
      },
    }),
    files: files.surface,
    documents: deviceDocuments(opened),
    recovery: deviceRecovery(mesh, opened),
    // SAFETY: an inspector reads the names of topics and nothing else of what the app declared
    "~inspect": { here: opened as Promise<Mesh> },
    "~mesh": { opened, acting, access: enrolment?.desk },
  };
}

/**
 * This device's client: its own copy of the data, and the app's procedures over it. Returns at
 * once; reads and writes made before the copy is open wait for it.
 *
 * @example
 * export const client = createClient({ schema, procedures, url: "/sync" });
 * export const { api } = client;
 */
export const createClient = <
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
>(
  options: ClientOptions<R, C, PC> & { readonly active?: M },
): DeviceClient<R, PC, M> => openClient(options);
