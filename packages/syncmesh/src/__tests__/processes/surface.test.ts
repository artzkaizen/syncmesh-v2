import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";

import type { Served, World } from "./world.js";

import { PG, createWorld, until } from "./world.js";

const listedIds = z.array(z.object({ id: z.string() }));

/** The same server from either of its processes, whoever is asked and however. */
describe.if(PG !== "")("two processes of one server", () => {
  let world: World;
  let owner: Served;
  let other: Served;
  beforeAll(async () => {
    world = await createWorld();
    owner = await world.start();
    other = await world.start();
    await world.member("ada", "acme", "admin");
    await world.member("bob");
  }, 60_000);
  afterAll(() => world.close(), 60_000);

  const both = () => [owner, other];
  const asked = (
    served: Served,
    path: string,
    { headers, ...init }: { method?: string; body?: string; headers?: Record<string, string> } = {},
  ) =>
    fetch(`${served.base}${path}`, {
      ...init,
      headers: { authorization: "Bearer ada", ...headers },
    });

  test("one runs sync, and the other knows it", () => {
    expect(owner.owns()).toBe(true);
    expect(other.owns()).toBe(false);
    expect(other.log.some((entry) => entry.message?.includes(owner.base) === true)).toBe(true);
  });

  test("every `.http` route, the document and the statuses are the same", async () => {
    const seen = [];
    for (const [at, served] of both().entries()) {
      const id = `http-${String(at)}`;
      const added = await asked(served, "/api/organizations/acme/notes", {
        method: "POST",
        body: JSON.stringify({ id, body: "over http" }),
      });
      expect([added.status, await added.json()]).toEqual([200, { id }]);
      const listed = await asked(served, "/api/organizations/acme/notes");
      const refused = await asked(served, "/api/organizations/other/notes");
      const nobody = await fetch(`${served.base}/api/organizations/acme/notes`);
      const wrong = await asked(served, "/api/organizations/acme/notes", {
        method: "POST",
        body: "{}",
      });
      const document = await asked(served, "/api/openapi.json");
      seen.push({
        listed: listedIds.parse(await listed.json()).some((note) => note.id === id),
        refused: [refused.status, await refused.json()],
        nobody: [nobody.status, await nobody.json()],
        wrong: [wrong.status, await wrong.json()],
        document: [document.status, await document.json()],
        type: document.headers.get("content-type"),
      });
    }
    expect(seen[0]?.listed).toBe(true);
    expect(seen[0]?.nobody[0]).toBe(401);
    expect(seen[1]).toEqual(seen[0]);
  });

  test("a page of another origin is turned away by both, and the server's own is not", async () => {
    for (const served of both()) {
      const from = async (origin: string) => {
        const path = "/api/organizations/acme/notes";
        const id = crypto.randomUUID();
        const init = {
          method: "POST",
          body: JSON.stringify({ id, body: "x" }),
          headers: { origin },
        };
        return (await asked(served, path, init)).status;
      };
      expect(await from("https://evil.example")).toBe(403);
      // its own origin is the process the page was served from, not the one that answers
      expect(await from(served.base)).toBe(200);
      const socket = (origin: string) =>
        new Promise((resolve) => {
          const dialled: WebSocket = Reflect.construct(WebSocket, [
            `${served.base.replace("http", "ws")}/sync/organization:acme`,
            { headers: { authorization: "Bearer ada", origin } },
          ]);
          dialled.addEventListener("open", () => {
            dialled.close();
            resolve("opened");
          });
          dialled.addEventListener("error", () => resolve("refused"));
        });
      expect(await socket("https://evil.example")).toBe("refused");
      expect(await socket(served.base)).toBe("opened");
    }
  });

  test("server.api, server.as and `.can` give the same results", async () => {
    for (const [at, served] of both().entries()) {
      const input = { organizationId: "acme", id: `own-${String(at)}`, body: "as bob" };
      const written = await served.own("call", { as: "bob", call: "add", input });
      expect(written).toMatchObject({
        accepted: true,
        status: "accepted",
        partition: { organizationId: "acme" },
        changes: [{ table: "notes", kind: "insert", key: input.id }],
      });
      const next = { ...input, id: `${input.id}-next` };
      expect(await served.own("call", { as: "bob", call: "can", input: next })).toEqual({
        allowed: true,
      });
      expect(await served.own("call", { as: "eve", call: "can", input: next })).toEqual({
        allowed: false,
      });
      // a rule refuses him the delete, and the failure is the same value under the same tag
      expect(await served.own("call", { as: "bob", call: "remove", input })).toMatchObject({
        tag: "NotAllowed",
      });
      expect(await served.own("call", { call: "remove", input })).toMatchObject({ accepted: true });
      const listed = await served.own("call", { call: "list", input });
      expect(listed.answered).toBe("settled");
    }
  });

  test("a `.server()` body runs where sync does, whichever process is called", async () => {
    for (const served of both()) {
      const input = { organizationId: "acme", id: "free" };
      expect(await served.own("call", { as: "ada", call: "ranBy", input })).toEqual({
        pid: owner.running.pid,
        user: "ada",
      });
      const taken = { organizationId: "acme", id: "taken" };
      expect(await served.own("call", { as: "ada", call: "ranBy", input: taken })).toEqual({
        tag: "Taken",
        message: "that name is taken",
      });
    }
  });

  test("a device enrols, writes and is revoked through either", async () => {
    const hers = await world.device("ada", () => owner.port);
    const his = await world.device("bob", () => other.port);
    const about = { organizationId: "acme" };
    for (const [at, device] of [hers, his].entries()) {
      const id = `device-${String(at)}`;
      const write = (await device.api.notes.add({ ...about, id, body: "from a device" })).unwrap();
      expect((await write.accepted({ within: { seconds: 10 } })).isOk()).toBe(true);
    }
    const ids = async (device: typeof hers) =>
      (await device.api.notes.list(about)).unwrap().data.map((note) => note.id);
    expect(await until(async () => (await ids(hers)).includes("device-1"))).toBe(true);
    expect(await until(async () => (await ids(his)).includes("device-0"))).toBe(true);
    // a device's own `.server()` call goes over HTTP, through the process it is connected to
    const ran = await his.api.notes.ranBy({ ...about, name: "free" });
    expect(ran.unwrap()).toEqual({ pid: owner.running.pid, user: "bob" });

    // revoked in the process that does not run sync, ended on the device connected to it
    expect(await other.own("revoke/bob", {})).toEqual({ ended: true });
    const after = await fetch(`${owner.base}/api/organizations/acme/notes`, {
      headers: { authorization: "Bearer bob" },
    });
    expect(after.status).toBe(401);
    const knock = (await his.api.notes.add({ ...about, id: "late", body: "after" })).isErr();
    expect(knock || !(await until(async () => (await ids(hers)).includes("late"), 1500))).toBe(
      true,
    );
  });

  test("a call asked again under its request id is answered once, whichever process is asked again", async () => {
    const again = (served: Served) =>
      asked(served, "/api/organizations/acme/notes", {
        method: "POST",
        body: JSON.stringify({ id: "once", body: "asked twice" }),
        headers: { "x-syncmesh-request-id": "the-same-call" },
      });
    const first = await again(other);
    const second = await again(owner);
    expect([first.status, await first.json()]).toEqual([200, { id: "once" }]);
    // run twice, the second would have been refused: the key is taken
    expect([second.status, await second.json()]).toEqual([200, { id: "once" }]);
  });

  test("a file put through one process is read through the other", async () => {
    await world.member("cid");
    const [near, far] = await Promise.all([
      world.device("ada", () => other.port),
      world.device("cid", () => owner.port),
    ]);
    const bytes = new Uint8Array(300_000).map((_, at) => at % 251);
    const put = (await near.client.files.put(bytes)).unwrap();
    let got: Uint8Array | undefined;
    expect(
      await until(async () => {
        got = (await far.client.files.get(put)).unwrapOr(undefined);
        return got !== undefined;
      }),
    ).toBe(true);
    expect(got).toEqual(bytes);
  });

  test("server.status is the running server's in both", async () => {
    expect(await until(async () => (await other.own("status")).state === "running")).toBe(true);
    expect(await other.own("status")).toEqual(await owner.own("status"));
  });

  test("no write skipped the check of its run", async () => {
    const written = await world.written();
    for (const table of [
      "syncmesh.events",
      "syncmesh.grants",
      "syncmesh.blobs",
      "syncmesh_answers",
      "_device",
      "notes",
    ])
      expect(written).toContain(table);
    expect(await world.audited()).toEqual({ refused: 0, unwatched: "members" });
  });
});
