import type { PeerId } from "@syncmesh/kernel";

import type { LinkHealth } from "./link-health.js";

/** The links to one peer, each by the name of its medium. */
interface Links {
  readonly health: ReadonlyMap<{ readonly id: string }, Pick<LinkHealth, "use" | "check">>;
}

/**
 * Which peers are not reached over a medium, though there is a link. On a network that got useless the
 * old links end and new ones are made at once, and each of those has to answer first.
 */
export const createUse = (sessions: ReadonlyMap<PeerId, Links>) => {
  const bad = new Set<string>();
  return {
    /**
     * A link over this medium is of use, or is not. Answers whether it is there and too slow. The
     * others over the medium are asked at once where it is not: one that nothing was sent on lately
     * would look well for minutes.
     */
    seen: (link: string, health: Pick<LinkHealth, "use" | "lost">): boolean => {
      const use = health.use();
      if (use === "some") bad.delete(link);
      if (use === "none" && !bad.has(link)) {
        bad.add(link);
        for (const { health: all } of sessions.values())
          for (const [{ id }, each] of all) if (id === link && each !== health) each.check();
      }
      return use === "none" && !health.lost();
    },
    none: (link: string): ReadonlySet<PeerId> =>
      new Set(
        [...sessions].flatMap(([peer, { health }]) =>
          [...health].some(([{ id }, state]) => {
            const use = state.use();
            return id === link && (use === "none" || (use === "unknown" && bad.has(link)));
          })
            ? [peer]
            : [],
        ),
      ),
  };
};
