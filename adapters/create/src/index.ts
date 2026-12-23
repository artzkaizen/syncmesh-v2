#!/usr/bin/env node
/** `bun create syncmesh <directory>`: writes an app that syncs, and says what to run next. */
import { fileURLToPath } from "node:url";

import { NotWritten, writeApp } from "./write-app.js";

const HELP = `create-syncmesh <directory>

  Writes an app that syncs into a new directory: Postgres through Drizzle, better-auth
  organizations, one server, and a React page that keeps its own copy.`;

const [directory] = process.argv.slice(2);
if (directory === undefined || directory.startsWith("-")) {
  console.log(HELP);
  process.exit(directory === undefined ? 2 : 0);
}
try {
  const template = fileURLToPath(new URL("../template", import.meta.url));
  const name = await writeApp(template, directory);
  console.log(`${name} is written. Next:

  cd "${directory}"
  bun install
  # set DATABASE_URL in .env
  bun run db:migrate
  bun run server     # and, beside it: bun run dev`);
} catch (cause) {
  if (!(cause instanceof NotWritten)) throw cause;
  console.error(cause.message);
  process.exit(1);
}
