import type { Mesh } from "@syncmesh/client";

import type { Ledger } from "./ledger.js";

import { short } from "./ledger.js";

/**
 * Everything one device says about itself, into the ledger: what each medium says about its own
 * links, what it quarantined, what it folded and from where, and the relay's `retention` refusal
 * as the device itself reports it — a `$recovery` issue (gaps U30).
 */
export function report(mesh: Mesh, name: string, ledger: Ledger): void {
  // what each medium says about its own links — a refusal at the door, a session replaced
  mesh.transports.onLinkEvent((event) =>
    ledger.write({
      kind: "medium",
      device: name,
      transport: event.transport,
      event: event.kind,
      peer: event.peer === undefined ? "" : short(event.peer),
      why: event.why ?? "",
    }),
  );
  // the relay's `retention` refusal as the device itself reports it: a `$recovery` issue
  // (gaps U30), raised whether or not the room also closed the socket with the code — and a
  // peer's floor it is below, however that floor reached it (D46, gaps U52)
  const told = new Set<string>();
  const below = new Map<string, string>();
  mesh.recovery.onBelowFloor(() => {
    const standing = new Set<string>();
    const peers = new Set<string>();
    for (const issue of mesh.recovery.belowFloor()) {
      // the device's own lost install names no peer and excuses nothing another device holds
      if (issue.reason === "rebuilt") continue;
      if (issue.reason !== "retention") {
        const peer = short(issue.peer);
        const floor = Object.fromEntries(issue.floor);
        const key = `${issue.reason} ${JSON.stringify(floor)}`;
        peers.add(peer);
        if (below.get(peer) === key) continue;
        below.set(peer, key);
        ledger.write({ kind: "below", device: name, peer, reason: issue.reason, floor });
        continue;
      }
      standing.add(issue.relay);
      if (told.has(issue.relay)) continue;
      told.add(issue.relay);
      ledger.write({
        kind: "refused",
        device: name,
        transport: issue.relay,
        code: issue.reason,
        message: issue.message,
      });
    }
    // served since, or stopped: the oracle holds this device to everything again
    for (const relay of [...told].filter((relay) => !standing.has(relay))) {
      told.delete(relay);
      ledger.write({ kind: "cleared", device: name, transport: relay });
    }
    for (const peer of [...below.keys()].filter((peer) => !peers.has(peer))) {
      below.delete(peer);
      ledger.write({ kind: "above", device: name, peer });
    }
  });
  mesh.engine.onQuarantine(({ event, reason }) =>
    ledger.write({
      kind: "quarantined",
      device: name,
      author: event.peerId.slice(0, 8),
      seqNum: event.seqNum,
      reason: reason.message,
    }),
  );
  mesh.engine.onFoldBatch((batch) => {
    ledger.write({
      kind: "folded",
      device: name,
      count: batch.eventCount,
      source: batch.source,
    });
  });
  // A document snapshot adopts only after the checkpoints, often on a final page with no
  // rows and hence no fold. Record precisely what the engine holds as state without a log.
  mesh.engine.onAdopt(({ floor }) => {
    if (floor !== undefined)
      ledger.write({
        kind: "covered",
        device: name,
        source: "snapshot",
        cursors: Object.fromEntries(floor),
      });
  });
}
