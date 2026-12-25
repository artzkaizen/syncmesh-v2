import type { CellValue, PeerId } from "@syncmesh/kernel";
import type { Act } from "@syncmesh/storage";

import { TaggedError } from "@syncmesh/result";

import type { What } from "./collect.js";

/** An erasure or a restriction could not be made, or can no longer be taken back. */
export class ActRefused extends TaggedError("ActRefused")<{ message: string }> {}

/** What an act is asked for with. */
export interface ActAsked {
  readonly kind: Act["kind"];
  readonly what: What;
  /** How long the rows are only hidden before they go, in milliseconds. */
  readonly after: number;
  readonly reason?: string | undefined;
  readonly until?: number | undefined;
  readonly then?: Act["then"];
  /** The server may open the sealed partitions the rows may be in, for this one act. */
  readonly openSealed?: boolean | undefined;
}

/** An act as it is told: what it came to, and which devices have heard. Plain data, times in milliseconds. */
export interface ActReading {
  readonly id: string;
  readonly kind: Act["kind"];
  readonly state: Act["state"];
  readonly reason: string | undefined;
  readonly madeAt: number;
  readonly takesEffect: number;
  readonly until: number | undefined;
  readonly rows: number;
  readonly events: number;
  readonly files: number;
  readonly devices: {
    readonly heard: number;
    readonly notYet: readonly { readonly device: PeerId; readonly lastSeen: number | undefined }[];
    /** Devices whose access ended, which hear when they next meet any other. */
    readonly ended: number;
  };
}

/** The rows of a restriction, each by its table and key. */
export type ReadRows = readonly {
  readonly table: string;
  readonly key: string;
  readonly partition: string | undefined;
  readonly row: Readonly<Record<string, CellValue>>;
}[];
