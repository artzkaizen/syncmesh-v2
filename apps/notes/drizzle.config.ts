import { defineConfig } from "drizzle-kit";

/** Every table of this app, the synced ones and better-auth's, is migrated by drizzle-kit. */
export default defineConfig({
  dialect: "postgresql",
  schema: ["./src/db/schema.ts", "./src/db/auth-schema.ts"],
  out: "./drizzle",
  dbCredentials: { url: process.env.DATABASE_URL ?? "" },
});
