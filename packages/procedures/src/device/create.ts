import type { Mesh, SessionProvider, Storage } from "@syncmesh/client";
import type { Log } from "@syncmesh/engine";
import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";
import type { Temporal } from "@syncmesh/temporal";

import type { ClientOptions as MeshClientOptions } from "../options.js";
import type { Router } from "../procedures.js";
import type { AccessDesk } from "./access.js";
import type { ActiveKeep } from "./active.js";
import type { ActiveMode } from "./api.js";
import type { Carrier, HttpCarrierOptions } from "./carrier.js";
import type { ClientCore, SeatFacts } from "./client.js";
import type { Schedule } from "./enrol.js";
import type { Members } from "./members.js";
import type { CopyOpening } from "./per-user.js";
import type { DeviceId } from "./status.js";

import { createClient as openMesh } from "../client.js";
import { asError } from "../errors.js";
import { serverLink } from "../link.js";
import { named } from "../options.js";
import { tabKeep } from "./active.js";
import { httpCarrier } from "./carrier.js";
import { assembleClient } from "./client.js";
import { enrolling } from "./enrol.js";
import {
  createPresence,
  deviceDocuments,
  deviceFiles,
  deviceRecovery,
  rememberFiles,
} from "./members.js";
import { watchCaughtUp } from "./settling.js";

/**
 * What a client is made from (plan/api-redesign.md, 5.5).
 *
 * `nearby`, `access`, `files` and `limits` are in that table and are not options yet.
 */
export interface ClientOptions<R extends Router, C extends ColumnsMap, PC extends PresenceMap> {
  readonly schema: MeshClientOptions<R, C, PC>["schema"];
  readonly procedures?: R;
  /**
   * The server's sync path. With it the client asks the server who it is, enrols, connects and
   * renews by itself. Absent, it is a client with no server.
   */
  readonly url?: string;
  /** For an app that holds a token instead of the browser's cookies: sent with everything asked of the server. */
  readonly auth?: { readonly token: () => string };
  /**
   * `"explicit"`: no call takes its partition from `client.active`, and the id is required in
   * every call's type.
   */
  readonly active?: "explicit";
  /**
   * Where this device's copy is kept. Absent in a browser tab, it is SQLite in the origin's
   * private files, held by one worker every tab of the origin shares.
   */
  readonly storage?: Storage;
  /**
   * Which copy of this origin, in a browser: two clients with different names keep two
   * independent copies there. A device handed its `storage` is told where its copy is by that.
   */
  readonly name?: string;
  readonly documents?: MeshClientOptions<R, C, PC>["documents"];
  readonly log?: Log;
  readonly clock?: () => Temporal.Instant;
}

/**
 * What a device still has to be handed until the library derives it. Not app-facing: each field
 * goes when its step of plan/api-redesign.md section 13 lands.
 */
export interface InterimWiring<
  R extends Router,
  C extends ColumnsMap,
  PC extends PresenceMap,
> extends Pick<
  MeshClientOptions<R, C, PC>,
  "identity" | "vault" | "trust" | "transports" | "knocks" | "windows" | "link" | "start"
> {
  /** Who is signed in, on a device that is handed its session and so does not enrol by itself. */
  readonly session?: SessionProvider;
  /** The server's own device, on a device that does not enrol by itself. */
  readonly server?: DeviceId;
  /** How the device reaches its server, in place of `fetch` and a WebSocket: a test's own. */
  readonly carrier?: Carrier;
  /** Runs something later, in place of a timer: what lets a test drive renewal by its clock. */
  readonly schedule?: Schedule;
  /** Where the active partitions are kept, in place of the tab's own storage. */
  readonly keep?: ActiveKeep;
  /**
   * Why no copy can be kept where this runs. With it nothing is opened and nothing is asked: the
   * client's status says it, and every call answers with it.
   */
  readonly refusal?: Error;
  /** Which person's copy this storage is, on a device that keeps one copy per person. */
  readonly copy?: CopyOpening;
}

/** The client `createClient` returns: the procedures, and the members of section 5.5. */
export interface Client<
  R extends Router,
  PC extends PresenceMap = Record<string, never>,
  M extends ActiveMode = "ambient",
>
  extends ClientCore<R, M>, Members<PC> {}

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

