import type { Mesh } from "@syncmesh/client";
import type { Membership } from "@syncmesh/schema";

import { revokedAt } from "@syncmesh/engine";
import { Temporal } from "@syncmesh/temporal";
import { describe, expect, test } from "bun:test";
import { createTestDevice, createTestServer } from "syncmesh/testing";

import { openTestDevice } from "../test-device.js";
import { T0, createTime, hours, organization, procedures, schema, until } from "./fixtures.js";

const ada = { id: "ada", name: "Ada" };
const ben = { id: "ben", name: "Ben" };
const member = (id: string): Membership => organization.membership(id, "member");

/** The ids of the notes a device's own database holds, whoever may read them. */
const held = async (device: {
  readonly "~mesh": { readonly opened: Promise<Pick<Mesh, "query">> };
}) =>
  ((await (await device["~mesh"].opened).query?.('select "id" from "notes" order by "id"')) ?? [])
    .flat()
    .map(String);

/**
 * The partitions the server's record still gives a device: what its access names, less where the
 * server has ended it since. The access itself is kept as signed, because it is what the device's
 * earlier writes are judged by.
 */
const given = (
  server: { readonly $mesh: Pick<Mesh, "grants" | "engine"> },
  device: Parameters<Mesh["grants"]["latest"]>[0],
): readonly string[] => {
  const held = server.$mesh.grants.latest(device);
  if (held === undefined) return [];
  return held.partitions.filter((partition) => {
    const at = revokedAt(server.$mesh.engine, partition, device);
    return at === undefined || Temporal.Instant.compare(held.issuedAt, at) > 0;
  });
};

describe("access a device keeps by itself", () => {
  test("it is renewed when half its lifetime has passed, long before it lapses", async () => {
    const time = createTime();
    const server = await createTestServer({ schema, procedures, now: time.now });
    const phone = openTestDevice(
      server,
      { user: ada, membership: member("acme") },
      { schedule: time.schedule },
    );
    const mesh = await phone["~mesh"].opened;
    const self = mesh.engine.peerId;
    expect(await until(() => phone.status.get().state === "up-to-date")).toBe(true);
    const first = mesh.grants.latest(self);
    // seven days when the app says nothing
    expect(first?.issuedAt.until(first.expiresAt).total("hours")).toBe(168);

    // three days on: nothing is due, and nothing was asked
    time.advance(hours(72));
    await until(() => false, 20);
    expect(mesh.grants.latest(self)?.issuedAt.equals(T0)).toBe(true);

    // past half its lifetime: the device asks without being asked, and holds a fresh one
    time.advance(hours(13));
    expect(await until(() => mesh.grants.latest(self)?.issuedAt.equals(T0) === false)).toBe(true);
    const renewed = mesh.grants.latest(self);
    expect(renewed?.issuedAt.equals(T0.add(hours(85)))).toBe(true);
    expect(renewed?.expiresAt.equals(T0.add(hours(85 + 168)))).toBe(true);
    // renewed while the one it replaces still had days left
    expect(first !== undefined && time.now().until(first.expiresAt).total("hours")).toBe(83);
    await phone.close();
    await server.close();
  });

  test("access that lapsed with no server in reach still lets the device write", async () => {
    const time = createTime();
    const server = await createTestServer({ schema, procedures, now: time.now });
    let online = true;
    const phone = openTestDevice(
      server,
      { user: ada, membership: member("acme") },
      { schedule: time.schedule, reachable: () => online },
    );
    const mesh = await phone["~mesh"].opened;
    const self = mesh.engine.peerId;
    expect(await until(() => phone.status.get().state === "up-to-date")).toBe(true);
    (await phone.api.notes.add({ organizationId: "acme", id: "early", body: "in reach" })).unwrap();
    await server.settled();

    // the server goes out of reach, and stays there for longer than the access lasts
    online = false;
    for (const link of mesh.transports.list()) link.wake?.();
    expect(await until(() => phone.status.get().state === "offline")).toBe(true);
    time.advance(hours(8 * 24));
    // every renewal it tried failed, and what it holds has run out
    await until(() => false, 20);
    expect(mesh.grants.get(self)).toBeUndefined();
    expect(mesh.grants.latest(self)?.expiresAt.equals(T0.add(hours(168)))).toBe(true);

    // no timer and no missing server blocks a write (plan/api-redesign-rules.md, section 11)
    const late = await phone.api.notes.add({ organizationId: "acme", id: "late", body: "lapsed" });
    expect(late.isOk()).toBe(true);
    expect(phone.auth.user).toEqual({ id: "ada", name: "Ada", role: "member" });
    expect(phone.status.get().state).toBe("offline");
    expect(await held(phone)).toEqual(["early", "late"]);
    expect((await phone.api.notes.remove.can({ organizationId: "acme", id: "late" })).isErr()).toBe(
      true,
    );

    // back in reach: it renews by itself, and what it wrote meanwhile is taken
    online = true;
    time.advance(hours(1));
    expect(await until(() => mesh.grants.get(self) !== undefined)).toBe(true);
    for (const link of mesh.transports.list()) link.wake?.();
    const onServer = async () =>
      ((await server.$mesh.query?.('select "id" from "notes" order by "id"')) ?? []).flat();
    expect(await until(async () => (await onServer()).includes("late"))).toBe(true);
    await phone.close();
    await server.close();
  });
});

