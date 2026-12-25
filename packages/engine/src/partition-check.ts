import type { PartitionKey, PeerId } from "@syncmesh/kernel";

import { Result } from "@syncmesh/result";

import type { Author } from "./principal.js";
import type { ProbeEvent, ValidatorSchema } from "./validate.js";

import {
  LocalOnly,
  PartitionNotGranted,
  ReadOnlyPartition,
  WrongPartition,
  type ValidationError,
} from "./errors.js";

type Entry = ValidatorSchema["entries"][number];

const RESERVED = new Set(["global", "user", "local"]);

/** Whether a partition within others is named by all of their ids, which only a schema can say. */
const checkNesting = (
  table: string,
  kind: string,
  actual: string,
  path: readonly string[] = [kind],
): Result<void, WrongPartition> =>
  path.length === 1 || actual.split("/").length === path.length
    ? Result.ok(undefined)
    : Result.err(
        new WrongPartition({
          table,
          expected: kind,
          message: `a ${kind} is named by ${path.join(", ")}, outermost first`,
        }),
      );

/**
 * D24-A: the authority is the only author of a table it decides the visibility of. Checked on
 * authorship, never on a local flag: the same event must reach the same verdict on every peer,
 * and a device that authored one would hold a row the authority quarantined with nothing able to
 * correct it.
 */
const checkGated = (
  table: string,
  event: ProbeEvent,
  authority: PeerId | undefined,
): Result<void, ReadOnlyPartition> =>
  authority !== undefined && event.peerId === authority
    ? Result.ok(undefined)
    : Result.err(
        new ReadOnlyPartition({
          table,
          message: "an authority-visibility table is written by the authority",
        }),
      );

/** Whether an event's partition is one its table is in, and one whatever vouched for its author names. */
export function checkPartition(
  table: string,
  entry: Entry,
  event: ProbeEvent,
  author: Author | undefined,
  authority: PeerId | undefined,
  /** The table's kind and the ones around it, outermost first; absent for one within none. */
  path?: readonly string[],
): Result<void, ValidationError> {
  const kind = entry.partition;
  if (entry.visibility === "authority") {
    const authored = checkGated(table, event, authority);
    if (authored.isErr() || kind === "global") return authored;
  }
  if (kind === "local") {
    return event.local === true
      ? Result.ok(undefined)
      : Result.err(new LocalOnly({ table, message: "a local table never travels" }));
  }
  if (kind === "global") {
    // authorship, never a local flag: the same event must get the same verdict on every peer
    const allowed = authority !== undefined && event.peerId === authority;
    return allowed
      ? Result.ok(undefined)
      : Result.err(
          new ReadOnlyPartition({ table, message: "global tables are written by the authority" }),
        );
  }
  const prefix = `${kind}:`;
  const actual = event.partition === undefined ? "" : String(event.partition);
  const matches =
    kind === "user" && author !== undefined
      ? actual === `user:${author.account}`
      : actual.startsWith(prefix) && actual.length > prefix.length;
  if (!matches) {
    return Result.err(
      new WrongPartition({ table, expected: kind, message: `expected a ${kind} partition` }),
    );
  }
  const named = checkNesting(table, kind, actual, path);
  return named.isErr() ? named : checkConfined(table, kind, actual, author);
}

/**
 * Whether whatever vouched for the author confined it to instances, and named this one.
 *
 * `entries === undefined` is "nothing here has anything to hold this to" and not "no
 * partitions": a link signs no partition list, so refusing on its absence would mean switching
 * accounts on in a device-key-only mesh refused every `org:` write.
 */
function checkConfined(
  table: string,
  kind: string,
  actual: string,
  author: Author | undefined,
): Result<void, ValidationError> {
  const named = author?.entries;
  if (named === undefined || RESERVED.has(kind)) return Result.ok(undefined);
  // SAFETY: `checkPartition` matched it against the kind, so it is the event's own partition key
  if (named.has(actual as PartitionKey)) return Result.ok(undefined);
  return Result.err(
    new PartitionNotGranted({
      table,
      partition: actual,
      message: "the author's grant does not list this partition",
    }),
  );
}
