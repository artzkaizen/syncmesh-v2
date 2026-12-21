import type { Cursors } from "@syncmesh/engine";

import { scopeText } from "@syncmesh/engine";
import { parsePartitionKey } from "@syncmesh/kernel";
import {
  errorFrame,
  heardFrame,
  helloFrame,
  partitionReadyFrame,
  roomAnswerFrame,
  rowsFrame,
} from "@syncmesh/relay";
import { bytesToHex, hexToBytes } from "@syncmesh/wire";

import { answerVectors } from "./generate-answer-vectors.js";

const ACME = parsePartitionKey("org:acme").unwrap();
const PAGE = Uint8Array.of(0xde, 0xad, 0xbe, 0xef);
const STATEMENT = Uint8Array.of(0xa1, 0xb2, 0xc3);

/**
 * What protocol 5 added to the room's vocabulary (plan/api-redesign.md, 15.0 and 15.1): the key
 * holder's answer under its own tag, rows as they stand, a hello that says the holder answers,
 * and a `version` refusal that names what the room speaks.
 */
export const answeringVectors = (CURSORS: Cursors, FLOOR: Cursors) => {
  const answer = hexToBytes(answerVectors().answers[0]?.wireHex ?? "").unwrap();
  return [
    {
      description:
        "answer across a relay: the key holder's signed answer, the wire unchanged under tag 24",
      kind: "answer",
      tag: 24,
      wireHex: bytesToHex(roomAnswerFrame(answer)),
    },
    {
      description: "rows as they stand, one page and no statement: what comes with a blank",
      kind: "rows",
      tag: 25,
      wireHex: bytesToHex(rowsFrame(PAGE)),
    },
    {
      description: "rows as they stand, a page with more to come",
      kind: "rows",
      tag: 25,
      wireHex: bytesToHex(rowsFrame(PAGE, true)),
    },
    {
      description:
        "rows as they stand, the last page of a partition's: the key holder's statement, and the slice its positions are true for",
      kind: "rows",
      tag: 25,
      wireHex: bytesToHex(rowsFrame(PAGE, false, STATEMENT, scopeText({ partitions: [ACME] }))),
    },
    {
      description:
        "rows as they stand, the last set of a reader's slice: its statement, the slice, and the closing mark",
      kind: "rows",
      tag: 25,
      wireHex: bytesToHex(
        rowsFrame(PAGE, false, STATEMENT, scopeText({ partitions: [ACME] }), "closing"),
      ),
    },
    {
      description: "rows as they stand, the closing set of a slice nothing was filtered from",
      kind: "rows",
      tag: 25,
      wireHex: bytesToHex(rowsFrame(PAGE, false, STATEMENT, undefined, "closing")),
    },
    {
      description: "rows the server's gate admitted: no statement, and the gated mark",
      kind: "rows",
      tag: 25,
      wireHex: bytesToHex(rowsFrame(PAGE, false, undefined, undefined, "gated")),
    },
    {
      description: "heard: the lineage and position of the room's log a device was last told",
      kind: "heard",
      tag: 26,
      wireHex: bytesToHex(heardFrame("epoch-1", 42)),
    },
    {
      description: "hello from a room whose log's holder answers every write, durable too",
      kind: "hello",
      tag: 9,
      wireHex: bytesToHex(helloFrame(5, 15_000, "epoch-1", CURSORS, FLOOR, true, true)),
    },
    {
      description: "hello from a room that answers and whose log dies with the process",
      kind: "hello",
      tag: 9,
      wireHex: bytesToHex(helloFrame(5, 15_000, "epoch-1", CURSORS, FLOOR, false, true)),
    },
    {
      description: "error, a version refusal naming the versions the room speaks",
      kind: "error",
      tag: 10,
      wireHex: bytesToHex(errorFrame("version", "this relay speaks 5", [5])),
    },
    {
      description: "release verified Acme events while a write in another organization waits",
      kind: "partition-ready",
      tag: 27,
      wireHex: bytesToHex(partitionReadyFrame(ACME, CURSORS)),
    },
  ];
};
