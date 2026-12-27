/**
 * The TypeScript half of the Rust client's hand-over test (D53;
 * `crates/syncmesh-client/tests/one_copy_interop.rs`): a server that keeps one copy, over a
 * table whose rows are their owner's to change.
 *
 * Prints one JSON line saying where, with a grant for each of the two Rust devices and the
 * manifest they judge by, then takes JSON commands on stdin: `{"submit": hex}` hands the server
 * one signed event as another device carrying it would and answers `{"submitted": message}`,
 * empty when it was taken; `{"read": key}` answers `{"row": …}`; `{"quit": true}` stops it.
 */
import type { CellValue, PartitionKey, PeerId, RowKey, TableName } from "@syncmesh/kernel";

import { createValidator } from "@syncmesh/engine";
import { seed } from "@syncmesh/kernel/test-fixtures";
import { Result } from "@syncmesh/result";
import { partition, portableSchema, ranked, syncSchema, t } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import {
  bytesToHex,
  createIdentity,
  decodeAndVerify,
  hexToBytes,
  issueGrant,
} from "@syncmesh/wire";

import { serveOneCopy } from "./one-copy-host.js";

/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- an interop script's fixed names */
const NOTES = "notes" as TableName;
const ACME = "org:acme" as PartitionKey;
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

const schema = syncSchema({
  tables: {
    notes: {
      columns: { id: t.text().primaryKey(), body: t.text(), ownerId: t.text() },
      partition: partition("org", { roles: ranked("admin", "member") }),
      allow: ({ owner, role, any }) => ({
        $default: any(owner("ownerId"), role("admin")),
        read: role("member"),
      }),
    },
  },
});

const HOLDER = createIdentity(seed(90)).unwrap();
/** The Rust test's seeds. */
const ADA = createIdentity(new Uint8Array(32).fill(41)).unwrap();
const BOB = createIdentity(new Uint8Array(32).fill(42)).unwrap();

const grant = (device: PeerId, account: string) =>
  issueGrant(HOLDER, {
    device,
    account,
    role: "member",
    partitions: [ACME],
    now: Temporal.Now.instant(),
    validFor: Temporal.Duration.from({ minutes: 10 }),
  });
const grants = {
  server: grant(HOLDER.peerId, "server"),
  ada: grant(ADA.peerId, "ada"),
  bob: grant(BOB.peerId, "bob"),
};

type Row = Readonly<Record<string, CellValue>> | null;
type Said =
  | {
      readonly ready: true;
      readonly url: string;
      readonly peerId: PeerId;
      readonly server: PeerId;
      readonly ada: string;
      readonly bob: string;
      readonly manifest: ReturnType<typeof portableSchema>;
    }
  | { readonly submitted: string }
  | { readonly row: Row };

const stdout = Bun.stdout.writer();
const print = (line: Said): void => {
  void stdout.write(`${JSON.stringify(line)}\n`);
  void stdout.flush();
};

const { rooms, engine, host, url, close } = await serveOneCopy({
  identity: HOLDER,
  partition: ACME,
  room: "acme",
  grants: [grants.server, grants.ada, grants.bob],
  validate: (held) => createValidator({ schema, getGrant: (peer) => held.get(peer) }),
});
const log = rooms.open(String(ACME));
print({
  ready: true,
  url,
  peerId: host.peerId,
  server: HOLDER.peerId,
  ada: bytesToHex(grants.ada),
  bob: bytesToHex(grants.bob),
  manifest: portableSchema(schema),
});

interface Command {
  readonly submit?: string;
  readonly read?: string;
  readonly quit?: boolean;
}

for await (const line of console) {
  // SAFETY: stdin is written only by crates/syncmesh-client/tests/one_copy_interop.rs
  const command = Result.try(() => JSON.parse(line) as Command).unwrap();
  if (command.submit !== undefined) {
    const entry = hexToBytes(command.submit).andThen(decodeAndVerify);
    const taken = entry.isErr() ? entry : await log.append(entry.value);
    print({ submitted: taken.isErr() ? taken.error.message : "" });
  }
  if (command.read !== undefined) {
    // SAFETY: a row key is any string, and this one is the Rust test's
    const key = command.read as RowKey;
    const row = await engine.read(() => engine.row(NOTES, key));
    print({ row: row === undefined ? null : Object.fromEntries(row) });
  }
  if (command.quit === true) {
    await close();
    process.exit(0);
  }
}
