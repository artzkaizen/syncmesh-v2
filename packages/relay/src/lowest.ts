import type { Cursors } from "@syncmesh/engine";
import type { PeerId, SeqNum } from "@syncmesh/kernel";

/** Per author, the lowest position any of these sets names: what all of them stand for together. */
export const lowest = (sets: readonly { readonly coverage: Cursors }[]): Map<PeerId, SeqNum> => {
  const found = new Map<PeerId, SeqNum>();
  for (const { coverage } of sets)
    for (const [author, seq] of coverage)
      if (seq < (found.get(author) ?? Infinity)) found.set(author, seq);
  return found;
};
