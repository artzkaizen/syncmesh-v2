/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- the inspector's own vocabulary passes through here unread: what a read answers is `@syncmesh/devtools`' to parse */

import type { Mesh } from "@syncmesh/client";

/** How a page reads a copy another thread holds: what is asked, what moved, and what is held by hand. */
export interface InspectedElsewhere {
  readonly read: (name: string, args?: readonly unknown[]) => Promise<unknown>;
  readonly watch: (listener: (moved: unknown) => void) => () => void;
  readonly onForced: (listener: (held: unknown) => void) => () => void;
}

/**
 * Where `syncmesh/devtools` reads this device: the copy itself where this thread holds it, or a
 * way to ask the thread that does. One door per copy, so another door is another person's copy.
 */
export type InspectDoor =
  | { readonly here: Promise<Mesh> }
  | { readonly elsewhere: InspectedElsewhere };
