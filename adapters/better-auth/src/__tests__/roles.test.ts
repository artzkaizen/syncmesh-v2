import { partition, ranked } from "@syncmesh/schema";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { organization as organizations } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import { adminAc, defaultStatements, ownerAc } from "better-auth/plugins/organization/access";
import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { betterAuthAdapter } from "../adapter-entry.js";

/**
 * A role an admin makes while the app runs (better-auth's dynamic access control) is held as the
 * abilities its permissions name, and changing it re-issues whoever holds it.
 */
const organization = partition("organization", { roles: ranked("owner", "admin", "member") });
const BASE = "http://localhost:3000";
/** What an app passes from its schema: `schema.abilities`, table by table. */
const statement = { ...defaultStatements, notes: ["read", "insert", "delete"] } as const;

const start = () => {
  const ac = createAccessControl(statement);
  const everything = { notes: ["read", "insert", "delete"] } as const;
  return betterAuth({
    baseURL: BASE,
    secret: "s".repeat(32),
    database: memoryAdapter({
      user: [],
      session: [],
      account: [],
      verification: [],
      organization: [],
      member: [],
      invitation: [],
      organizationRole: [],
    }),
    emailAndPassword: { enabled: true },
    plugins: [
      organizations({
        ac,
        dynamicAccessControl: { enabled: true },
        roles: {
          owner: ac.newRole({ ...ownerAc.statements, ...everything }),
          admin: ac.newRole({ ...adminAc.statements, ...everything }),
          member: ac.newRole({ notes: ["read"] }),
        },
      }),
    ],
  });
};

const signUp = async (auth: ReturnType<typeof start>, name: string) => {
  const signed = await auth.api.signUpEmail({
    body: { name, email: `${name}@example.com`, password: "correct horse battery" },
    returnHeaders: true,
  });
  const cookie = signed.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  return { id: signed.response.user.id, headers: new Headers({ cookie, origin: BASE }) };
};

describe("a role better-auth keeps as data", () => {
  test("is held as the abilities it names, beside a declared role or alone", async () => {
    const auth = start();
    const adapter = betterAuthAdapter(auth, {
      organization,
      memberships: () => [organization.membership("elsewhere", "member")],
    });
    const ada = await signUp(auth, "ada");
    const bob = await signUp(auth, "bob");
    const created = await auth.api.createOrganization({
      body: { name: "Acme", slug: "acme" },
      headers: ada.headers,
    });
    const organizationId = z.object({ id: z.string() }).parse(created).id;
    await auth.api.createOrgRole({
      body: { role: "archivist", permission: { notes: ["read", "delete"] }, organizationId },
      headers: ada.headers,
    });
    const { adapter: rows } = await auth.$context;
    await rows.create({
      model: "member",
      data: { organizationId, userId: bob.id, role: "archivist", createdAt: new Date(0) },
    });

    const extra = { partition: "organization", id: "elsewhere", role: "member" };
    expect(await adapter.memberships({ id: bob.id })).toEqual([
      {
        partition: "organization",
        id: organizationId,
        role: undefined,
        abilities: ["notes.read", "notes.delete"],
      },
      extra,
    ]);
    await rows.update({
      model: "member",
      where: [{ field: "userId", value: bob.id }],
      update: { role: "archivist,member" },
    });
    expect((await adapter.memberships({ id: bob.id }))[0]).toMatchObject({
      role: "member",
      abilities: ["notes.read", "notes.delete"],
    });
  });
});
