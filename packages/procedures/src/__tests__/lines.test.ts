import type { Runnable } from "@syncmesh/drizzle";
import type { PeerId } from "@syncmesh/kernel";

import { describe, expect, test } from "bun:test";
import { z } from "zod";

import type { Api, ServerHandlers } from "../index.js";

import { everyone } from "../index.js";
import { assertType, organization, procedures, rooms, schema, type Equal } from "./fixtures.js";

const { query, mutation } = schema;

type Roles = "server" | "owner" | "admin" | "member";

describe("const { query, mutation } = schema", () => {
  test("each line is on the procedure as data, and a procedure a device calls has no path", () => {
    expect(procedures.rooms.remove).toMatchObject({ kind: "mutation", partition: "organization" });
    expect(procedures.rooms.remove.http).toBeUndefined();
    expect(procedures.rooms.remove.legacy).toBeUndefined();
    expect(procedures.rooms.add.http).toEqual({
      method: "POST",
      path: "/organizations/{organizationId}/rooms",
    });
    expect(procedures.rooms.reserve).toMatchObject({
      kind: "authority",
      via: "mutation",
      partition: "organization",
      errors: { NameTaken: { message: "That name is already reserved" } },
    });
    expect(procedures.notices.count.public).toBe(true);
    expect(procedures.notices.latest.public).toBeUndefined();
  });

  test("a procedure is about a declared partition, never a reserved one, and is told what to write", () => {
    expect(() => query.partition(everyone)).toThrow("needs no .partition line");
  });

  test("a handler's fields are typed for the app: input with the partition's id, user, device", () => {
    mutation
      .partition(organization)
      .input(z.object({ id: z.string() }))
      .handler(({ input, user, device, db }) => {
        assertType<Equal<typeof input, { readonly id: string; readonly organizationId: string }>>();
        assertType<
          Equal<typeof user, { readonly id: string; readonly role: Roles; readonly name: string }>
        >();
        assertType<Equal<typeof device, PeerId>>();
        // a write's `db` writes
        void db.insert;
      });
    query.partition(organization).handler(({ input, db }) => {
      assertType<Equal<typeof input, { readonly organizationId: string }>>();
      // @ts-expect-error a read's `db` has no verb that writes
      void db.insert;
      return db.select().from(rooms);
    });
    // in no partition with roles, nobody may be acting
    mutation.handler(({ input, user }) => {
      assertType<Equal<typeof input, void>>();
      assertType<
        Equal<
          typeof user,
          | { readonly id: string; readonly role: string | undefined; readonly name: string }
          | undefined
        >
      >();
    });
    expect(true).toBe(true);
  });

  test("what a caller passes: the input, and the partition's id only to reach another", () => {
    type Calls = Api<typeof procedures>;
    assertType<
      Equal<
        Parameters<Calls["rooms"]["add"]>[0],
        { readonly id: string; readonly name: string; readonly organizationId?: string }
      >
    >();
    assertType<
      Equal<
        Parameters<Calls["rooms"]["list"]>[0],
        { readonly organizationId?: string } | void | undefined
      >
    >();
    assertType<Equal<Parameters<Calls["notices"]["count"]>[0], void | undefined>>();
    // a write answers what `.output` declared; a read its rows
    const listed = procedures.rooms.list;
    assertType<
      Equal<
        ReturnType<typeof listed.run>,
        Runnable<{
          id: string;
          organizationId: string;
          name: string;
          bookedBy: string;
          bookedByName: string;
        }>
      >
    >();
    assertType<Equal<Awaited<ReturnType<typeof procedures.rooms.add.run>>, { id: string }>>();
    expect(true).toBe(true);
  });

  test("the lines refuse what cannot be served", () => {
    void (() => {
      // @ts-expect-error `.server()` needs `.output`: the caller has no body to infer from
      mutation.partition(organization).server();
      // @ts-expect-error a read is not served over POST
      query.http({ method: "POST", path: "/rooms" });
      // @ts-expect-error a write is not served over GET
      mutation.http({ method: "GET", path: "/rooms" });
      mutation
        .output(z.object({ id: z.string() }))
        // @ts-expect-error the body returns what `.output` declared
        .handler(() => ({ id: 7 }));
      mutation.partition(organization).handler(({ user }) => {
        // @ts-expect-error `guest` is not a role of the organization
        void (user.role === "guest");
        // @ts-expect-error the user schema declares no `email`
        void user.email;
      });
    });
    expect(true).toBe(true);
  });

  test("the bodies of `.server()` procedures mirror the router, with the whole database apart", () => {
    type Bodies = ServerHandlers<typeof procedures>;
    assertType<Equal<keyof Bodies, "rooms" | "notices">>();
    assertType<Equal<keyof Bodies["rooms"], "reserve">>();
    type Fields = Parameters<Bodies["rooms"]["reserve"]>[0];
    assertType<
      Equal<
        Fields["input"],
        { readonly id: string; readonly name: string; readonly organizationId: string }
      >
    >();
    assertType<Equal<Fields["user"]["role"], Roles>>();
    assertType<Equal<Fields["database"], Fields["db"]>>();
    assertType<Equal<keyof Fields["errors"], "NameTaken">>();
    assertType<
      Equal<
        Awaited<ReturnType<Bodies["rooms"]["reserve"]>>,
        { id: string; visible: number; all: number }
      >
    >();
    expect(true).toBe(true);
  });
});