describe("server.access", () => {
  test("refresh narrows a device to what its user still belongs to, at once", async () => {
    const time = createTime();
    const server = await createTestServer({ schema, procedures, now: time.now });
    const membership = { user: ada, memberships: [member("acme"), member("globex")] };
    const others = await createTestDevice(server, {
      user: ben,
      memberships: [member("acme"), member("globex")],
    });
    const phone = await createTestDevice(server, membership);
    (await others.api.notes.add({ organizationId: "acme", id: "a1", body: "acme's" })).unwrap();
    (await others.api.notes.add({ organizationId: "globex", id: "g1", body: "globex's" })).unwrap();
    expect(await until(async () => (await held(phone)).length === 2)).toBe(true);

    // Ada leaves globex, where the app keeps its memberships, and the app says so
    server["~testing"].members.forEach((each, token) => {
      if (each.user.id === "ada")
        server["~testing"].members.set(token, { user: ada, memberships: [member("acme")] });
    });
    time.advance(hours(1));
    await server.access.refresh("ada");

    // the rows she may no longer read are gone from her device, and the rest still sync
    expect(await until(async () => (await held(phone)).join() === "a1")).toBe(true);
    expect((await phone.api.notes.list({ organizationId: "globex" })).unwrap().data).toEqual([]);
    (await others.api.notes.add({ organizationId: "acme", id: "a2", body: "still hers" })).unwrap();
    (await others.api.notes.add({ organizationId: "globex", id: "g2", body: "not hers" })).unwrap();
    expect(await until(async () => (await held(phone)).join() === "a1,a2")).toBe(true);
    expect(phone.status.get().state).toBe("up-to-date");
    await phone.close();
    await others.close();
    await server.close();
  });

  test("refresh hands a device its user's new role, and the rules judge by it", async () => {
    const time = createTime();
    const server = await createTestServer({ schema, procedures, now: time.now });
    const phone = await createTestDevice(server, {
      user: ada,
      membership: organization.membership("acme", "admin"),
    });
    (await phone.api.notes.add({ organizationId: "acme", id: "n1", body: "hers" })).unwrap();
    expect((await phone.api.notes.remove.can({ organizationId: "acme", id: "n1" })).isOk()).toBe(
      true,
    );
    server["~testing"].members.forEach((_each, token) =>
      server["~testing"].members.set(token, { user: ada, membership: member("acme") }),
    );
    time.advance(hours(1));
    await server.access.refresh("ada");
    expect(await until(() => phone.auth.user?.role === "member")).toBe(true);
    expect((await phone.api.notes.remove.can({ organizationId: "acme", id: "n1" })).isErr()).toBe(
      true,
    );
    await phone.close();
    await server.close();
  });

  test("revoke ends a user's access on every device, or on the one named", async () => {
    const time = createTime();
    const server = await createTestServer({ schema, procedures, now: time.now });
    const who = { user: ada, membership: member("acme") };
    const others = await createTestDevice(server, { user: ben, membership: member("acme") });
    const phone = openTestDevice(server, who, { schedule: time.schedule });
    const laptop = openTestDevice(server, who, { schedule: time.schedule });
    expect(await until(() => phone.status.get().state === "up-to-date")).toBe(true);
    expect(await until(() => laptop.status.get().state === "up-to-date")).toBe(true);
    (await others.api.notes.add({ organizationId: "acme", id: "b1", body: "Ben's" })).unwrap();
    (await phone.api.notes.add({ organizationId: "acme", id: "a1", body: "Ada's" })).unwrap();
    expect(await until(async () => (await held(laptop)).length === 2)).toBe(true);
    expect(await until(async () => (await held(phone)).length === 2)).toBe(true);

    // the phone alone
    time.advance(hours(1));
    const stolen = (await phone["~mesh"].opened).engine.peerId;
    (await server.access.revoke("ada", { device: stolen })).unwrap();
    expect(await until(() => phone.status.get().state === "signed-out")).toBe(true);
    expect(phone.status.get().message).toContain("ended this device's access");
    // what others wrote is gone from it; its own write it keeps, and reads none of it
    expect(await until(async () => (await held(phone)).join() === "a1")).toBe(true);
    expect((await phone.api.notes.list({ organizationId: "acme" })).unwrap().data).toEqual([]);
    expect((await phone["~mesh"].opened).transports.list()).toEqual([]);
    // asking again does not let it back in: only the app saying so does
    await phone.auth.refresh();
    expect(phone.status.get().state).toBe("signed-out");
    expect(laptop.status.get().state).toBe("up-to-date");

    // every device
    time.advance(hours(1));
    (await server.access.revoke("ada")).unwrap();
    expect(await until(() => laptop.status.get().state === "signed-out")).toBe(true);
    expect(others.status.get().state).toBe("up-to-date");

    // re-issuing for her does not undo it: a revocation is not a membership that ended
    time.advance(hours(1));
    await server.access.refresh("ada");
    for (let asked = 0; asked < 6; asked += 1) {
      time.advance(hours(1));
      await until(() => false, 20);
    }
    expect(phone.status.get().state).toBe("signed-out");
    expect(laptop.status.get().state).toBe("signed-out");
    expect(given(server, stolen)).toEqual([]);
    await phone.close();
    await laptop.close();
    await others.close();
    await server.close();
  });

  test("a revoked user who signs in on a new device is signed nothing there, and reads nothing", async () => {
    const time = createTime();
    const server = await createTestServer({ schema, procedures, now: time.now });
    const who = { user: ada, membership: member("acme") };
    const others = await createTestDevice(server, { user: ben, membership: member("acme") });
    (await others.api.notes.add({ organizationId: "acme", id: "b1", body: "Ben's" })).unwrap();
    const phone = openTestDevice(server, who, { schedule: time.schedule });
    expect(await until(async () => (await held(phone)).length === 1)).toBe(true);
    time.advance(hours(1));
    (await server.access.revoke("ada")).unwrap();
    expect(await until(() => phone.status.get().state === "signed-out")).toBe(true);

    // a private window: her session and her membership are what they were
    const window = openTestDevice(server, who, { schedule: time.schedule });
    expect(await until(() => window.status.get().state === "signed-out")).toBe(true);
    expect(window.status.get().message).toContain("ended this device's access");
    const mesh = await window["~mesh"].opened;
    expect(given(server, mesh.engine.peerId)).toEqual([]);
    expect(mesh.transports.list()).toEqual([]);
    expect(await held(window)).toEqual([]);
    expect((await window.api.notes.list({ organizationId: "acme" })).unwrap().data).toEqual([]);
    // asking again, a re-issue, and a day of renewals change nothing
    await window.auth.refresh();
    await server.access.refresh("ada");
    for (let asked = 0; asked < 24; asked += 1) {
      time.advance(hours(1));
      await until(() => false, 10);
    }
    expect(given(server, mesh.engine.peerId)).toEqual([]);
    expect(await held(window)).toEqual([]);
    expect(others.status.get().state).toBe("up-to-date");
    await phone.close();
    await window.close();
    await others.close();
    await server.close();
  });

  test("a revoked device is not let back in by a re-issue, a new membership, or its own asking", async () => {
    const time = createTime();
    const server = await createTestServer({ schema, procedures, now: time.now });
    const who = { user: ada, membership: member("acme") };
    const phone = openTestDevice(server, who, { schedule: time.schedule });
    const laptop = openTestDevice(server, who, { schedule: time.schedule });
    expect(await until(() => phone.status.get().state === "up-to-date")).toBe(true);
    expect(await until(() => laptop.status.get().state === "up-to-date")).toBe(true);
    const stolen = (await phone["~mesh"].opened).engine.peerId;
    time.advance(hours(1));
    (await server.access.revoke("ada", { device: stolen })).unwrap();
    expect(await until(() => phone.status.get().state === "signed-out")).toBe(true);

    // she makes an organization, and the auth adapter re-issues for everybody its answer names
    server["~testing"].members.forEach((each, token) => {
      if (each.user.id === "ada")
        server["~testing"].members.set(token, {
          user: ada,
          memberships: [member("acme"), member("globex")],
        });
    });
    time.advance(hours(1));
    await server.access.refresh("ada");
    expect(await until(() => laptop.status.get().state === "up-to-date")).toBe(true);
    const signed = () => given(server, stolen);
    expect(signed()).toEqual([]);
    // the phone asks again by itself, every few minutes, for a day: still nothing, old or new
    await phone.auth.refresh();
    for (let asked = 0; asked < 24; asked += 1) {
      time.advance(hours(1));
      await until(() => false, 10);
    }
    expect(signed()).toEqual([]);
    expect(phone.status.get().state).toBe("signed-out");
    expect((await phone["~mesh"].opened).transports.list()).toEqual([]);
    // the laptop was never revoked, and holds both
    const kept = (await laptop["~mesh"].opened).engine.peerId;
    expect(given(server, kept)).toEqual(["organization:acme", "organization:globex"]);
    await phone.close();
    await laptop.close();
    await server.close();
  });
});

