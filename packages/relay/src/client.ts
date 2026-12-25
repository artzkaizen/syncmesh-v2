/**
 * What dials a relay, without what hosts one.
 *
 * `startRelay` runs on Bun and reaches `bun:sqlite` through `@syncmesh/sqlite-bun`, so the
 * package's main entry cannot be bundled for a browser or a phone. A client needs the transport
 * and a dial and nothing else; this is that half.
 */
export type { RelayDial, RelayTransportOptions } from "./transport.js";
export { relayTransport } from "./transport.js";
export { webSocketDial } from "./dial.js";
