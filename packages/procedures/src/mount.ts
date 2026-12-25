import { filesPath } from "./files/address.js";
import { serverCallPath } from "./http.js";

/** One address a server answers that is not a procedure's route. */
export interface ServedAddress {
  readonly method: "GET" | "POST" | "PUT";
  readonly path: string;
}

/**
 * Adapter surface. What a server answers beside its procedures' routes, as addresses a mount
 * registers in the host's own router: the `.server()` calls, enrolment, and each OpenAPI
 * document. A `*` stands for the rest of the path.
 */
export interface Mounted {
  readonly served: readonly ServedAddress[];
  /** Where the mount serves the sync connection itself, on a server given `auth`. */
  readonly rooms?: string;
}

export interface MountedDeps {
  /** The sync path. */
  readonly path: string;
  /** Where devices enrol, on a server given `auth`. */
  readonly access: string | undefined;
  /** Whether the rooms ride the server's own port. */
  readonly inline: boolean;
  readonly documents: readonly string[];
  /** Whether the server keeps files. */
  readonly files?: boolean;
}

/** Where a file is asked for, sent in parts and sent whole. */
const servedFiles = (path: string): readonly ServedAddress[] => {
  const base = `${filesPath(path)}/{partition}`;
  return [
    { method: "GET", path: `${base}/{hash}` },
    { method: "PUT", path: `${base}/{hash}` },
    { method: "POST", path: base },
  ];
};

/** What a mount registers: the addresses, and the sync path itself where the server keeps the door. */
export const mounted = (deps: MountedDeps): Mounted => {
  const { path, access } = deps;
  const served = [
    { method: "POST" as const, path: serverCallPath(path, "*") },
    ...(access === undefined ? [] : [{ method: "POST" as const, path: access }]),
    ...deps.documents.map((address) => ({ method: "GET" as const, path: address })),
    ...(deps.files === true ? servedFiles(path) : []),
  ];
  // only a server given `auth` has a door of its own on its rooms, for a mount to serve them by
  return access !== undefined && deps.inline ? { served, rooms: path } : { served };
};
