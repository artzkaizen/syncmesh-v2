import type { Membership } from "@syncmesh/schema";

import { describe, expect, test } from "bun:test";
import { createTestDevice, createTestServer } from "syncmesh/testing";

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

  test("a device that holds something it cannot apply does not read settled", async () => {
    const time = createTime();
    const server = await createTestServer({ schema, procedures, now: time.now });
    const mixed = [member("acme"), organization.membership("globex", "admin")];
    const hers = await createTestDevice(server, { user: ada, memberships: mixed });
    hers.active.set({ organizationId: "acme" });
    expect(await until(async () => (await hers.api.notes.list()).isOk())).toBe(true);
    (await hers.api.notes.add({ organizationId: "acme", id: "a1", body: "in acme" })).unwrap();
    await server.settled();
    // her access is signed again for the other role, and no longer names where she wrote: a
    // device that first connects now cannot judge that write (one role per access, until step 6)
    time.advance(hours(1));
    hers.active.set({ organizationId: "globex" });
    const there = () => hers.api.notes.add.can({ id: "g1", body: "x" });
    expect(await until(async () => (await there()).isOk())).toBe(true);
    const late = await createTestDevice(server, { user: ben, membership: member("acme") });
    expect(await until(() => late.status.get().state === "blocked")).toBe(true);
    const read = (await late.api.notes.list({ organizationId: "acme" })).unwrap();
    expect(read).toEqual({ data: [], answered: "local" });
    await hers.close();
    await late.close();
    await server.close();
  });
});
