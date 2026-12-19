import type { Accessor } from "solid-js";

import { createComputed, createMemo, createSignal, onCleanup } from "solid-js";

/**
 * A rehearsal descriptor — `api.pages.create.can(input)`. `@syncmesh/procedures`'s `CanCall` satisfies
 * it structurally and is not imported.
 */
export interface CanCall {
  readonly key: string;
  readonly run: () => Promise<{ readonly isOk: () => boolean }>;
  readonly subscribe: (listener: () => void) => () => void;
}

/**
 * Whether this caller may make the write, re-asked the moment a grant registers, so every gated
 * button flips without a reload. The handler runs against the replica and rolls back — the real
 * check, not a prediction of it. `false` until the first rehearsal returns: a button drawn before
 * the verdict is a guess.
 *
 * ```tsx
 * const canCreate = createCan(() => mesh.api.pages.create.can({ spaceId: space() }));
 * <Show when={canCreate()}><NewPage /></Show>
 * ```
 *
 * **Rehearses once per key**, however often the accessor rebuilds the descriptor: a rehearsal
 * holds its handle exclusively until it rolls back, so one per rebuild would queue every write
 * the screen makes behind rehearsals nobody asked for.
 */
export function createCan(rehearsal: Accessor<CanCall>): Accessor<boolean> {
  const [allowed, setAllowed] = createSignal(false);
  const [asked, setAsked] = createSignal(0);
  const held = createMemo(rehearsal, undefined, { equals: (a, b) => a.key === b.key });

  createComputed(() => {
    const current = held();
    asked(); // the re-ask: a grant landing makes the same question worth putting again
    let live = true;
    void current.run().then(
      (verdict) => {
        if (live) setAllowed(verdict.isOk());
      },
      () => {
        if (live) setAllowed(false); // a rehearsal that could not run is not permission
      },
    );
    onCleanup(() => {
      live = false;
    });
  });
  createComputed(() => {
    const off = held().subscribe(() => setAsked((n) => n + 1));
    onCleanup(off);
  });

  return allowed;
}
