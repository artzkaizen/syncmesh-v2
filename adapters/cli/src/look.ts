import type { OperatedServer, ServerStatus } from "@syncmesh/procedures/internal";

import { countUnadopted, environment } from "@syncmesh/procedures/internal";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { Flags } from "./options.js";
import type { CliParts } from "./parts.js";

import { Misused, openDatabase } from "./options.js";

type AppSchema = OperatedServer["schema"];

/** The app's schema, out of the file that declares it: the export that is one. */
export async function loadSchema(flags: Flags): Promise<AppSchema> {
  const path = flags.schema;
  if (path === undefined)
    throw new Misused("where is the schema? Pass --schema <the file that calls syncSchema>");
  // SAFETY: whatever the app's file exports; the one that is a schema is picked by its own members
  const exported = (await import(pathToFileURL(resolve(path)).href)) as Readonly<
    Record<string, Partial<AppSchema> | undefined>
  >;
  const found = Object.values(exported).find(
    (each) => each?.entries !== undefined && each.kindPath !== undefined,
  );
  if (found === undefined) throw new Misused(`${path} exports nothing that syncSchema returned`);
  // SAFETY: an export with a schema's own members, which only `syncSchema` makes
  return found as AppSchema;
}

/** `bunx syncmesh adopt --dry-run`: what a first start would take in, with nothing done. */
export async function adopt(_words: readonly string[], flags: Flags): Promise<string> {
  if (flags["dry-run"] !== true)
    throw new Misused("rows are taken in when the server starts; pass --dry-run to look first");
  const schema = await loadSchema(flags);
  const { driver, close } = await openDatabase(flags);
  try {
    const counted = (await countUnadopted({ driver, schema })).unwrap();
    if (flags.json === true) return JSON.stringify(counted, null, 2);
    return counted
      .map(({ table, rows, unplaced }) => {
        const said = unplaced === 0 ? "ready" : `${String(unplaced)} rows name no partition`;
        return `${table.padEnd(24)}${String(rows).padStart(12)} rows   ${said}`;
      })
      .join("\n");
  } finally {
    await close();
  }
}

const unsettledLine = (each: NonNullable<ServerStatus["unsettled"]>[number]): string => {
  if (each.what === "conflict")
    return `  conflict    ${each.organization}  ${each.table} ${each.key}: a row that came back has a key or a unique value another took since`;
  const why =
    each.what === "removed"
      ? "removed after the backup, a member again in the sign-in tables, and kept out until you say"
      : "let in after the backup, and not in the sign-in tables";
  return `  mismatch    ${each.organization}  ${each.user}: ${why}
              bunx syncmesh resolve ${each.organization} ${each.user} --removed | --member`;
};

const describe = ({
  state,
  message,
  stuck,
  recovering = [],
  unsettled = [],
}: ServerStatus): string =>
  [
    `${state}  ${message}`,
    ...recovering.map(({ organization, devices, releases }) =>
      releases === undefined
        ? `  paused      ${organization}`
        : `  recovering  ${organization}  ${String(devices.back)} of ${String(devices.of)} devices back; released when all are, or at ${releases.toString()}`,
    ),
    ...unsettled.map(unsettledLine),
    ...stuck.map((each) => `  ${each.event}  ${each.tag}  ${each.message}`),
  ].join("\n");

/** The running server a command asks, at `--url` or `SYNCMESH_URL`. */
export function reachServer(flags: Flags, { connectServer }: CliParts) {
  const url = flags.url ?? environment()["SYNCMESH_URL"];
  if (url === undefined)
    throw new Misused("which server? Pass --url <its sync address>, or set SYNCMESH_URL");
  // what is asked names no table, so no schema is needed to ask for it
  return connectServer({
    url,
    token: flags.token,
    schema: { entries: [], tables: {}, abilityFacts: NO_ABILITIES },
  });
}

/** `bunx syncmesh status`: what the running server is doing, and what is stuck. */
export async function status(
  _words: readonly string[],
  flags: Flags,
  parts: CliParts,
): Promise<string> {
  const read = await reachServer(flags, parts).status();
  if (read.isErr()) throw read.error;
  return flags.json === true ? JSON.stringify(read.value, null, 2) : describe(read.value);
}

const NO_ABILITIES = { tables: new Map(), actions: [], formerly: new Map() };
