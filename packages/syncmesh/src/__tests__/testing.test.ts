import { describe, expect, test } from "bun:test";
import { createTestDevice, createTestServer } from "syncmesh/testing";

import { organization, procedures, schema } from "./fixtures.js";

describe("syncmesh/testing", () => {
  test("a test device writes, and the server and another device have it", async () => {
    const server = await createTestServer({ schema, procedures });
    const phone = await createTestDevice(server, {
      user: { id: "ada", name: "Ada" },
      membership: organization.membership("acme", "member"),
    });
    const laptop = await createTestDevice(server, {
      user: { id: "ben", name: "Ben" },
      membership: organization.membership("acme", "admin"),
    });
    expect(phone.auth.user).toEqual({ id: "ada", name: "Ada", role: "member" });
    expect(phone.status.get().state).toBe("up-to-date");

    const written = await phone.api.notes.add({ organizationId: "acme", id: "n1", body: "hello" });
    expect(written.isOk()).toBe(true);
    await server.settled();
    expect((await laptop.api.notes.list({ organizationId: "acme" })).unwrap().data).toMatchObject([
      { id: "n1", body: "hello", authorId: "ada" },
    ]);
    const answer = await written.unwrap().accepted({ within: { seconds: 3 } });
    expect(answer.isOk()).toBe(true);
    expect(written.unwrap().status().server).toBe("accepted");
    await phone.close();
    await laptop.close();
    await server.close();
  });
});
