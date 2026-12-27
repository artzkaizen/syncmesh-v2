import type { RelayFrame } from "./frames.js";
import type { TrafficClass } from "./limits.js";
import type { SecureLink } from "./secure.js";
import type { RelaySocket } from "./sender.js";

/** A socket that seals what the room sends once the link has a key, and passes the hello before. */
export const sealing = (socket: RelaySocket, link: SecureLink): RelaySocket => ({
  // before the key exists the only things the room says are its hello and a handshake refusal,
  // both of which have to be readable by an end that cannot open anything yet
  send: (frame) => socket.send(link.seal(frame) ?? frame),
  close: socket.close,
});

/** Which bucket a frame spends from: bulk is priced apart from everything else. */
export const trafficClass = (kind: RelayFrame["kind"]): TrafficClass =>
  kind === "blob-put" || kind === "blob-get" ? "blob" : "event";
