/**
 * `bunx syncmesh`: what an operator does from a shell (plan/api-redesign.md, 15.16).
 *
 * @module
 */
import { randomBytes } from "node:crypto";

import type { Flags } from "./options.js";
import type { CliParts, Command } from "./parts.js";

import { generate } from "./generate.js";
import { adopt, status } from "./look.js";
import { Misused, parseCommand } from "./options.js";
import { token } from "./token.js";

const HELP = `syncmesh <command>

  secret                         a new signing key, for SYNCMESH_SECRET
  token --allow <what>           a token for a script; "token list" and "token revoke <id>"
        [--name <name>]
  status [--url <address>]       what the running server is doing, and what is stuck
  adopt --dry-run --schema <f>   the rows a first start would take in, with nothing done
  generate [--out <directory>]   syncmesh's own tables as a Drizzle schema, and its triggers as SQL

  --database <url or file>       the app's database; DATABASE_URL when absent
  --token <token>                SYNCMESH_TOKEN when absent
  --json                         the answer as JSON`;

const secret: Command<Flags> = () =>
  Promise.resolve(
    `SYNCMESH_SECRET=${randomBytes(32).toString("hex")}\n\nKeep it where the server's environment is kept, and nowhere else: whoever has it is the server.`,
  );

const COMMANDS = new Map<string, Command<Flags>>(
  Object.entries({ secret, token, status, adopt, generate }),
);

/** Runs one command, and answers with what to print and how the process ends. */
export async function run(
  args: readonly string[],
  parts: CliParts,
): Promise<{ readonly out: string; readonly code: number }> {
  try {
    const { flags, words } = parseCommand(args);
    const [name, ...rest] = words;
    if (name === undefined || flags.help === true) return { out: HELP, code: 0 };
    const command = COMMANDS.get(name);
    if (command === undefined) return { out: `There is no command "${name}".\n\n${HELP}`, code: 2 };
    return { out: await command(rest, flags, parts), code: 0 };
  } catch (cause) {
    const said = cause instanceof Error ? cause.message : String(cause);
    return { out: said, code: cause instanceof Misused || cause instanceof TypeError ? 2 : 1 };
  }
}

/** Runs what the shell asked for, prints the answer and ends the process. */
export async function main(parts: CliParts): Promise<never> {
  const { out, code } = await run(process.argv.slice(2), parts);
  (code === 0 ? process.stdout : process.stderr).write(`${out}\n`);
  process.exit(code);
}

export type { CliParts, Tokens } from "./parts.js";