/** The mesh's own options, assembled field by field from what an app and its wiring said. */
const meshOptions = <R extends Router, C extends ColumnsMap, PC extends PresenceMap>(
  options: ClientOptions<R, C, PC>,
  handed: Omit<
    InterimWiring<R, C, PC>,
    "session" | "server" | "carrier" | "schedule" | "keep" | "refusal" | "copy"
  >,
  session: SessionProvider | undefined,
) => {
  const given = { schema: options.schema, undoDepth: UNDO_DEPTH, ...handed };
  if (options.storage !== undefined) Object.assign(given, { storage: options.storage });
  if (options.documents !== undefined) Object.assign(given, { documents: options.documents });
  if (options.log !== undefined) Object.assign(given, { log: options.log });
  if (options.clock !== undefined) Object.assign(given, { now: options.clock });
  if (session !== undefined) Object.assign(given, { auth: session });
  // SAFETY: the mesh's own options, each field from one of the two typed sources above
  return given as MeshClientOptions<Record<never, never>, C, PC>;
};

/** The headers that carry a token an app holds in place of the browser's cookies. */
export const bearer = (token: (() => string) | undefined): HttpCarrierOptions =>
  token === undefined ? {} : { headers: () => ({ authorization: `Bearer ${token()}` }) };

/** The enrolment of a device that keeps its own access: one given a server and handed no session. */
const createEnrolment = <R extends Router, C extends ColumnsMap, PC extends PresenceMap>(
  options: ClientOptions<R, C, PC>,
  interim: InterimWiring<R, C, PC>,
  headers: HttpCarrierOptions,
) => {
  const { url } = options;
  // a device that is handed its trust or its session was enrolled by whoever handed them, and
  // one that can keep no copy has nothing to enrol
  const handed = interim.session !== undefined || interim.trust !== undefined;
  if (url === undefined || handed || interim.refusal !== undefined) return undefined;
  return enrolling({
    carrier: interim.carrier ?? httpCarrier(url, headers),
    driver: options.storage?.driver,
    kinds: options.schema.kinds,
    clock: options.clock,
    schedule: interim.schedule,
    owner: interim.copy?.owner,
    server: interim.copy?.server,
    signedOut: interim.copy?.signedOut,
  });
};

/** A device's copy as it opens: after it has learned which key its server signs with. */
function openCopy<C extends ColumnsMap, PC extends PresenceMap>(
  given: MeshClientOptions<Record<never, never>, C, PC>,
  enrolment: ReturnType<typeof enrolling> | undefined,
  refusal?: Error,
) {
  let device: { readonly $close: () => Promise<void> } | undefined;
  let mesh: Mesh<"sqlite", PC> | undefined;
  let refused: Error | undefined;
  let closed = false;
  const opening = async (): Promise<Mesh<"sqlite", PC>> => {
    if (refusal !== undefined) throw refusal;
    // which key signs access is the server's to say, once, before this device's copy opens
    const trust = await enrolment?.believed();
    if (closed) throw new Error("the client was closed before its copy opened");
    // the device's key is settled here, so the keeper of its access can prove it is this device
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
  enrolment: ReturnType<typeof enrolling> | undefined,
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
  const { carrier: _carrier, schedule: _schedule, copy: _copy, ...handed } = rest;
  const { url } = options;
  const headers = bearer(options.auth?.token);
  const enrolment = createEnrolment(options, interim, headers);
  const copy = openCopy<C, PC>(meshOptions(options, handed, session), enrolment, refusal);
  const { opened } = copy;
  const mesh = copy.current;
  const facts = (): SeatFacts | undefined => mesh();
  const self = () => {
    const open = mesh();
    return open === undefined ? undefined : { ...open, self: open.engine.peerId };
  };
  // which partitions the server has finished sending, read off the connection each one has
  const caught = opened.then(watchCaughtUp);
  caught.catch(() => undefined);
  const core = assembleClient<R, PC, M>({
    seat: {
      lazy: { current: self, ready: opened.then(() => undefined), schema: options.schema },
      facts,
      refused: copy.refused,
      waitingOn: () => enrolment?.waitingOn(),
      stalled: () => enrolment?.waitingOn(),
      close: copy.close,
    },
    caughtUp: enrolment === undefined ? undefined : async (scope) => (await caught).until(scope),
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
  const files = deviceFiles(opened);
  const forget = rememberFiles(files);
  return {
    ...core,
    close: () => {
      forget();
      return core.close();
    },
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
    files,
    documents: deviceDocuments(opened),
    recovery: deviceRecovery(mesh, opened),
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
