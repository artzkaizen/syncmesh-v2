import { eventFrame, grantFrame } from "@syncmesh/transport";
import { signEvent, verifyAnswer } from "@syncmesh/wire";
import { expect, test } from "bun:test";

import { relayTransport } from "../transport.js";
import {
  ACME,
  createRelayGrant,
  dialTo,
  editNote,
  peer,
  relayNoteBody,
  secureProbe,
  tick,
  until,
  write,
} from "./fixtures.js";
import { HOLDER, openServer } from "./one-copy-server.js";

test("one refused write that names a key leaves a later edit of that key waiting for its row", async () => {
  const server = await openServer();
  const { room } = await server.room(ACME);
  const mk = (n: number) => peer(n, `acct_${n}`, 100 + n * 1_000, { keyHolder: HOLDER.peerId });
  const reader = mk(44);
  const transport = relayTransport({ dial: dialTo(room).dial, reconnectMs: 10 });
  await transport.start(reader.context);
  await transport.whenReady();
  const seated = async (who: ReturnType<typeof mk>) => {
    const probe = await secureProbe(dialTo(room).dial, who.identity);
    probe.join();
    probe.send(grantFrame(createRelayGrant(who.identity, "acct_probe")));
    await tick(30);
    return probe;
  };
  const said = (probe: Awaited<ReturnType<typeof seated>>) =>
    probe
      .ofKind("answer")
      .map((f) => verifyAnswer(f.wire).unwrap())
      .map((a) => `${a.verdict}:${a.tag ?? ""}`);

  // Mallory, a member, has one write of the key "n1" refused
  const mallory = mk(45);
  const mallorySocket = await seated(mallory);
  server.forbidden.add("forbidden");
  mallorySocket.send(eventFrame(await write(mallory, "n1", "forbidden")));
  expect(await until(() => said(mallorySocket).length === 1)).toBe(true);
  expect(said(mallorySocket)).toEqual(["refused:NotAllowed"]);

  // Ada, offline, makes the real n1; Bob, beside her, is handed it and edits it
  const ada = mk(46);
  const inserted = await write(ada, "n1", "Ada's");
  const bob = mk(47);
  bob.grants.register(createRelayGrant(ada.identity, "acct_46")).unwrap();
  const [handed] = (await ada.engine.eventsSince(new Map())).unwrap();
  if (handed === undefined) throw new Error("fixture");
  const { core, sig } = signEvent(handed.event, ada.identity);
  (await bob.engine.receive({ event: handed.event, core, sig })).unwrap();
  const edited = signEvent(await editNote(bob, "n1", "Bob's edit"), bob.identity).wire;
  // Bob reaches the server first with his edit, then carries Ada's insert in
  const bobSocket = await seated(bob);
  bobSocket.send(eventFrame(edited));
  expect(await until(() => said(bobSocket).length === 1)).toBe(true);
  console.log("Bob's edit, arriving before its row, is answered:", said(bobSocket));
  bobSocket.send(grantFrame(createRelayGrant(ada.identity, "acct_46")));
  bobSocket.send(eventFrame(inserted));
  await until(() => relayNoteBody(reader, "n1") !== undefined, 1_500);
  await tick(200);
  console.log(
    "all answers Bob's socket was sent:",
    said(bobSocket),
    "| a reader ends with n1 =",
    relayNoteBody(reader, "n1"),
  );
  // the same sequence with no refused write before it ends with Bob's edit (answers.test.ts, "an edit that arrives before its row's insert waits")
  expect(relayNoteBody(reader, "n1")).toBe("Bob's edit");
  room.close();
});
