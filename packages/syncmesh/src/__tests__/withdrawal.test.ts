import type { Membership } from "@syncmesh/schema";
import type { Temporal } from "@syncmesh/temporal";

import { describe, expect, test } from "bun:test";
import { createTestDevice, createTestServer } from "syncmesh/testing";

import { createTime, hours, organization, procedures, schema, until } from "./fixtures.js";

const ada = { id: "ada", name: "Ada" };
const bob = { id: "bob", name: "Bob" };
const carol = { id: "carol", name: "Carol" };
const member = (id: string): Membership => organization.membership(id, "member");

/** A server of the fixture's schema and procedures, and one of its devices. */
const serverOf = (now: () => Temporal.Instant) => createTestServer({ schema, procedures, now });
type Server = Awaited<ReturnType<typeof serverOf>>;
type Device = Awaited<ReturnType<typeof createTestDevice<typeof procedures, never, never, never>>>;

/** Takes one user out of every organization, where the test server keeps its memberships. */
const leave = (server: Server, userId: string, left: readonly Membership[] = []): void =>
  server["~testing"].members.forEach((each, token) => {
    if (each.user.id === userId)
      server["~testing"].members.set(token, { user: each.user, memberships: left });
  });

const bodies = async (device: Pick<Device, "api">, id = "acme") => {
  const read = (await device.api.notes.list({ organizationId: id })).unwrap();
  return { ids: read.data.map((note) => note.id), answered: read.answered };
};

