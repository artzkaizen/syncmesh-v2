import { decodeCbor, encodeCbor } from "@syncmesh/wire";

import type { FrameClass } from "./frame-parts.js";

import { KIND, frameClass } from "./frame-parts.js";

/**
 * Frames that leave together, as one.
 *
 * Each frame on its own costs 41 bytes of sealing and wakes the radio at both ends, and what
 * follows a small write is several small frames at the same moment. A far side says in the first
 * frame of a link that it reads these; one that says nothing is sent every frame by itself.
 */

/** What a build says it can read, beside its protocol version; each includes the ones before it. */
export const READS_BUNDLES = 1;
export const READS_MOVES = 2;
export const READS_RECORDS = 3;
/** Records packed together (`packed.ts`), and authors by the short of their name (`short-names.ts`). */
export const READS_SHORT = 4;
/** An event that comes before the ones it follows, to be taken in as it is (`owing.ts`). */
export const READS_AHEAD = 5;

/** Under what counts as small on a packet link, so a bundle still goes ahead of a file. */
export const MOST_BUNDLED_BYTES = 3800;

/** Everything but what is large, what a newer value replaces, and what a link reads for itself. */
const ALONE = new Set<FrameClass>([
  KIND.presence,
  KIND.snapshot,
  KIND.version,
  KIND.file,
  KIND.alive,
  KIND.bundle,
]);
export const bundles = (cls: FrameClass): boolean => !ALONE.has(cls);

export const bundleFrame = (frames: readonly Uint8Array[]): Uint8Array =>
  encodeCbor([KIND.bundle, [...frames]]);

/** What a frame is made of: itself, or each frame of a bundle in its order. */
export const unbundled = (frame: Uint8Array): readonly Uint8Array[] => {
  if (frameClass(frame) !== KIND.bundle) return [frame];
  const outer = decodeCbor(frame).unwrapOr(undefined);
  const inner = Array.isArray(outer) ? outer[1] : undefined;
  if (!Array.isArray(inner)) return [frame];
  return inner.filter((each): each is Uint8Array => each instanceof Uint8Array);
};
