import { partition, ranked } from "@syncmesh/schema";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { organization as organizations } from "better-auth/plugins";
import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { betterAuthAdapter } from "../adapter-entry.js";

/** A better-auth team as a workspace inside its organization. */
const organization = partition("organization", { roles: ranked("owner", "admin", "member") });
const workspace = partition("workspace", { within: organization });
const BASE = "http://localhost:3000";
const idOf = z.object({ id: z.string() });

test("a team is a workspace of its organization, and the active one is where a tab starts", async () => {
  const auth = betterAuth({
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
      team: [],
      teamMember: [],
    }),
    emailAndPassword: { enabled: true },
    plugins: [organizations({ teams: { enabled: true, defaultTeam: { enabled: false } } })],
  });
  const adapter = betterAuthAdapter(auth, { organization, team: workspace });
  const signed = await auth.api.signUpEmail({
    body: { name: "Ada", email: "ada@example.com", password: "correct horse battery" },
    returnHeaders: true,
  });
  const cookie = signed.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  const headers = new Headers({ cookie, origin: BASE });
  const userId = signed.response.user.id;
  const created = await auth.api.createOrganization({
    body: { name: "Acme", slug: "acme" },
    headers,
  });
  const organizationId = idOf.parse(created).id;
  const team = await auth.api.createTeam({ body: { name: "Design", organizationId }, headers });
  const teamId = idOf.parse(team).id;
  await auth.api.addTeamMember({ body: { teamId, userId }, headers });
  await auth.api.setActiveTeam({ body: { teamId }, headers });

  expect(await adapter.memberships({ id: userId })).toEqual([
    { partition: "organization", id: organizationId, role: "owner" },
    // no role of its own: it is the one held in the organization, settled when access is signed
    { partition: "workspace", id: `${organizationId}/${teamId}`, role: undefined },
  ]);
  const request = new Request(`${BASE}/sync/access`, { headers });
  expect(await adapter.active?.({ id: userId }, request)).toEqual({
    organizationId,
    workspaceId: teamId,
  });
});

describe("a team that is not in the organization", () => {
  test("stops the start", () => {
    const loose = partition("workspace");
    // SAFETY: refused before anything of the auth instance is read
    const auth = {} as Parameters<typeof betterAuthAdapter>[0];
    expect(() => betterAuthAdapter(auth, { organization, team: loose })).toThrow(
      'declared within "organization"',
    );
  });
});
