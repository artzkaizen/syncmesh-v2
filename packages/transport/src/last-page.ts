import type { Unsubscribe } from "@syncmesh/engine";

/** Whether a source has handed over everything it had, on the link that stands. */
export interface LastPage {
  /**
   * `true` once the last page of a catch-up has arrived on the link held now. No deadline makes
   * it so, and it is `false` again from the moment that link drops.
   */
  readonly held: () => boolean;
  /** Calls back each time {@link LastPage.held} changes. */
  readonly subscribe: (listener: () => void) => Unsubscribe;
}