describe("a session that ends", () => {
  test("is heard at once: the device whose session is gone is signed out, and one whose session lives carries on", async () => {
    const time = createTime();
    const server = await createTestServer({ schema, procedures, now: time.now });
    const who = { user: ada, membership: member("acme") };
    const phone = openTestDevice(server, who, { schedule: time.schedule });
    expect(await until(() => phone.status.get().state === "up-to-date")).toBe(true);
    const laptop = openTestDevice(server, who, { schedule: time.schedule });
    expect(await until(() => laptop.status.get().state === "up-to-date")).toBe(true);
    (await laptop.api.notes.add({ organizationId: "acme", id: "n1", body: "kept" })).unwrap();
    expect(await until(async () => (await held(phone)).length === 1)).toBe(true);

    // the phone's session ends where sessions are kept (revoked, or its user banned), and the
    // auth adapter says so; no clock moves, so nothing here is a renewal coming due
    const [phoneToken] = server["~testing"].members.keys();
    if (phoneToken === undefined) throw new Error("the phone has no session");
    server["~testing"].members.delete(phoneToken);
    await server["~testing"].recheck("ada");
    expect(await until(() => phone.status.get().state === "signed-out")).toBe(true);
    expect(phone.auth.user).toBeUndefined();
    expect((await phone["~mesh"].opened).transports.list()).toEqual([]);

    // the laptop's session lives: it was hung up on, asked again, and is back with what it held
    expect(await until(() => laptop.status.get().state === "up-to-date")).toBe(true);
    expect(laptop.auth.user?.id).toBe("ada");
    expect(await held(laptop)).toEqual(["n1"]);
    (await laptop.api.notes.add({ organizationId: "acme", id: "n2", body: "after" })).unwrap();
    await until(async () => {
      const rows = (await server.$mesh.query?.('select "id" from "notes" order by "id"')) ?? [];
      return rows.length === 2;
    });
    expect(await server.$mesh.query?.('select "id" from "notes" order by "id"')).toEqual([
      ["n1"],
      ["n2"],
    ]);
    await phone.close();
    await laptop.close();
    await server.close();
  });
});

