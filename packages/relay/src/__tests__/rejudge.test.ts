import type { ColumnName, Procedure, RowKey, TableName } from "@syncmesh/kernel";

import { createHlc, eventId, parseSeqNum } from "@syncmesh/kernel";
import { eventFrame, grantFrame } from "@syncmesh/transport";
import { signEvent } from "@syncmesh/wire";
import { expect, test } from "bun:test";

import {
  ACME,
  T0,
  createRelayGrant,
  dialTo,
  peer,
  secureProbe,
  tick,
  until,
  write,
} from "./fixtures.js";
import { HOLDER, openServer } from "./one-copy-server.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- test fixtures */
test("a row that lands leaves the writes still waiting for another row unjudged and unanswered", async () => {
  const server = await openServer();
  const { room } = await server.room(ACME);
  const member = peer(48, "acct_48", 48_000, { keyHolder: HOLDER.peerId });
  const probe = await secureProbe(dialTo(room).dial, member.identity);
  probe.join();
  probe.send(grantFrame(createRelayGrant(member.identity, "acct_48")));
  await tick(30);
  const WAITING = 100;
  const ROWS = 12;
  // each write edits the same ROWS rows, none of which the server holds
  for (let n = 1; n <= WAITING; n += 1) {
    const seqNum = parseSeqNum(n).unwrap();
    probe.send(
      eventFrame(
        signEvent(
          {
            v: 1,
            id: eventId(member.identity.peerId, seqNum),
            peerId: member.identity.peerId,
            seqNum,
            hlc: createHlc(T0.epochMilliseconds + n, 0),
            procedure: "notes.create" as Procedure,
            partition: ACME,
            changes: Array.from({ length: ROWS }, (_, r) => ({
              kind: "update" as const,
              table: "notes" as TableName,
              key: `r${r}` as RowKey,
              patch: new Map([["body" as ColumnName, `edit ${n}`]]),
            })),
          },
          member.identity,
        ).wire,
      ),
    );
  }
  expect(await until(() => probe.ofKind("answer").length === WAITING, 10_000)).toBe(true);
  expect(server.rooms.kept.counts().get(String(ACME))?.events).toBe(WAITING);
  // another member's device lands the rows one at a time, all but the last
  const other = peer(49, "acct_49", 49_000, { keyHolder: HOLDER.peerId });
  const lander = await secureProbe(dialTo(room).dial, other.identity);
  lander.join();
  lander.send(grantFrame(createRelayGrant(other.identity, "acct_49")));
  await tick(30);
  const started = performance.now();
  for (let r = 0; r < ROWS - 1; r += 1)
    lander.send(eventFrame(await write(other, `r${r}`, "a row")));
  await until(() => lander.ofKind("answer").length >= ROWS - 1, 10_000);
  await tick(1_500);
  console.log(
    "lander answers:",
    lander.ofKind("answer").length,
    "waiting kept:",
    server.rooms.kept.counts().get(String(ACME))?.events,
  );
  console.log(
    `${ROWS - 1} events landed; the server signed and sent ${probe.ofKind("answer").length - WAITING} more answers to the ${WAITING} writes that still wait (${Math.round(performance.now() - started)} ms)`,
  );
  expect(probe.ofKind("answer").length - WAITING).toBeLessThanOrEqual(WAITING);
  room.close();
}, 60_000);
