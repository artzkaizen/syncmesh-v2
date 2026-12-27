import { eventFrame, grantFrame } from "@syncmesh/transport";
import { blankRulesOut, decodeAndVerify, verifyAnswer } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import {
  ACME,
  createRelayGrant,
  dialTo,
  peer,
  secureProbe,
  tick,
  until,
  write,
} from "./fixtures.js";
import { HOLDER, openServer } from "./one-copy-server.js";

/**
 * The server's blank of a refused write is bound to that write's content (plan/api-redesign.md,
 * 15.0 part 3). A device restored from a backup offers a different write under the number the
 * refused one had: the server holds that number, and its refusal of the old write is not said
 * of the new one.
 */
const seated = async (
  room: Awaited<ReturnType<Awaited<ReturnType<typeof openServer>>["room"]>>["room"],
  device: ReturnType<typeof peer>,
  account: string,
) => {
  const probe = await secureProbe(dialTo(room).dial, device.identity);
  probe.join();
  probe.send(grantFrame(createRelayGrant(device.identity, account)));
  await tick(30);
  const said = () =>
    probe
      .ofKind("answer")
      .map((f) => verifyAnswer(f.wire).unwrap())
      .map((a) => `${String(a.seq)}:${a.verdict}:${a.tag ?? ""}`);
  return { probe, said };
};

describe("a different write offered under a blanked number", () => {
  test("is not answered with the refusal of the write the blank was made from", async () => {
    const server = await openServer();
    server.forbidden.add("forbidden");
    const { room } = await server.room(ACME);
    const first = peer(61, "acct_61", 61_000, { keyHolder: HOLDER.peerId });
    const { probe, said } = await seated(room, first, "acct_61");
    const refusedWire = await write(first, "r1", "forbidden");
    const refused = decodeAndVerify(refusedWire).unwrap();
    probe.send(eventFrame(refusedWire));
    expect(await until(() => said().length >= 1)).toBe(true);
    expect(said()).toEqual(["1:refused:NotAllowed"]);
    // the blank the server stored says which write it rules out
    const blank = probe
      .ofKind("relayed")
      .map((f) => decodeAndVerify(f.wire).unwrap().event)
      .find((event) => event.blank !== undefined)?.blank;
    expect(blank !== undefined && blankRulesOut(blank, refused)).toBe(true);

    // the same key on a device that went back to a backup: its first write, numbered 1 again
    const restored = peer(61, "acct_61", 99_000, { keyHolder: HOLDER.peerId });
    const again = await seated(room, restored, "acct_61");
    const renumberedWire = await write(restored, "r2", "written after the restore");
    const renumbered = decodeAndVerify(renumberedWire).unwrap();
    expect(renumbered.event.id).toBe(refused.event.id);
    expect(blank !== undefined && blankRulesOut(blank, renumbered)).toBe(false);
    again.probe.send(eventFrame(renumberedWire));
    await tick(150);
    // nothing is said of it: the server holds another write's blank under that number
    expect(again.said()).toEqual([]);
    expect(await server.stored()).toBe(1);

    // the refused write itself, offered again, is told it was refused, as before
    again.probe.send(eventFrame(refusedWire));
    expect(await until(() => again.said().length >= 1)).toBe(true);
    expect(again.said()).toEqual(["1:refused:NotAllowed"]);
    room.close();
  });
});
