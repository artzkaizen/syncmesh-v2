import { syncmeshAuth } from "@syncmesh/better-auth";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { organization } from "better-auth/plugins";

import * as authTables from "../db/auth-schema.js";
import { db } from "./db.js";

/**
 * Who is signed in, and which organization they are working in. syncmesh reads both from here:
 * an organization is a workspace, and a member's role in it is the role the schema judges.
 */
export const sync = syncmeshAuth({
  kind: "org",
  // what a member's grant says about them beside their role: the name their notes are signed with
  claims: (member) => ({ name: member.name }),
  serverRole: "server",
});

export const auth = betterAuth({
  baseURL: Bun.env.BETTER_AUTH_URL ?? "http://localhost:5210",
  secret: Bun.env.BETTER_AUTH_SECRET ?? "",
  database: drizzleAdapter(db, { provider: "pg", schema: authTables }),
  emailAndPassword: { enabled: true },
  plugins: [organization(), sync.plugin],
});