describe("whose device a device is", () => {
  test("a signed-in member who names somebody else's device does not take it over", async () => {
    const server = await createTestServer({ schema, procedures });
    const phone = await createTestDevice(server, { user: ada, membership: member("acme") });
    const hers = (await phone["~mesh"].opened).engine.peerId;
    // Mal belongs to the same organization, and reads the phone's id off any note it wrote
    const mal = { id: "mal", name: "Mal" };
    server["~testing"].members.set("mal-token", { user: mal, membership: member("acme") });
    const forged = await server.handler(
      new Request("http://localhost/sync/access", {
        method: "POST",
        headers: { authorization: "Bearer mal-token", "content-type": "application/json" },
        body: JSON.stringify({ device: hers }),
      }),
    );
    expect(forged.status).toBe(428);
    await until(() => false, 20);
    // the server still holds the phone as Ada's, and the phone still writes as her
    expect(server.$mesh.grants.latest(hers)?.account).toBe("ada");
    expect(phone.auth.user?.id).toBe("ada");
    (await phone.api.notes.add({ organizationId: "acme", id: "n1", body: "still hers" })).unwrap();
    await server.settled();
    const authors = await server.$mesh.query?.('select "authorId" from "notes"');
    expect(authors).toEqual([["ada"]]);
    await phone.close();
    await server.close();
  });
});

