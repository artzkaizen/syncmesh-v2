/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- the thread boundary, as in protocol.ts: a `postMessage` hands over `unknown` and the `kind` is the parse */

import type { CellValue, PeerId } from "@syncmesh/kernel";
import type {
  DocumentAddress,
  DutyAsks,
  FileStanding,
  Group,
  GroupAccess,
  GroupMember,
  GroupRequest,
} from "@syncmesh/procedures/device";
import type { AnyTaggedError, Result as ResultType } from "@syncmesh/result";

import { Result, serializeTagged } from "@syncmesh/result";

/**
 * What a tab asks of the device beyond its tables: presence, files, documents, what is stuck, the
 * group it is in and what is erased.
 * Each is one message kind with a verb, answered by the host that holds the copy.
 */

/** One presence topic in one partition, by the two names that say which. */
export interface PresenceBody {
  readonly kind: "presence";
  readonly verb: "set" | "clear" | "watch" | "unwatch";
  readonly topic: string;
  readonly partition: string;
  /** With `set`: the value, as the topic declares it. */
  readonly value?: unknown;
}

export interface FileBody {
  readonly kind: "file";
  readonly verb: "put" | "get" | "keep" | "release" | "follow" | "unfollow" | "count" | "address";
  readonly hash?: string;
  /** With `put`: a `Blob` crosses as a handle on the same bytes, and is read where the copy is. */
  readonly source?: Uint8Array | Blob;
}

/**
 * One open document, under a number the tab chose. The tab edits its own replica; `push` hands the
 * device what was committed there, and the device sends back what anybody else wrote.
 */
export interface DocBody {
  readonly kind: "doc";
  readonly verb: "open" | "push" | "close";
  readonly doc: number;
  readonly address?: DocumentAddress;
  readonly update?: Uint8Array;
}

export interface RecoveryBody {
  readonly kind: "recovery";
  readonly verb:
    | "reading"
    | "export"
    | "stranded"
    | "run"
    | "acceptState"
    | "acceptTorn"
    | "rebuild";
  readonly args: readonly unknown[];
}

/** One call of `client.access`, by its own name; its arguments cross as plain data (`remote-group.ts`). */
export interface GroupBody {
  readonly kind: "group";
  readonly verb:
    | "reading"
    | Exclude<keyof GroupAccess, "group" | "subscribe" | "members" | "requests">;
  readonly args: readonly unknown[];
}

/** One ask of the device's erasures and restrictions. */
export interface DutyBody {
  readonly kind: "duty";
  readonly verb: keyof DutyAsks;
  readonly args: readonly unknown[];
}

/** The group a device is in, whole, as its host pushes it to every tab. */
export interface GroupReading {
  readonly group: Group | undefined;
  readonly members: readonly GroupMember[];
  /** Who asks to be let in, each instant as epoch nanoseconds. */
  readonly requests: readonly (Omit<GroupRequest, "at"> & { readonly at: bigint })[];
}

export type MemberBody = PresenceBody | FileBody | DocBody | RecoveryBody | GroupBody | DutyBody;

/** A person at a topic as they cross a port: the instant as epoch nanoseconds. */
export interface PeerReading {
  readonly peerId: PeerId;
  readonly account: string | undefined;
  readonly value: Readonly<Record<string, CellValue>>;
  readonly at: bigint;
}

/** What opening a document answers: the device's replica whole, and the id the tab's edits are made as. */
export interface DocOpened {
  readonly snapshot: Uint8Array;
  readonly replica: bigint;
  readonly status: "current" | "behind" | "invalidated";
}

/** What the device says of an open document afterwards: where it stands, and what the tab lacks. */
export interface DocMoved {
  readonly status: "current" | "behind" | "invalidated";
  readonly update?: Uint8Array;
}

/**
 * Something the host says to one tab unasked.
 *
 * `opening` is said while the device's copy is not open yet, so a tab waiting on it knows its
 * host is alive, with what the copy waits on where the device knows; `blocked` says the copy will
 * not open on this host, and why. `busy` is said while one ask takes long.
 */
export type MemberPush =
  | {
      readonly kind: "member";
      readonly member: "presence" | "doc" | "busy" | "file";
      /** Which topic and partition, or which document. */
      readonly key: string;
      readonly payload: unknown;
    }
  | {
      readonly kind: "member";
      readonly member: "opening" | "blocked";
      readonly key: string;
      /** The sentence, in the device's own words. */
      readonly payload: string | null;
    };

/** How a file stands on the device, as it crosses a port. */
export interface FileReading extends Omit<FileStanding, "error"> {
  readonly error: Record<string, unknown> | undefined;
}

/** The key under which a tab is told how many files only its device has: no file is named so. */
export const ONLY_HERE = "";

/** A file as the device hands it to a tab: its bytes as a handle, and what they are. */
export interface FileHanded {
  readonly blob: Blob;
  readonly type: string;
  readonly name?: string | undefined;
}

/** A `Result` as it crosses a port, where a class instance would arrive as a bare object. */
export type ResultWire =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: Record<string, unknown> };

const isTagged = (error: Error): error is AnyTaggedError => "_tag" in error;

/** An error as it crosses: its tag and fields when it has them, its sentence otherwise. */
export const errorWire = (error: Error): Record<string, unknown> =>
  isTagged(error) ? serializeTagged(error) : { _tag: "Error", message: error.message };

export const resultWire = (result: ResultType<unknown, Error>): ResultWire =>
  result.isOk() ? { ok: true, value: result.value } : { ok: false, error: errorWire(result.error) };

/** The other end of {@link resultWire}; `revive` turns the error back into what it was. */
export const reviveResult = <T>(
  wire: ResultWire,
  revive: (error: Record<string, unknown>) => Error,
): ResultType<T, Error> =>
  // SAFETY: the host answers each ask with what that ask's own method returned
  wire.ok ? Result.ok(wire.value as T) : Result.err(revive(wire.error));
