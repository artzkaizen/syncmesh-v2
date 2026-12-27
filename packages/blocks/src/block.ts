import type { TreeID } from "loro-crdt";

import { TaggedError } from "@syncmesh/result";

import type { Kind } from "./kinds.js";

/** One block as the view lists it: the tree flattened depth-first. */
export interface Block {
  readonly id: TreeID;
  readonly kind: Kind;
  readonly depth: number;
  readonly md: string;
  readonly checked: boolean;
  readonly reference?: string;
  /** 1-based position within a run of numbered siblings; 0 for other kinds. */
  readonly number: number;
}

/** Where the caret goes after an operation. */
export interface Caret {
  readonly block: TreeID;
  /** UTF-16 offset in the block's text. */
  readonly at: number;
}

/** A block id that is not a live block of this page. */
export class UnknownBlock extends TaggedError("UnknownBlock")<{ block: string; message: string }> {}

/** Loro refused an edit. */
export class LoroRefused extends TaggedError("LoroRefused")<{ message: string }> {}

export type BlockError = UnknownBlock | LoroRefused;

/** Thrown inside an operation, turned into a value at its edge. */
export class Unknown {
  constructor(readonly block: string) {}
}

export type Parent = TreeID | undefined;
