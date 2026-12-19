/**
 * `@syncmesh/blocks` — block editing over a page kept in a `loro@1` doc column: the tree, the
 * Markdown shortcuts, the caret. A port of `crates/syncmesh-blocks`; same tree, same meta keys.
 */
export type { Block, BlockError, Caret } from "./block.js";
export { LoroRefused, UnknownBlock } from "./block.js";
export type { KindInfo } from "./kinds.js";
export { KINDS, Kind, META, TREE, isAtomic, isList, matchKinds, storedKind } from "./kinds.js";
export { Page } from "./page.js";
export { spliceTo } from "./splice.js";

export { RECORD_ID, inline } from "./inline.js";
export type { Mark, Segment } from "./inline.js";
