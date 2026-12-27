import type { ColumnName, Procedure, RowKey, TableName } from "@syncmesh/kernel";

import { eventFrame, grantFrame } from "@syncmesh/transport";
import { signEvent, verifyAnswer } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import {
  ACME,
  createRelayGrant,
  dialTo,
  editNote,
  peer,
  secureProbe,
  tick,
  until,
  write,
} from "./fixtures.js";
import { HOLDER, openServer } from "./one-copy-server.js";

/**
 * A write refused by a rule that read a row is looked at a second time before it becomes a blank
 * (plan/api-redesign.md, 15.1 part 5). A write of the server's own takes no turn in the log's
 * queue, so the row a device's edit was refused for lacking can land between the engine's
 * verdict and the ruling on it: the ruling then sees the row, and would call the refusal final.
 */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- test fixtures */
const NOTES = "notes" as TableName;
const BODY = "body" as ColumnName;
const ID = "id" as ColumnName;
const R1 = "r1" as RowKey;
const CREATE = "notes.create" as Procedure;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

const seated = async (
  room: Awaited<ReturnType<Awaited<ReturnType<typeof openServer>>["room"]>>["room"],
  n: number,
) => {
  const device = peer(n, `acct_${n}`, n * 1_000, { keyHolder: HOLDER.peerId });
  const probe = await secureProbe(dialTo(room).dial, device.identity);
  probe.join();
  probe.send(grantFrame(createRelayGrant(device.identity, `acct_${n}`)));
  await tick(30);
  const said = () =>
    probe
      .ofKind("answer")
      .map((f) => verifyAnswer(f.wire).unwrap())
      .map((a) => `${a.verdict}:${a.tag ?? ""}`);
  return { device, probe, said };
};

describe("a refusal that read a row", () => {
  test("is not final when the row landed between the verdict and the ruling: the write is taken", async () => {
    let landed = false;
    const server = await openServer(undefined, async (engine) => {
      if (landed) return;
      landed = true;
      // the server's own procedure writes the row the edit was just refused for lacking
      (
        await engine.mutate(
          CREATE,
          (tx) =>
            tx.insert(
              NOTES,
              R1,
              new Map([
                [ID, "r1"],
                [BODY, "the server's"],
              ]),
            ),
          {
            partition: ACME,
          },
        )
      ).unwrap();
    });
    const { room } = await server.room(ACME);
    const { device, probe, said } = await seated(room, 51);
    // the device holds the row from elsewhere, and edits it: the server does not hold it yet
    await write(device, "r1", "seen elsewhere");
    probe.send(eventFrame(signEvent(await editNote(device, "r1", "edited"), device.identity).wire));
    expect(await until(() => said().length >= 1)).toBe(true);
    await tick(100);
    expect(said()).toEqual(["accepted:"]);
    expect((await server.stores.driver.all("SELECT COUNT(*) FROM syncmesh.blanks"))[0]?.[0]).toBe(
      0,
    );
    room.close();
  });

  test("is final when the second look refuses it too, and is said once", async () => {
    const server = await openServer();
    const { room } = await server.room(ACME);
    const { device, probe, said } = await seated(room, 52);
    probe.send(eventFrame(await write(device, "r2", "kept")));
    server.forbidden.add("forbidden");
    probe.send(
      eventFrame(signEvent(await editNote(device, "r2", "forbidden"), device.identity).wire),
    );
    expect(await until(() => said().length >= 2)).toBe(true);
    await tick(100);
    expect(said()).toEqual(["accepted:", "refused:NotAllowed"]);
    room.close();
  });
});
