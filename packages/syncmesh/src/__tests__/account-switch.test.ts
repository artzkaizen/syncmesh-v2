import type { Mesh } from "@syncmesh/client";
import type { Membership } from "@syncmesh/schema";

import { describe, expect, test } from "bun:test";
import { createTestDevice, createTestServer } from "syncmesh/testing";

import { organization, procedures, schema, until } from "./fixtures.js";

const ada = { id: "ada", name: "Ada" };
const eve = { id: "eve", name: "Eve" };
const carol = { id: "carol", name: "Carol" };
const member = (id: string): Membership => organization.membership(id, "member");

/** The one session a test's only device signs in with. */
const onlySession = (server: {
  readonly "~testing": { readonly members: ReadonlyMap<string, object> };
}): string => {
  const [session] = server["~testing"].members.keys();
  if (session === undefined) throw new Error("the tablet has no session");
  return session;
};

/** Whoever the server holds each device key for, by account. */
const holders = (server: { readonly $mesh: Pick<Mesh, "grants" | "engine"> }) =>
  server.$mesh.grants
    .all()
    .filter((held) => held.device !== server.$mesh.engine.peerId)
    .map((held) => ({ device: held.device, account: held.account }))
    .sort((a, b) => a.account.localeCompare(b.account));

describe("one person's device key is never signed for another", () => {
  for (const evesOrg of ["globex", "acme"])
    test(`a sign-in over a live session, by a member of ${evesOrg}, leaves the last person's key theirs`, async () => {
      const server = await createTestServer({ schema, procedures });
      const { members } = server["~testing"];
      const tablet = await createTestDevice(server, { user: ada, membership: member("acme") });
      (await tablet.api.notes.add({ organizationId: "acme", id: "n1", body: "Ada's" })).unwrap();
      await server.settled();
      const adasKey = (await tablet["~mesh"].opened).engine.peerId;

      // Eve signs in over Ada, with no sign-out between: the session is hers from here
      members.set(onlySession(server), { user: eve, membership: member(evesOrg) });
      await tablet.auth.refresh();
      expect(await until(() => tablet.auth.user?.id === "eve")).toBe(true);

      expect(server.$mesh.grants.latest(adasKey)?.account).toBe("ada");
      // Eve works in her own copy, under her own key
      const evesKey = (await tablet["~mesh"].opened).engine.peerId;
      expect(evesKey).not.toBe(adasKey);
      expect(server.$mesh.grants.latest(evesKey)?.account).toBe("eve");

      // what Ada wrote is still judged as hers by a device that first connects now
      const late = await createTestDevice(server, { user: carol, membership: member("acme") });
      expect(await until(() => late.status.get().state === "up-to-date")).toBe(true);
      const read = (await late.api.notes.list({ organizationId: "acme" })).unwrap();
      expect(read.data.map((note) => note.id)).toEqual(["n1"]);
      await tablet.close();
      await late.close();
      await server.close();
    });

  test("sign-out, then somebody else: the copy nobody is signed in on never names its key to the server", async () => {
    const server = await createTestServer({ schema, procedures });
    const { members } = server["~testing"];
    const tablet = await createTestDevice(server, { user: ada, membership: member("acme") });
    const adasKey = (await tablet["~mesh"].opened).engine.peerId;
    const session = onlySession(server);

    members.delete(session);
    await tablet.auth.refresh();
    expect(await until(() => tablet.status.get().state === "signed-out")).toBe(true);
    const nobodysKey = (await tablet["~mesh"].opened).engine.peerId;
    expect(nobodysKey).not.toBe(adasKey);

    members.set(session, { user: eve, membership: member("acme") });
    await tablet.auth.refresh();
    expect(await until(() => tablet.auth.user?.id === "eve")).toBe(true);
    expect(await until(() => tablet.status.get().state === "up-to-date")).toBe(true);
    const evesKey = (await tablet["~mesh"].opened).engine.peerId;

    // two keys, each its own person's; the one nobody owns was signed for nobody
    expect(holders(server)).toEqual([
      { device: adasKey, account: "ada" },
      { device: evesKey, account: "eve" },
    ]);
    expect(server.$mesh.grants.latest(nobodysKey)).toBeUndefined();
    await tablet.close();
    await server.close();
  });

  test("the same person returning signs in again on the copy and the key they left", async () => {
    const server = await createTestServer({ schema, procedures });
    const { members } = server["~testing"];
    const tablet = await createTestDevice(server, { user: ada, membership: member("acme") });
    (await tablet.api.notes.add({ organizationId: "acme", id: "n1", body: "Ada's" })).unwrap();
    await server.settled();
    const adasKey = (await tablet["~mesh"].opened).engine.peerId;
    const session = onlySession(server);
    const hers = members.get(session);

    members.delete(session);
    await tablet.auth.refresh();
    expect(await until(() => tablet.status.get().state === "signed-out")).toBe(true);
    if (hers !== undefined) members.set(session, hers);
    await tablet.auth.refresh();
    expect(await until(() => tablet.auth.user?.id === "ada")).toBe(true);
    expect(await until(() => tablet.status.get().state === "up-to-date")).toBe(true);

    expect((await tablet["~mesh"].opened).engine.peerId).toBe(adasKey);
    expect(holders(server)).toEqual([{ device: adasKey, account: "ada" }]);
    (await tablet.api.notes.add({ organizationId: "acme", id: "n2", body: "back" })).unwrap();
    await server.settled();
    const read = (await tablet.api.notes.list({ organizationId: "acme" })).unwrap();
    expect(read.data.map((note) => note.id)).toEqual(["n1", "n2"]);
    await tablet.close();
    await server.close();
  });

  test("a switch there and back: each person's key stays theirs, and each finds their own copy", async () => {
    const server = await createTestServer({ schema, procedures });
    const { members } = server["~testing"];
    const tablet = await createTestDevice(server, { user: ada, membership: member("acme") });
    const adasKey = (await tablet["~mesh"].opened).engine.peerId;
    const session = onlySession(server);
    const hers = members.get(session);

    members.set(session, { user: eve, membership: member("acme") });
    await tablet.auth.refresh();
    expect(await until(() => tablet.auth.user?.id === "eve")).toBe(true);
    const evesKey = (await tablet["~mesh"].opened).engine.peerId;
    // and Ada over Eve, again with no sign-out
    if (hers !== undefined) members.set(session, hers);
    await tablet.auth.refresh();
    expect(await until(() => tablet.auth.user?.id === "ada")).toBe(true);
    expect((await tablet["~mesh"].opened).engine.peerId).toBe(adasKey);
    expect(await until(() => tablet.status.get().state === "up-to-date")).toBe(true);

    expect(holders(server)).toEqual([
      { device: adasKey, account: "ada" },
      { device: evesKey, account: "eve" },
    ]);
    await tablet.close();
    await server.close();
  });
});
