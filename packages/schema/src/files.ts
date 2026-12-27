import type { CellValue } from "@syncmesh/kernel";

import { panic } from "@syncmesh/result";

/** A megabyte, for a size: `20 * MB`. */
export const MB = 1024 * 1024;
/** A gigabyte, for a size. */
export const GB = 1024 * MB;

/**
 * A file as a row holds it: plain data, written into the row and signed with it. The bytes travel
 * beside the row and are found by their hash.
 */
export interface FileRef {
  /** The SHA-256 of the bytes, as 64 lowercase hexadecimal characters. */
  readonly hash: string;
  /** How many bytes there are. */
  readonly size: number;
  /** The media type its source said it has: `"image/jpeg"`. A claim, which nothing checks. */
  readonly type: string;
  readonly name?: string | undefined;
}

/** What a column that holds files takes, and how its files are handled. */
export interface FileRules {
  /** The largest file the column takes. */
  readonly maxBytes?: number;
  /** The media types it takes, each whole or a family: `["image/*", "application/pdf"]`. */
  readonly accept?: readonly string[];
  /** Other devices fetch a file here only once the server has called `files.approve` on it. */
  readonly review?: true;
  /** When a device fetches: with the row, as it does when nothing is said, or when asked. */
  readonly fetch?: "with-row" | "on-demand";
}

const HASH = /^[\da-f]{64}$/;

/* oxlint-disable anti-slop/no-runtime-typeof -- a cell's value is what some device wrote: this is where it is read as a file or is not one */
/** What a cell holds, where it is a file. */
export function readFileRef(value: CellValue | undefined): FileRef | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  if (value instanceof Uint8Array || Array.isArray(value) || !("hash" in value)) return undefined;
  const { hash, size, type, name } = value;
  if (typeof hash !== "string" || !HASH.test(hash) || typeof type !== "string") return undefined;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return undefined;
  return typeof name === "string" ? { hash, size, type, name } : { hash, size, type };
}
/* oxlint-enable anti-slop/no-runtime-typeof */

/** Whether a list of media types takes one: `image/*` takes `image/png`. */
export const acceptsType = (accept: readonly string[], type: string): boolean => {
  const [bare = ""] = type.toLowerCase().split(";");
  return accept.some((each) => {
    const wanted = each.toLowerCase();
    return wanted.endsWith("/*") ? bare.startsWith(wanted.slice(0, -1)) : bare === wanted;
  });
};

const megabytes = (size: number): string => `${(size / MB).toFixed(1)} MB`;

/** Why a column does not take a file, in a sentence; nothing where it does. */
export function fileProblem(
  rules: FileRules,
  { size, type }: Pick<FileRef, "size" | "type">,
): string | undefined {
  const { maxBytes, accept } = rules;
  if (maxBytes !== undefined && size > maxBytes)
    return `the file is ${megabytes(size)}, and this column takes at most ${megabytes(maxBytes)}`;
  if (accept !== undefined && !acceptsType(accept, type))
    return `the file is ${type === "" ? "of no known type" : type}, and this column takes ${accept.join(", ")}`;
  return undefined;
}

/** Each column of a table that holds files, by its database name, and what it takes. */
export type TableFiles = ReadonlyMap<string, FileRules>;

/** A table's `files`, or nothing. A definition mistake throws at module load. */
export function tableFiles(
  name: string,
  columns: readonly string[],
  written: Readonly<Record<string, FileRules | undefined>> | undefined,
): TableFiles | undefined {
  if (written === undefined) return undefined;
  const files = new Map<string, FileRules>();
  for (const [column, rules] of Object.entries(written)) {
    if (rules === undefined) continue;
    if (!columns.includes(column)) panic(`${name}.files: there is no column "${column}"`);
    if (rules.maxBytes !== undefined && !(rules.maxBytes > 0))
      panic(`${name}.files.${column}: maxBytes is a number of bytes above zero`);
    files.set(column, rules);
  }
  return files.size === 0 ? undefined : files;
}
