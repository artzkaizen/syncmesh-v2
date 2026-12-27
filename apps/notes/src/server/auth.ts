// src/server/auth.ts — plain better-auth, nothing from syncmesh
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { organization } from "better-auth/plugins";

import * as authTables from "../db/auth-schema.js";
import { db } from "./db.js";

/** Who is signed in, and the organizations they belong to. */
export const auth = betterAuth({
  baseURL: Bun.env.BETTER_AUTH_URL ?? "http://localhost:5210",
  secret: Bun.env.BETTER_AUTH_SECRET ?? "",
  database: drizzleAdapter(db, { provider: "pg", schema: authTables }),
  emailAndPassword: { enabled: true },
  plugins: [organization()],
});
