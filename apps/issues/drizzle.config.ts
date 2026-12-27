import { defineConfig } from "drizzle-kit";

/** Every table of this app, the synced ones and its own, is migrated by drizzle-kit. */
export default defineConfig({
  dialect: "sqlite",
  schema: ["./src/tables.ts", "./src/server/seats.ts"],
  out: "./drizzle",
});
