import type { PartitionKey } from "@syncmesh/kernel";

import { eventFrame, grantFrame } from "@syncmesh/transport";
import { decodeSnapshotRows, signEvent, verifyAnswer } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { relayTransport } from "../transport.js";
import {
  ACME,
  GLOBEX,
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

type Server = Awaited<ReturnType<typeof openServer>>;
type Room = Awaited<ReturnType<Server["room"]>>["room"];

const member = (n: number, partitions: readonly PartitionKey[]) => {
  const device = peer(n, `acct_${n}`, 100 + n * 1_000, { partitions, keyHolder: HOLDER.peerId });
  const grant = createRelayGrant(device.identity, `acct_${n}`, { partitions });
  return { ...device, grant };
};
const seated = async (room: Room, who: ReturnType<typeof member>) => {
  const probe = await secureProbe(dialTo(room).dial, who.identity);
  probe.join();
  probe.send(grantFrame(who.grant));
  await tick(30);
  return probe;
};

describe("the rows sent with a blank", () => {
  for (const how of ["update", "insert"] as const)
    test(`a member of acme is sent no globex row by getting a write of that key refused (${how})`, async () => {
      const server = await openServer();
      const acme = (await server.room(ACME)).room;
      const globex = (await server.room(GLOBEX)).room;
      const anna = member(91, [ACME]);
      const gus = member(92, [GLOBEX]);
      for (const device of [anna, gus]) server.grants.register(device.grant).unwrap();
      const gusSocket = await seated(globex, gus);
      const annaSocket = await seated(acme, anna);
      const bystander = await seated(acme, member(93, [ACME]));
      // and a real device of acme, on a real relay transport
      const real = member(94, [ACME]);
      server.grants.register(real.grant).unwrap();
      const transport = relayTransport({ dial: dialTo(acme).dial, reconnectMs: 10 });
      await transport.start(real.context);
      await transport.whenReady();
      gusSocket.send(eventFrame(await write(gus, "g-secret", "globex payroll figures", GLOBEX)));
      expect(await until(() => gusSocket.ofKind("answer").length === 1)).toBe(true);

      // Anna knows (or guesses) the key, and writes it in her own organization
      if (how === "update") {
        // her own device holds no such row: she makes one locally so her engine lets the edit out
        await write(anna, "g-secret", "mine", ACME);
        const edit = signEvent(await editNote(anna, "g-secret", "x", ACME), anna.identity).wire;
        annaSocket.send(eventFrame(edit));
      } else {
        server.forbidden.add("forbidden");
        annaSocket.send(eventFrame(await write(anna, "g-secret", "forbidden", ACME)));
      }
      expect(await until(() => annaSocket.ofKind("answer").length >= 1)).toBe(true);
      await tick(100);
      const said = annaSocket.ofKind("answer").map((f) => {
        const a = verifyAnswer(f.wire).unwrap();
        return `${a.seq}:${a.verdict}:${a.tag}`;
      });
      const leaked = (socket: typeof annaSocket) =>
        socket
          .ofKind("rows")
          .flatMap((frame) => decodeSnapshotRows(frame.page).unwrap())
          .map((row) => [
            String(row.key),
            String(row.record.partition),
            [...row.record.cells.values()].map((c) => c.value),
          ]);
      console.log(
        how,
        "answers to anna:",
        said,
        "rows sent to anna:",
        JSON.stringify(leaked(annaSocket)),
        "rows sent to an acme bystander:",
        JSON.stringify(leaked(bystander)),
      );
      console.log(how, "a real acme device now shows the row:", relayNoteBody(real, "g-secret"));
      expect(relayNoteBody(real, "g-secret")).toBeUndefined();
      expect(JSON.stringify(leaked(annaSocket))).not.toContain("globex payroll figures");
      expect(JSON.stringify(leaked(bystander))).not.toContain("globex payroll figures");
      acme.close();
      globex.close();
    });
});
