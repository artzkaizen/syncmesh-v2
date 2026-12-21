import type { Mesh } from "@syncmesh/client";
import type { Membership } from "@syncmesh/schema";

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
    await server.access.revoke("ada", { device: stolen });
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
    await server.access.revoke("ada");
    expect(await until(() => laptop.status.get().state === "signed-out")).toBe(true);
    expect(others.status.get().state).toBe("up-to-date");

    // the app says she is back: both devices are signed in again and catch up
    time.advance(hours(1));
    await server.access.refresh("ada");
    // a device with no connection left hears it the next time it asks, which is within minutes
    const signedIn = async (device: typeof phone) => {
      const upToDate = () => device.status.get().state === "up-to-date";
      for (let asked = 0; asked < 12 && !upToDate(); asked += 1) {
        time.advance(hours(1));
        await until(upToDate, 50);
      }
      return upToDate();
    };
    expect(await signedIn(phone)).toBe(true);
    expect(await signedIn(laptop)).toBe(true);
    expect(await until(async () => (await held(phone)).length === 2)).toBe(true);
    await phone.close();
    await laptop.close();
    await others.close();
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
