import { getMigrations } from "better-auth/db/migration";
import { auth } from "../src/auth";

// Creates or alters Better Auth's tables to match the plugins configured in src/auth.ts.
const { runMigrations } = await getMigrations(auth.options);
await runMigrations();
process.exit(0);
