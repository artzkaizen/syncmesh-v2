import type { Blobs, Mesh, RecoveryView, SessionProvider, Storage } from "@syncmesh/client";
import type { Log } from "@syncmesh/engine";
import type { Result as ResultType } from "@syncmesh/result";
import type { ColumnsMap, PresenceMap } from "@syncmesh/schema";
import type { BlobHash } from "@syncmesh/storage";
import type { Temporal } from "@syncmesh/temporal";

import type { ClientOptions as MeshClientOptions } from "../options.js";
import type { Router } from "../procedures.js";
import type { ClientCore, SeatFacts } from "./client.js";
import type { DeviceId } from "./status.js";

import { partitionField } from "../acting.js";
import { createClient as openMesh } from "../client.js";
import { asError } from "../errors.js";
import { serverLink } from "../link.js";
import { assembleClient } from "./client.js";

/**
 * What a client is made from (plan/api-redesign.md, 5.5).
 *
 * `nearby`, `access`, `files`, `limits` and `name` are in that table and are not options yet.
 */
export interface ClientOptions<R extends Router, C extends ColumnsMap, PC extends PresenceMap> {
  readonly schema: MeshClientOptions<R, C, PC>["schema"];
  readonly procedures?: R;
  /** The server's sync path. Absent, `.server()` calls fail with `ServerUnreachable`. */
  readonly url?: string;
  /** For an app that holds a token instead of a cookie: sent with each `.server()` call. */
  readonly auth?: { readonly token: () => string };
  /** Where this device's copy is kept. */
  readonly storage?: Storage;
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
  /** Who is signed in, where enrolment is still the app's (step 3). */
  readonly session?: SessionProvider;
  /** The server's own device, which only enrolment can tell a device (step 3). */
  readonly server?: DeviceId;
}

/** A file's bytes as this device names them: by their hash, with their size. */
export interface FileRef {
  readonly hash: BlobHash;
  readonly size: number;
}

/** Bytes too large for a row. `fits` and the rest of section 15.4 are not built. */
export interface Files {
  readonly put: (source: Uint8Array) => Promise<ResultType<FileRef, Error>>;
  readonly get: (ref: Pick<FileRef, "hash">) => ReturnType<Blobs["fetch"]>;
  /** Exempts a file from being dropped to make room. */
  readonly keep: (ref: Pick<FileRef, "hash">) => void;
  readonly release: (ref: Pick<FileRef, "hash">) => void;
}

/** The client a device that holds its own copy gets from `createClient`. */
export interface Client<
  R extends Router,
  PC extends PresenceMap = Record<string, never>,
> extends ClientCore<R> {
  readonly auth: ClientCore<R>["auth"] & {
    /** Ends the session on this device. */
    readonly signOut: () => Promise<void>;
  };
  /** Who is here right now, per topic the schema declared; never stored. */
  readonly presence: {
    readonly [K in keyof PC]: (
      input?: Readonly<Record<string, string>>,
    ) => ReturnType<Mesh<"sqlite", PC>["presence"]>[K] | undefined;
  };
  readonly files: Files;
  /** The engine's document handle, once this device's copy is open. */
  readonly documents: Mesh["docs"];
  /** What is stuck and what can be done about it, once this device's copy is open. */
  readonly recovery: RecoveryView | undefined;
  /** Adapter surface. Not for application code. */
  readonly "~mesh": { readonly opened: Promise<Mesh<"sqlite", PC>> };
}

/**
 * A device's client, with whatever it still has to be handed. `createClient` is this with nothing
 * handed.
 */
export function openClient<
  R extends Router = Record<never, never>,
  C extends ColumnsMap = ColumnsMap,
  PC extends PresenceMap = Record<string, never>,
>(options: ClientOptions<R, C, PC>, interim: InterimWiring<R, C, PC> = {}): Client<R, PC> {
  const { session, server, link, windows, ...handed } = interim;
  const given = { schema: options.schema, ...handed };
  if (options.storage !== undefined) Object.assign(given, { storage: options.storage });
  if (options.documents !== undefined) Object.assign(given, { documents: options.documents });
  if (options.log !== undefined) Object.assign(given, { log: options.log });
  if (options.clock !== undefined) Object.assign(given, { now: options.clock });
  if (session !== undefined) Object.assign(given, { auth: session });
  // SAFETY: `given` is the mesh's own options, assembled field by field from the two typed sources above
  const device = openMesh(given as MeshClientOptions<Record<never, never>, C, PC>);
  let mesh: Mesh<"sqlite", PC> | undefined;
  let refused: Error | undefined;
  const opened = device.$ready.then(
    () => (mesh = device.$mesh),
    (cause: unknown) => {
      refused = asError(cause);
      throw refused;
    },
  );
  opened.catch(() => undefined);
  const token = options.auth?.token;
  const calls =
    link ??
    (options.url === undefined
      ? undefined
      : serverLink(
          options.url,
          token === undefined ? {} : { headers: () => ({ authorization: `Bearer ${token()}` }) },
        ));
  const facts = (): SeatFacts | undefined => mesh;
  const core = assembleClient<R, PC>({
    seat: {
      lazy: {
        current: () => (mesh === undefined ? undefined : { ...mesh, self: mesh.engine.peerId }),
        ready: opened.then(() => undefined),
        schema: options.schema,
      },
      facts,
      refused: () => refused,
      close: () => device.$close(),
    },
    // SAFETY: absent procedures leave `R` at its default, the empty router, which `{}` is
    procedures: options.procedures ?? ({} as R),
    link: calls,
    windows,
    server: () => server,
    expectsServer: options.url !== undefined || server !== undefined,
  });
  /** One topic in the partition a call names or the active one; `undefined` before the copy is open. */
  const topics = Object.fromEntries(
    options.schema.presence.map((topic) => [
      topic.name,
      (input?: Readonly<Record<string, string>>) => {
        const field = partitionField(topic.partition);
        const id = input?.[field] ?? core.active.get()[field];
        if (mesh === undefined || id === undefined) return undefined;
        // SAFETY: the schema declared this topic under this name, which is a key of its presence map
        return mesh.presence(`${topic.partition}:${id}`)[topic.name as keyof PC];
      },
    ]),
  );
  return {
    ...core,
    auth: {
      get user() {
        return core.auth.user;
      },
      signOut: async () => (await opened).auth.signOut(),
    },
    // SAFETY: one entry per topic the schema declared, which is what the mapped type lists
    presence: topics as Client<R, PC>["presence"],
    files: {
      put: async (source) =>
        (await (await opened).blobs.put(source)).map((hash) => ({ hash, size: source.byteLength })),
      get: async (ref) => (await opened).blobs.fetch(ref.hash),
      keep: (ref) => mesh?.blobs.retain(ref.hash),
      release: (ref) => mesh?.blobs.release(ref.hash),
    },
    get documents() {
      return mesh?.docs;
    },
    get recovery() {
      return mesh?.recovery;
    },
    "~mesh": { opened },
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
>(
  options: ClientOptions<R, C, PC>,
): Client<R, PC> => openClient(options);
