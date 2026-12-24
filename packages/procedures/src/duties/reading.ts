import type { RowWrite } from "@syncmesh/engine";
import type { Act } from "@syncmesh/storage";

import { recordRow } from "@syncmesh/kernel";
import { Temporal } from "@syncmesh/temporal";

import type { OperatedServer } from "../operations/node.js";
import type { ActReading, ReadRows } from "./act-types.js";

import { listDevices } from "../data/devices.js";

/** Rows as an operator reads them: plain values, by table and key. */
export const plainRows = (rows: readonly RowWrite[]): ReadRows =>
  rows.map(({ table, key, record }) => ({
    table: String(table),
    key: String(key),
    partition: record.partition,
    row: Object.fromEntries(recordRow(record)),
  }));

/** How many rows an act names. */
export const count = ({ rows, clears }: Pick<Act, "rows" | "clears">): number =>
  clears.length +
  rows.reduce(
    (sum, { keys }) => sum + Object.values(keys).reduce((all, set) => all + set.length, 0),
    0,
  );

/** An act as it is told: what it came to, and which devices hold the server's last word on it. */
export function readAct(server: OperatedServer, act: Act): ActReading {
  const { mesh, now } = server;
  const { peerId } = mesh.engine;
  const places = [...act.rows, ...act.clears].flatMap(({ partition }) => partition ?? []);
  const known = new Map(
    [...new Set(places)].flatMap((partition) =>
      listDevices(server, { partition }).map((each) => [each.device, each] as const),
    ),
  );
  const acks = mesh.engine.acksAt();
  const heard = [...known.keys()].filter(
    (device) => (acks.get(device)?.cursors.get(peerId) ?? 0) >= act.said,
  );
  const at = now();
  const ended = [...known.values()].filter(
    ({ expiresAt }) => Temporal.Instant.compare(Temporal.Instant.from(expiresAt), at) < 0,
  );
  const over = new Set([...heard, ...ended.map(({ device }) => device)]);
  const { id, kind, state, reason, madeAt, takesEffect, until, events, files } = act;
  return {
    id,
    kind,
    state,
    reason,
    madeAt,
    takesEffect,
    until,
    events,
    files,
    rows: count(act),
    devices: {
      heard: heard.length,
      notYet: [...known.keys()]
        .filter((device) => !over.has(device))
        .map((device) => ({
          device,
          lastSeen: acks.get(device)?.at.epochMilliseconds,
        })),
      ended: ended.length,
    },
  };
}
