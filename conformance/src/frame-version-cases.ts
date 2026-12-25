import type { PeerId, SeqNum } from "@syncmesh/kernel";

import {
  KIND,
  PROTOCOL_VERSION,
  arrivedFrame,
  askFrame,
  bundleFrame,
  deadFrame,
  fileFrame,
  movedFrame,
  recordsFrame,
  versionFrame,
} from "@syncmesh/transport";
import { bytesToHex, encodeCbor } from "@syncmesh/wire";

/** A message about a file's bytes: no part of the session beside it, which ignores it (15.4). */
const FILE_WIRE = fileFrame(encodeCbor([2, "ab".repeat(32), 0]));
export const FILE_CASE = {
  description: "file, ignored",
  kind: "unknown",
  tag: 13,
  wire: FILE_WIRE,
};

/** Whether a link still carries: asked and answered between two sessions, and no part of either. */
export const ALIVE_CASES = [
  { description: "alive, asking whether what went before it arrived", wire: askFrame(7) },
  { description: "alive, answering that it did", wire: arrivedFrame(7) },
  { description: "alive, naming another link nothing is heard on", wire: deadFrame("ble") },
].map((each) => ({ ...each, kind: "unknown", tag: KIND.alive }));

/** Frames that left together, as one: only to a far side that said it reads them. */
export const BUNDLE_CASE = {
  description: "bundle, two frames that would each have gone alone",
  kind: "unknown",
  tag: KIND.bundle,
  wire: bundleFrame([versionFrame(PROTOCOL_VERSION), askFrame(7)]),
};

/** Which access records a device has, and which of them the other one wants. */
export const RECORDS_CASES = [
  {
    description: "records, two that the sender has",
    wire: recordsFrame({ kind: "mention", names: ["00".repeat(8), "a1".repeat(8)] }),
  },
  {
    description: "records, one that is wanted and one that was asked for elsewhere",
    wire: recordsFrame({ kind: "answer", later: ["a1".repeat(8)], names: ["00".repeat(8)] }),
  },
].map((each) => ({ ...each, kind: "unknown", tag: KIND.records }));

/** How far a device moved, after it said once where it stands. */
export const movedCase = (author: PeerId, seq: SeqNum) => ({
  description: "moved, the one author whose position changed",
  kind: "moved",
  tag: KIND.moved,
  wire: movedFrame(new Map([[author, seq]]), new Map()),
});

/** The frame that opens every proven link: the tag the version exchange below reads. */
export const VERSION_CASE = {
  description:
    "version, the protocol this build speaks: the first sealed frame of a proven link (15.0 part 1)",
  kind: "version",
  tag: 12,
  wire: versionFrame(PROTOCOL_VERSION),
};

/**
 * The version exchange of a device-to-device link (plan/api-redesign.md, 15.0 part 1): what this
 * build says, how it reads each version a far side may say, and the frames it reads as nothing
 * said. A far side that says nothing readable is hung up on when the wait is over.
 */
export function versionGate() {
  const theirs = (description: string, version: number, outcome: string) => ({
    description,
    theirsHex: bytesToHex(versionFrame(version)),
    outcome,
  });
  return {
    ours: PROTOCOL_VERSION,
    frameHex: bytesToHex(versionFrame(PROTOCOL_VERSION)),
    cases: [
      theirs(
        "the same version: the door is asked, and the session opens",
        PROTOCOL_VERSION,
        "agreed",
      ),
      theirs(
        "a newer version: the link ends, and this device reads update-needed",
        PROTOCOL_VERSION + 1,
        "update-needed",
      ),
      theirs("an older version: the link ends, and nothing is said of an update", 4, "older"),
      theirs("version zero is older than every build", 0, "older"),
    ],
    refused: [
      {
        description: "a version that is not a whole number",
        wireHex: bytesToHex(encodeCbor([KIND.version, 5.5])),
      },
      {
        description: "a negative version",
        wireHex: bytesToHex(encodeCbor([KIND.version, -1])),
      },
      {
        description: "a version written as text",
        wireHex: bytesToHex(encodeCbor([KIND.version, "5"])),
      },
    ],
  };
}
