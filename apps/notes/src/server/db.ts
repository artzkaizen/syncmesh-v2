import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";

const url = Bun.env.DATABASE_URL ?? "";
if (url === "") throw new Error("DATABASE_URL is not set");

/** One Postgres, one pool: better-auth, the app's own queries and syncmesh all use it. */
export const sql = new SQL(url);
export const db = drizzle({ client: sql });
