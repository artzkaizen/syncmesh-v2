import type { Membership } from "@syncmesh/schema";

import { describe, expect, test } from "bun:test";
import { createTestDevice, createTestServer } from "syncmesh/testing";

import { openTestDevice } from "../test-device.js";
import { createTime, hours, organization, procedures, schema, until } from "./fixtures.js";

const ada = { id: "ada", name: "Ada" };
const ben = { id: "ben", name: "Ben" };
const member = (id: string): Membership => organization.membership(id, "member");

describe("how far a read was answered", () => {
  test("settled only for an organization this device's access names and has caught up on", async () => {
    const server = await createTestServer({ schema, procedures });
    // a member of one, an admin of another: access carries one role, so it names one of them
    const phone = await createTestDevice(server, {
      user: ada,
      memberships: [member("acme"), organization.membership("globex", "admin")],
    });
    const others = await createTestDevice(server, { user: ben, membership: member("initech") });
    (await others.api.notes.add({ organizationId: "initech", id: "i1", body: "theirs" })).unwrap();
    await server.settled();

    const hers = (await phone.api.notes.list({ organizationId: "acme" })).unwrap();
    expect(hers).toEqual({ data: [], answered: "settled" });
    // one she belongs to and this device does not sync: nothing here can say it is empty
    const unsynced = (await phone.api.notes.list({ organizationId: "globex" })).unwrap();
    expect(unsynced).toEqual({ data: [], answered: "local" });
    // one she is not in at all
    const foreign = (await phone.api.notes.list({ organizationId: "initech" })).unwrap();
    expect(foreign).toEqual({ data: [], answered: "local" });
    await phone.close();
    await others.close();
    await server.close();
  });

  test("enrolled, with a sync connection that never opens: a read stays local however long it waits", async () => {
    const server = await createTestServer({ schema, procedures });
    const others = await createTestDevice(server, { user: ben, membership: member("acme") });
    (
      await others.api.notes.add({ organizationId: "acme", id: "a1", body: "on the server" })
    ).unwrap();
    await server.settled();
    // enrolment answers over HTTP; the connection the rows would come over does not open
    const phone = openTestDevice(
      server,
      { user: ada, membership: member("acme") },
      { connects: () => false },
    );
    await phone["~mesh"].opened;
    await phone.auth.refresh();
    expect(phone.auth.user?.id).toBe("ada");
    // past the second a connection is given before its silence stops holding the device up
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const read = (await phone.api.notes.list({ organizationId: "acme" })).unwrap();
    expect(read).toEqual({ data: [], answered: "local" });
    await phone.close();
    await others.close();
    await server.close();
  });

  test("caught up, then offline: a read says local, and settled again once the server has sent what it had", async () => {
    const server = await createTestServer({ schema, procedures });
    let online = true;
    const phone = openTestDevice(
      server,
      { user: ada, membership: member("acme") },
      { reachable: () => online },
    );
    const others = await createTestDevice(server, { user: ben, membership: member("acme") });
    const list = async () => (await phone.api.notes.list({ organizationId: "acme" })).unwrap();
    expect(await until(async () => (await list()).answered === "settled")).toBe(true);

    // the connection drops, and somebody writes what this device has not seen
    online = false;
    for (const link of (await phone["~mesh"].opened).transports.list()) link.wake?.();
    expect(await until(() => phone.status.get().state === "offline")).toBe(true);
    (await others.api.notes.add({ organizationId: "acme", id: "a1", body: "missed" })).unwrap();
    await server.settled();
    expect(await list()).toEqual({ data: [], answered: "local" });
    // and it goes on saying so, past the second a connection is given to speak
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(await list()).toEqual({ data: [], answered: "local" });

    online = true;
    for (const link of (await phone["~mesh"].opened).transports.list()) link.wake?.();
    expect(await until(async () => (await list()).answered === "settled")).toBe(true);
    expect((await list()).data.map((note) => note.id)).toEqual(["a1"]);
    await phone.close();
    await others.close();
    await server.close();
  });

  test("after sign-out a read says SignedOut, before its body runs", async () => {
    const server = await createTestServer({ schema, procedures });
    const phone = await createTestDevice(server, { user: ada, membership: member("acme") });
    (await phone.api.notes.add({ organizationId: "acme", id: "n1", body: "hers" })).unwrap();
    await server.settled();
    expect((await phone.api.notes.list({ organizationId: "acme" })).unwrap().answered).toBe(
      "settled",
    );

    await phone.auth.signOut();
    const read = await phone.api.notes.list({ organizationId: "acme" });
    expect(read.isErr() && read.error._tag).toBe("SignedOut");
    const asked = await phone.api.notes.remove.can({ organizationId: "acme", id: "n1" });
    expect(asked.isErr() && asked.error._tag).toBe("SignedOut");
    const written = await phone.api.notes.remove({ organizationId: "acme", id: "n1" });
    expect(written.isErr() && written.error._tag).toBe("SignedOut");
    await phone.close();
    await server.close();
  });

  test("a device that first connects is sent the rows as they stand, signed for by the server, and reads settled", async () => {
    const time = createTime();
    const server = await createTestServer({ schema, procedures, now: time.now });
    const mixed = [member("acme"), organization.membership("globex", "admin")];
    const hers = await createTestDevice(server, { user: ada, memberships: mixed });
    hers.active.set({ organizationId: "acme" });
    expect(await until(async () => (await hers.api.notes.list()).isOk())).toBe(true);
    (await hers.api.notes.add({ organizationId: "acme", id: "a1", body: "in acme" })).unwrap();
    await server.settled();
    // her access is signed again for the other role, and no longer names where she wrote: a
    // device that first connects now could not judge that write as an event (one role per access,
    // until step 6). It is not sent the event: it is sent the row as the server holds it, under
    // the server's signed statement over the organization's rows (15.1 part 7)
    time.advance(hours(1));
    hers.active.set({ organizationId: "globex" });
    const there = () => hers.api.notes.add.can({ id: "g1", body: "x" });
    expect(await until(async () => (await there()).isOk())).toBe(true);
    const late = await createTestDevice(server, { user: ben, membership: member("acme") });
    const held = async () => (await late.api.notes.list({ organizationId: "acme" })).unwrap();
    expect(await until(async () => (await held()).data.length === 1)).toBe(true);
    expect(await until(async () => (await held()).answered === "settled")).toBe(true);
    expect((await held()).data.map((note) => note.id)).toEqual(["a1"]);
    expect(late.status.get().state).toBe("up-to-date");
    await hers.close();
    await late.close();
    await server.close();
  });
});