describe("a device nobody is signed in on", () => {
  test("reads signed-out, signs in when asked to look again, and signs out for good when told", async () => {
    const server = await createTestServer({ schema, procedures });
    const tablet = openTestDevice(server, undefined);
    await tablet["~mesh"].opened;
    expect(await until(() => tablet.status.get().state === "signed-out")).toBe(true);
    expect(tablet.auth.user).toBeUndefined();
    const unsigned = await tablet.api.notes.add({ organizationId: "acme", id: "x", body: "x" });
    expect(unsigned.isErr() && unsigned.error._tag).toBe("SignedOut");

    // somebody signs in with the app's own sign-in, and the client is told to look again
    for (const token of server["~testing"].members.keys()) server["~testing"].members.delete(token);
    const signedIn = openTestDevice(server, { user: ada, membership: member("acme") });
    await signedIn["~mesh"].opened;
    expect(await until(() => signedIn.status.get().state === "up-to-date")).toBe(true);
    expect(signedIn.auth.user?.id).toBe("ada");

    await signedIn.auth.signOut();
    expect(signedIn.status.get().state).toBe("signed-out");
    expect(signedIn.auth.user).toBeUndefined();
    expect((await signedIn["~mesh"].opened).transports.list()).toEqual([]);
    // and back, by the same call a sign-in makes
    await signedIn.auth.refresh();
    expect(await until(() => signedIn.status.get().state === "up-to-date")).toBe(true);
    await tablet.close();
    await signedIn.close();
    await server.close();
  });
});
