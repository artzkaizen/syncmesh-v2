import { getMigrations } from "better-auth/db/migration";
import { auth } from "../src/auth";

const { compileMigrations } = await getMigrations(auth.options);
console.log(await compileMigrations());
process.exit(0);
