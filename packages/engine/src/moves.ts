import type { Change, PartitionKey, PeerId, Row, RowKey, TableName } from "@syncmesh/kernel";

import { partitionKind } from "@syncmesh/kernel";
import { truth, resolveAllow } from "@syncmesh/policy";
import { Result } from "@syncmesh/result";
import { RESERVED } from "@syncmesh/schema";
import { grantIn, standingsAt } from "@syncmesh/wire";

import type { Author } from "./principal.js";
import type { ProbeEvent, StateLookup, ValidatorOptions, ValidatorSchema } from "./validate.js";
import type { RowKeys } from "./withheld.js";

import { column } from "./authority.js";
import {
  PartitionNotGranted,
  ReadOnlyPartition,
  UnknownTable,
  WrongPartition,
  type ValidationError,
} from "./errors.js";
import { createRuleDenied, policyContext, sourced } from "./policy-why.js";
import { UNREADABLE, publishedRules } from "./rules.js";

/** A request to move one row: which, and where to (plan/api-redesign.md, 15.7). */
export interface MoveRequest {
  readonly id: string;
  readonly table: TableName;
  readonly key: RowKey;
  readonly to: PartitionKey;
  /** The role its user has there, on a request the server made for them. */
  readonly role: string | undefined;
  /** `moved`, or the tag of why it was not; absent while it waits for the key holder. */
  readonly ended: string | undefined;
}

const text = (row: Row, name: string): string | undefined => {
  const cell = row.get(column(name));
  return cell === undefined || cell === null ? undefined : String(cell);
};

/** A request read from its row's cells; nothing for a row that is not one. */
export function readMove(row: Row | undefined): MoveRequest | undefined {
  if (row === undefined) return undefined;
  const [id, table, key, to] = ["id", "table", "key", "to"].map((name) => text(row, name));
  if (id === undefined || table === undefined || key === undefined || to === undefined)
    return undefined;
  return {
    id,
    // SAFETY: a table's name, a row's key and a partition's key are their own text
    table: table as TableName,
    // SAFETY: as above
    key: key as RowKey,
    // SAFETY: as above
    to: to as PartitionKey,
    role: text(row, "role"),
    ended: text(row, "ended"),
  };
}

const requested = (change: Change): MoveRequest | undefined =>
  change.table === RESERVED.moves && change.kind === "insert" ? readMove(change.row) : undefined;

/** A request as the change that makes it. */
export const moveChange = (request: Omit<MoveRequest, "ended">): Change => ({
  kind: "insert",
  table: RESERVED.moves,
  // SAFETY: a request is kept under its own id
  key: request.id as RowKey,
  row: new Map([
    [column("id"), request.id],
    [column("table"), request.table],
    [column("key"), request.key],
    [column("to"), request.to],
    [column("role"), request.role ?? null],
    [column("ended"), null],
  ]),
});

/** The row a request is about, which judging it reads. */
export const requestedRow = (change: Change): RowKeys => {
  const request = requested(change);
  return request === undefined ? new Map() : new Map([[request.table, new Set([request.key])]]);
};

/** Who asks, and what the request is judged against. */
interface Asked {
  readonly event: ProbeEvent;
  readonly before: StateLookup;
  readonly author: Author | undefined;
  readonly authority: PeerId | undefined;
  readonly at: number | undefined;
}

/**
 * The role the user has where the row is going; nothing where this device cannot say. A device
 * holds what its own partitions say of others, so only the key holder can always answer.
 */
const destination = (
  { event }: Asked,
  { to, role }: MoveRequest,
  { getGrant, holder }: Pick<ValidatorOptions, "getGrant" | "holder">,
): { readonly role: string | undefined } | undefined => {
  // the server made the request for somebody, and says who they are there
  if (event.user !== undefined) return { role };
  const held = getGrant?.(event.peerId);
  const entry = held && grantIn(held, to)?.entries.get(to);
  if (entry === undefined) return holder === true ? { role: undefined } : undefined;
  return { role: standingsAt(entry, event.hlc?.[0])[0]?.role };
};

