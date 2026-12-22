/** Who a mount says a request came from: the address of the far end of its socket. */
const remotes = new WeakMap<Request, string>();

/**
 * Records where a request came from, for a mount that knows. A sign-in that answers only this
 * machine (`devAuth()`) answers nobody on a request no mount recorded. Adapter surface.
 */
export const noteRemoteAddress = (request: Request, address: string | undefined): void => {
  if (address !== undefined) remotes.set(request, address);
};

/** Where a mount said a request came from; nothing for one no mount recorded. Adapter surface. */
export const remoteAddress = (request: Request): string | undefined => remotes.get(request);

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** An address as a forwarder writes it, without the quotes, brackets and port it may carry. */
const bareAddress = (written: string): string => {
  const unquoted = written.trim().replaceAll('"', "");
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(unquoted);
  if (bracketed?.[1] !== undefined) return bracketed[1];
  // one colon is an IPv4 address and its port; more is an IPv6 address written bare
  return unquoted.split(":").length === 2 ? (unquoted.split(":")[0] ?? "") : unquoted;
};

/** The machines a `Forwarded` header names with `for=`; `undefined` when an entry names none. */
const forwardedFor = (header: string): readonly string[] | undefined => {
  const named = header.split(",").map((entry) =>
    entry
      .split(";")
      .map((pair) => pair.trim())
      .find((pair) => pair.toLowerCase().startsWith("for="))
      ?.slice("for=".length),
  );
  return named.every((address) => address !== undefined) ? named : undefined;
};

/**
 * Every machine the forwarders in front of a request say it passed through, the far end first.
 * `undefined` when a forwarder's header is there and cannot be read.
 */
const forwardedThrough = (headers: Headers): readonly string[] | undefined => {
  const plain = headers.get("x-forwarded-for");
  const standard = headers.get("forwarded");
  const named = standard === null ? [] : forwardedFor(standard);
  if (named === undefined) return undefined;
  return [...(plain === null ? [] : plain.split(",")), ...named].map(bareAddress);
};

/**
 * Whether a request came from this machine: the socket its mount recorded is a loopback one, the
 * host it was sent to is this machine's own name, and every machine a forwarder in front of it
 * names is a loopback address too. A request no mount recorded an address for did not.
 */
export const fromThisMachine = (request: Request): boolean => {
  const remote = remotes.get(request);
  if (remote === undefined || !LOOPBACK_ADDRESSES.has(remote)) return false;
  if (!LOOPBACK_HOSTS.has(new URL(request.url).hostname)) return false;
  const through = forwardedThrough(request.headers);
  return through !== undefined && through.every((address) => LOOPBACK_ADDRESSES.has(address));
};
