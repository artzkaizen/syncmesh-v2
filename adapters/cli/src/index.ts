/**
 * `bunx syncmesh`: what an operator does from a shell (plan/api-redesign.md, 15.16).
 *
 * @module
 */
import type { Flags } from "./options.js";
import type { CliParts, Command } from "./parts.js";

import { detach } from "./detach.js";
import { files } from "./files.js";
import { generate } from "./generate.js";
import { adopt, status } from "./look.js";
import { Misused, parseCommand } from "./options.js";
import { pause, resolve, restored, resume } from "./restored.js";
import { secret } from "./secret.js";
import { token } from "./token.js";

const HELP = `syncmesh <command>

  secret                         a new SYNCMESH_SECRET, and the 24 words that can replace its key
  secret rotate                  a new key in the secret the server runs with; asks for the words
        [--stolen [--since <time>]]
  secret reset                   a new secret with no word of the old one: every device must accept it
  restored --backup-time <time>  says the database went back to a backup, before the server starts
  restored --release [<id>]      answers an organization again before all its devices are back
  resolve <id> <user>            settles what a restore left: --removed keeps somebody out, --member takes the sign-in
        --removed | --member     tables at their word; with no user, the conflicts of <id> leave the list
  pause [<id>]                   has the server only listen to an organization, or to every one
  resume [<id>]                  ends that
  token --allow <what>           a token for a script; "token list" and "token revoke <id>"
        [--name <name>]
  status [--url <address>]       what the running server is doing, and what is stuck
  adopt --dry-run --schema <f>   the rows a first start would take in, with nothing done
  detach --yes                   makes a copy of a database another server's: its rows stay, and its devices, access
                                 and history go
  files move [--to database]     moves the server's files to its fileStore, or back
  generate [--out <directory>]   syncmesh's own tables as a Drizzle schema, and its triggers as SQL; --schema <f> also
                                 warns about rows no erasure of a user would find

  --database <url or file>       the app's database; DATABASE_URL when absent
  --token <token>                SYNCMESH_TOKEN when absent
  --json                         the answer as JSON`;

const COMMANDS = new Map<string, Command<Flags>>(
  Object.entries({
    secret,
    restored,
    resolve,
    pause,
    resume,
    token,
    status,
    adopt,
    files,
    generate,
    detach,
  }),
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
