import type { PeerId } from "@syncmesh/kernel";
/**
 * Regenerates conformance/checkpoint-vectors.json from fixed seeds. Run only when the checkpoint
 * certificate deliberately changes (README rule 3): `bun conformance/src/generate-checkpoint-vectors.ts`.
 *
 * A checkpoint is what lets a snapshot stop being provisional (book ch. 4): the authority signs
 * the hash of the rows and the coverage they stand for. The rows are frozen beside the
 * certificate so a port can reproduce the hash and not only check the signature.
 *
 * `refused` holds certificates of another format, signed by the same issuer over the same rows:
 * a version 1 (cells hashed in first-written order, before gaps U34) and a later one. Both
 * runtimes refuse them as a version they do not verify, never as a match or a mismatch.
 *
 * `documented` is a statement over the same rows sent with their documents (rows as they stand,
 * plan/api-redesign.md 15.1 part 7): each document's signed checkpoint joins the hashed lines as
 * the hash of its envelope's bytes, alone in an array. The envelopes here are opaque bytes; the
 * hash reads nothing of them.
 */
import type { CheckpointRow } from "@syncmesh/wire";

import { parsePartitionKey } from "@syncmesh/kernel";
import { Temporal } from "@syncmesh/temporal";
import { bytesToHex, checkpointHash, createIdentity, issueCheckpoint } from "@syncmesh/wire";

import { resignedAsVersion } from "./checkpoint-version.js";

const ISSUER_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const AUTHOR_SEED = Uint8Array.from({ length: 32 }, (_, i) => 200 + i);
const NOW = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);

const ROWS: readonly CheckpointRow[] = [
  { table: "notes", key: "n2", record: Uint8Array.of(0xa1, 0x00, 0x01) },
  { table: "notes", key: "n1", record: Uint8Array.of(0xa1, 0x00, 0x02) },
  { table: "tags", key: "t1", record: Uint8Array.of(0xa0) },
];

/** Two documents' signed checkpoints, as the bytes a page carries them in. */
const DOCUMENTS: readonly Uint8Array[] = [
  Uint8Array.of(0x82, 0x43, 0xa1, 0x00, 0x01, 0x41, 0x09),
  Uint8Array.of(0x82, 0x43, 0xa1, 0x00, 0x02, 0x41, 0x08),
];

export function checkpointVectors() {
  const issuer = createIdentity(ISSUER_SEED).unwrap();
  const author = createIdentity(AUTHOR_SEED).unwrap();
  const stateHash = checkpointHash(ROWS);
  const coverage = new Map<PeerId, number>([[author.peerId, 42]]);
  const whole = { stateHash, coverage, now: NOW };
  const cases = [
    { description: "the issuer's whole state", request: whole },
    {
      description: "one partition",
      request: { partition: parsePartitionKey("org:acme").unwrap(), stateHash, coverage, now: NOW },
    },
  ];
  return {
    issuerId: issuer.peerId,
    authorId: author.peerId,
    rows: ROWS.map((row) => ({
      table: row.table,
      key: row.key,
      recordHex: bytesToHex(row.record),
    })),
    stateHashHex: bytesToHex(stateHash),
    vectors: cases.map(({ description, request }) => ({
      description,
      wireHex: bytesToHex(issueCheckpoint(issuer, request)),
    })),
    documented: {
      description: "rows as they stand, with the checkpoint of each of two documents",
      documentsHex: DOCUMENTS.map((envelope) => bytesToHex(envelope)),
      stateHashHex: bytesToHex(checkpointHash(ROWS, DOCUMENTS)),
      wireHex: bytesToHex(
        issueCheckpoint(issuer, { ...whole, stateHash: checkpointHash(ROWS, DOCUMENTS) }),
      ),
    },
    refused: [1, 3].map((version) => ({
      description:
        version === 1 ? "version 1: cells hashed in first-written order" : "a later version",
      version,
      wireHex: bytesToHex(resignedAsVersion(issuer, issueCheckpoint(issuer, whole), version)),
    })),
  };
}

if (import.meta.main) {
  const out = new URL("../checkpoint-vectors.json", import.meta.url);
  await Bun.write(out, `${JSON.stringify(checkpointVectors(), null, 2)}\n`);
}
