import { createPlaintextVault } from "@syncmesh/client";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { issueGrant } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { openMesh } from "../client.js";
import { httpAnswer, sqlite } from "../index.js";
import { meshApi } from "../internal.js";
import {
  ACME,
  GLOBEX,
  T0,
  issuer,
  member,
  procedures,
  rooms,
  schema,
  startServer,
} from "./fixtures.js";

const ada = member("Ada");

describe("which partition a call is about, on the server", () => {
  test("the id the caller passed, else the active one, else NoActivePartition", async () => {
    const server = await startServer();
    const room = { id: "r1", name: "Annex" };

    // 3. no id and none active: refused, and the sentence says what to do
    const nowhere = await server.call("rooms.add", room, { caller: ada });
    expect(nowhere).toMatchObject({
      outcome: "refused",
      error: {
        _tag: "NoActivePartition",
        partition: "organization",
        message:
          "rooms.add is about one organization, and none is active: choose one with the auth library, or pass organizationId",
      },
    });
    expect(httpAnswer(nowhere)).toMatchObject({ status: 400, body: { code: "NoActivePartition" } });
    expect(await server.call("rooms.list", undefined, { caller: ada })).toMatchObject({
      outcome: "refused",
      error: { _tag: "NoActivePartition" },
    });

    // 2. no id: the one the session is working in
    const working = { ...ada, active: { organizationId: ACME } };
    expect(await server.call("rooms.add", room, { caller: working })).toEqual({
      outcome: "answered",
      data: { id: "r1" },
    });
    expect(await server.call("rooms.list", undefined, { caller: working })).toMatchObject({
      outcome: "answered",
      data: [{ id: "r1", bookedBy: "ada", bookedByName: "Ada" }],
    });

    // 1. an id passed wins over the active one: Ada does not belong to globex, so she is refused
    expect(
      await server.call("rooms.list", { organizationId: GLOBEX }, { caller: working }),
    ).toMatchObject({ outcome: "refused", error: { _tag: "NotAllowed" } });
    // and the write went to the organization that was active, and nowhere else
    const held = async (organizationId: string) => {
      const replica = server.mesh.on(`organization:${organizationId}`).unwrap();
      return replica.db.select().from(replica.read(rooms));
    };
    expect(await held(ACME)).toHaveLength(1);
    expect(await held(GLOBEX)).toHaveLength(0);
    await server.close();
  });

  test("a procedure about no partition ignores a partition id in its input", async () => {
    const server = await startServer();
    // `organizationId` here is ordinary data to a procedure that named no partition
    expect(
      await server.call("notices.count", { organizationId: ACME }, { caller: ada }),
    ).toMatchObject({ outcome: "answered", data: { notices: 0 } });
    await server.close();
  });
});

describe("which partition a call is about, on a device", () => {
  const device = async (active?: () => Record<string, string> | undefined) => {
    const client = openMesh({
      schema,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
      vault: createPlaintextVault(),
      now: () => T0,
      trust: { issuer: issuer.peerId },
      log: () => undefined,
    });
    await client.$ready;
    const mesh = client.$mesh;
    // as enrolment leaves a device: the grant registered, and the session acting as who it names
    const grant = mesh.grants
      .register(
        issueGrant(issuer, {
          account: "ada",
          device: mesh.engine.peerId,
          role: "member",
          claims: { name: "Ada" },
          // SAFETY: test fixture partitions in the documented kind:id form
          partitions: [`organization:${ACME}`, `organization:${GLOBEX}`] as never,
          validFor: Temporal.Duration.from({ hours: 1 }),
          now: T0,
        }),
      )
      .unwrap();
    mesh.auth.update({ principal: grant, expiresAt: grant.expiresAt });
    const options = active === undefined ? {} : { active };
    return { client, api: meshApi({ ...mesh, self: mesh.engine.peerId }, procedures, options) };
  };

  test("with no id and none active, a read, a write and its rehearsal are refused", async () => {
    const { client, api } = await device();
    const read = await api.rooms.list();
    expect(read.isErr() && read.error).toMatchObject({ _tag: "NoActivePartition" });
    const written = await api.rooms.add({ id: "r1", name: "Annex" }).committed;
    expect(written.isErr() && written.error).toMatchObject({ _tag: "NoActivePartition" });
    const rehearsed = await api.rooms.add.can({ id: "r1", name: "Annex" }).run();
    expect(rehearsed.isErr() && rehearsed.error).toMatchObject({ _tag: "NoActivePartition" });
    await client.$close();
  });

  test("the active one is read at each call, and an id passed reaches another", async () => {
    let working = ACME;
    const { client, api } = await device(() => ({ organizationId: working }));
    (await api.rooms.add({ id: "r1", name: "Annex" }).committed).unwrap();
    expect((await api.rooms.list()).unwrap().data).toMatchObject([
      { id: "r1", bookedBy: "ada", bookedByName: "Ada" },
    ]);
    // another organization, named by its id and nothing else
    (await api.rooms.add({ organizationId: GLOBEX, id: "g1", name: "Roof" }).committed).unwrap();
    expect((await api.rooms.list({ organizationId: GLOBEX })).unwrap().data).toMatchObject([
      { id: "g1" },
    ]);
    expect((await api.rooms.list()).unwrap().data).toHaveLength(1);
    // the person switches: the same call now means the other one
    working = GLOBEX;
    expect((await api.rooms.list()).unwrap().data).toMatchObject([{ id: "g1" }]);
    await client.$close();
  });
});