describe("a member who is withdrawn", () => {
  for (const how of ["refresh", "revoke"] as const)
    test(`what they wrote before server.access.${how} is read by a device that first connects after it`, async () => {
      const time = createTime();
      const server = await serverOf(time.now);
      const hers = await createTestDevice(server, { user: ada, membership: member("acme") });
      const his = await createTestDevice(server, { user: bob, membership: member("acme") });
      (await hers.api.notes.add({ organizationId: "acme", id: "n1", body: "Ada's" })).unwrap();
      await server.settled();
      expect((await bodies(his)).ids).toEqual(["n1"]);

      // Ada is taken out of the organization, an hour after she wrote
      time.advance(hours(1));
      leave(server, "ada");
      if (how === "refresh") await server.access.refresh("ada");
      else (await server.access.revoke("ada")).unwrap();
      expect(await until(() => hers.status.get().state !== "up-to-date")).toBe(true);

      // Carol joins and first connects after that: the note the server accepted is hers to read
      time.advance(hours(1));
      const late = await createTestDevice(server, { user: carol, membership: member("acme") });
      expect(await until(async () => (await bodies(late)).ids.length === 1)).toBe(true);
      expect(await bodies(late)).toEqual({ ids: ["n1"], answered: "settled" });
      expect(late.status.get().state).toBe("up-to-date");
      expect(late.recovery.list()).toEqual([]);
      // and Bob, who had it, still does
      expect((await bodies(his)).ids).toEqual(["n1"]);
      // the server's own node narrowed nothing: it keeps the row of a member whose access ended,
      // and its own access, which only ever grows, still names the organization
      expect(await server.$mesh.query?.("SELECT id FROM notes")).toEqual([["n1"]]);
      const own = server.$mesh.grants.latest(server.$mesh.engine.peerId);
      expect(own?.partitions.map(String)).toContain("organization:acme");
      // not even when the app names the server's own account: that ends no access of its node
      await server.access.revoke("server");
      expect(server.$mesh.grants.latest(server.$mesh.engine.peerId)?.partitions).toEqual(
        own?.partitions,
      );
      expect(await server.$mesh.query?.("SELECT id FROM notes")).toEqual([["n1"]]);

      // what Ada writes after the withdrawal is not taken by anybody
      const after = await hers.api.notes.add({ organizationId: "acme", id: "n2", body: "late" });
      expect(after.isErr()).toBe(true);
      await hers.close();
      await his.close();
      await late.close();
      await server.close();
    });

  test("a member who leaves one organization keeps the other, and what they wrote in the first stands", async () => {
    const time = createTime();
    const server = await serverOf(time.now);
    const both = [member("acme"), member("globex")];
    const hers = await createTestDevice(server, { user: ada, memberships: both });
    (await hers.api.notes.add({ organizationId: "acme", id: "a1", body: "in acme" })).unwrap();
    (await hers.api.notes.add({ organizationId: "globex", id: "g1", body: "in globex" })).unwrap();
    await server.settled();
    const before = (await hers["~mesh"].opened).grants.latest(
      (await hers["~mesh"].opened).engine.peerId,
    );

    time.advance(hours(1));
    leave(server, "ada", [member("globex")]);
    await server.access.refresh("ada");
    // she is out of the first at once, and her own device says so before the server would
    const again = () => hers.api.notes.add.can({ organizationId: "acme", id: "a2", body: "back?" });
    expect(await until(async () => (await again()).isErr())).toBe(true);
    const refused = await hers.api.notes.add({ organizationId: "acme", id: "a2", body: "back?" });
    expect(refused.isErr() && refused.error._tag).toBe("NotAllowed");
    // the access she wrote under is still the one every device judges her earlier writes by
    const after = (await hers["~mesh"].opened).grants.latest(
      (await hers["~mesh"].opened).engine.peerId,
    );
    expect(after?.issuedAt.equals(before?.issuedAt ?? time.now())).toBe(true);
    expect(hers.status.get().state).toBe("up-to-date");
    (await hers.api.notes.add({ organizationId: "globex", id: "g2", body: "still in" })).unwrap();
    await server.settled();

    time.advance(hours(1));
    const late = await createTestDevice(server, { user: carol, memberships: both });
    expect(await until(async () => (await bodies(late)).ids.length === 1)).toBe(true);
    expect(await bodies(late)).toEqual({ ids: ["a1"], answered: "settled" });
    expect(await until(async () => (await bodies(late, "globex")).ids.length === 2)).toBe(true);
    expect(late.status.get().state).toBe("up-to-date");
    expect(late.recovery.list()).toEqual([]);
    await hers.close();
    await late.close();
    await server.close();
  });

  test("a late reader sees earlier writes after the writer leaves one organization and joins another", async () => {
    const time = createTime();
    const server = await serverOf(time.now);
    const both = [member("acme"), member("globex")];
    const hers = await createTestDevice(server, { user: ada, memberships: both });
    const mesh = await hers["~mesh"].opened;
    const device = mesh.engine.peerId;
    try {
      (await hers.api.notes.add({ organizationId: "acme", id: "a1", body: "before" })).unwrap();
      await server.settled();
      expect(await server.$mesh.query?.("SELECT id FROM notes")).toEqual([["a1"]]);

      time.advance(hours(1));
      leave(server, ada.id, [member("globex")]);
      await server.access.refresh(ada.id);
      const again = () =>
        hers.api.notes.add.can({ organizationId: "acme", id: "a2", body: "after" });
      expect(await until(async () => (await again()).isErr())).toBe(true);
      time.advance(hours(1));
      leave(server, ada.id, [member("globex"), member("initech")]);
      await server.access.refresh(ada.id);
      expect(
        await until(() => mesh.grants.latest(device)?.issuedAt.equals(time.now()) === true),
      ).toBe(true);
      expect(mesh.grants.latest(device)?.partitions.map(String)).toContain("organization:initech");
      const denied = await again();
      expect(denied.isErr() && denied.error._tag).toBe("NotAllowed");
      (await hers.api.notes.add({ organizationId: "globex", id: "g1", body: "after" })).unwrap();
      await server.settled();

      const late = await createTestDevice(server, { user: carol, memberships: both });
      try {
        await server.settled();
        expect(await bodies(late)).toEqual({ ids: ["a1"], answered: "settled" });
        expect(await bodies(late, "globex")).toEqual({ ids: ["g1"], answered: "settled" });
        expect(late.recovery.list()).toEqual([]);
      } finally {
        await late.close();
      }
    } finally {
      await hers.close();
      await server.close();
    }
  });
});
