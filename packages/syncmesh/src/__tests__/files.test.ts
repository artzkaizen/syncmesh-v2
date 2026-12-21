import { describe, expect, test } from "bun:test";
import { createTestDevice, createTestServer } from "syncmesh/testing";

import { organization, procedures, schema } from "./fixtures.js";

describe("client.files.put", () => {
  test("takes a File or a Blob as a form hands it over, and bare bytes", async () => {
    const server = await createTestServer({ schema, procedures });
    const phone = await createTestDevice(server, {
      user: { id: "ada", name: "Ada" },
      membership: organization.membership("acme", "member"),
    });
    const file = new File(["hello"], "hello.txt", { type: "text/plain" });
    const put = await phone.files.put(file);
    expect(put.isErr() ? put.error.message : put.value).toMatchObject({
      size: 5,
      type: expect.stringContaining("text/plain"),
      name: "hello.txt",
    });
    const kept = (await phone.files.get(put.unwrap())).unwrap();
    expect(new TextDecoder().decode(kept)).toBe("hello");

    // a Blob has a type and no name; bare bytes have neither, and name the same file
    const blob = (await phone.files.put(new Blob(["hello"], { type: "text/plain" }))).unwrap();
    expect(blob.hash).toBe(put.unwrap().hash);
    expect("name" in blob).toBe(false);
    const bytes = (await phone.files.put(new TextEncoder().encode("hello"))).unwrap();
    expect(bytes).toEqual({ hash: put.unwrap().hash, size: 5 });
    await phone.close();
    await server.close();
  });
});
