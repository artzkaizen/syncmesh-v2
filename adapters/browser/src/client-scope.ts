/** The copy a client names in an origin when it names none. */
const DEFAULT_NAME = "client";

/** The OPFS root every copy of an origin shared before a client could name its own. */
const ROOT = "/syncmesh";

/** What follows a copy's directory before the id of the person it belongs to. */
const OWNER = "@";

/**
 * Where one named copy of an origin lives: the database's name, and the directory that is also
 * what its tabs elect a holder for. Two names are two directories, so two copies in one origin
 * are held, elected and reached apart. So are two people's: each person who signs in on a
 * browser has their own copy of each name, beside the one nobody is signed in on.
 *
 * @param user Whose copy; absent, the one nobody is signed in on.
 *
 * @example
 * clientScope(undefined);        // { name: "client", directory: "/syncmesh" }
 * clientScope("drafts");         // { name: "drafts", directory: "/syncmesh-drafts" }
 * clientScope(undefined, "ada"); // { name: "client@ada", directory: "/syncmesh@ada" }
 */
export const clientScope = (name: string | undefined, user?: string) => {
  const directory = name === undefined ? ROOT : `${ROOT}-${encodeURIComponent(name)}`;
  // an encoded name holds no `@`, so the first one ends the name and begins the person
  const owned = user === undefined ? "" : `${OWNER}${encodeURIComponent(user)}`;
  return { name: `${name ?? DEFAULT_NAME}${owned}`, directory: `${directory}${owned}` };
};

/**
 * Whose copy a directory is, read back from what {@link clientScope} made of it: their id, or
 * `undefined` for the copy nobody is signed in on, and for a directory of another name.
 */
export const copyOwner = (name: string | undefined, directory: string): string | undefined => {
  const prefix = `${clientScope(name).directory}${OWNER}`;
  return directory.startsWith(prefix)
    ? decodeURIComponent(directory.slice(prefix.length))
    : undefined;
};