type Entry = ValidatorSchema["entries"][number];

/** Why a request is not one the key holder could carry out, whoever asked; nothing for one it could. */
const misasked = (
  request: MoveRequest,
  { event: { partition }, before }: Asked,
  entry: Entry,
  schema: ValidatorSchema,
): WrongPartition | undefined => {
  const table = String(request.table);
  const wrong = (expected: string, message: string) =>
    new WrongPartition({ table, expected, message });
  const kind = entry.partition;
  if (partition === undefined || partitionKind(partition) !== kind)
    return wrong(kind, `a row of ${table} is not moved out of ${String(partition)}`);
  const within = schema.kindPath?.(kind).length ?? 1;
  const { to } = request;
  if (partitionKind(to) !== kind || to.split("/").length !== within || to === partition)
    return wrong(kind, `a row of ${table} moves to another ${kind}, and ${to} is not one`);
  const at = before.partition(request.table, request.key);
  return at === undefined || at === partition ? undefined : wrong(at, `the row belongs to ${at}`);
};

/** The verdict of the table's `move` rule on a request. */
const ruledMove = (
  request: MoveRequest,
  asked: Asked,
  entry: Entry,
  options: Pick<ValidatorOptions, "schema" | "getGrant" | "holder">,
): Result<void, ValidationError> => {
  const { event, before, author, at } = asked;
  const { table, key } = request;
  const published = publishedRules(event.partition, before.row);
  const synced = published === UNREADABLE ? undefined : published?.[table];
  const rules =
    synced?.move === undefined ? sourced(entry.allow, "manifest") : sourced(synced, "policy-doc");
  if (author === undefined || rules === undefined) return Result.ok(undefined);
  const roles = options.schema.kindRoles(entry.partition);
  const context = policyContext(author, roles, before.row(table, key), undefined, at);
  const to = destination(asked, request, options);
  const going = to === undefined ? context : { ...context, to };
  const allowed = truth(resolveAllow(rules.block, "move"), going, []);
  // another device may lack the row, or not know who its author is where it goes: it cannot say no
  if (allowed === true || (allowed === undefined && options.holder !== true))
    return Result.ok(undefined);
  return Result.err(createRuleDenied(String(table), String(key), "move", rules, going));
};

/** The request a change makes, or why it is none: made once, by a member of the partition it is in. */
const readAsked = (change: Change, asked: Asked, byServer: boolean) => {
  const { event, before, author } = asked;
  const request = requested(change);
  const table = String(change.table);
  if (request === undefined || request.ended !== undefined || before.row(change.table, change.key))
    return Result.err(
      new ReadOnlyPartition({
        table,
        message: "a request to move a row is made once, and the server answers it",
      }),
    );
  const { partition } = event;
  if (partition !== undefined && !byServer && author?.entries?.has(partition) === false)
    return Result.err(
      new PartitionNotGranted({
        table,
        partition: String(partition),
        message: "the author's grant does not list this partition",
      }),
    );
  return Result.ok(request);
};

/**
 * Whether a request to move a row stands: it is a new one, asked by a member of the partition the
 * row is in, and the table's `move` rule allows it. A device that does not know what its author
 * is in the destination lets the request pass, which by itself does nothing; the key holder
 * decides it.
 */
export function checkMove(
  change: Change,
  asked: Asked,
  options: Pick<ValidatorOptions, "schema" | "getGrant" | "holder">,
): Result<void, ValidationError> {
  const { event, authority } = asked;
  const byServer = authority !== undefined && event.peerId === authority;
  if (byServer && event.user === undefined) return Result.ok(undefined);
  const read = readAsked(change, asked, byServer);
  if (read.isErr()) return Result.err(read.error);
  const request = read.value;
  const entry = options.schema.entries.find(({ table }) => table.name === request.table);
  if (entry === undefined)
    return Result.err(new UnknownTable({ table: request.table, message: "not in the schema" }));
  const wrong = misasked(request, asked, entry, options.schema);
  return wrong === undefined ? ruledMove(request, asked, entry, options) : Result.err(wrong);
}
