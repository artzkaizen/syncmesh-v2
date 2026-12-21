/** The copy a client names in an origin when it names none. */
const DEFAULT_NAME = "client";

/** The OPFS root every copy of an origin shared before a client could name its own. */
const ROOT = "/syncmesh";

/**
 * Where one named copy of an origin lives: the database's name, and the directory that is also
 * what its tabs elect a holder for. Two names are two directories, so two copies in one origin
 * are held, elected and reached apart.
 *
 * @example
 * clientScope(undefined); // { name: "client", directory: "/syncmesh" }
 * clientScope("drafts");  // { name: "drafts", directory: "/syncmesh-drafts" }
 */
export const clientScope = (name: string | undefined) => ({
  name: name ?? DEFAULT_NAME,
  directory: name === undefined ? ROOT : `${ROOT}-${encodeURIComponent(name)}`,
});
