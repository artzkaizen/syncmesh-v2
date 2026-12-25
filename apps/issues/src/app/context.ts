import { createContext, useContext } from "react";

import type { IssueLabelRow, IssueRow, LabelRow, MemberRow, ProjectRow, TeamRow } from "./view.js";

/*
 * What every screen reads and no screen should be handed down four levels of props. A `.ts` file,
 * because Fast Refresh only takes a module whose every export is a component: `workspace.tsx`
 * provides these.
 */

/** The workspace's small tables, plus the lookups every row does against them. */
export interface Catalog {
  readonly teams: readonly TeamRow[];
  readonly members: readonly MemberRow[];
  readonly labels: readonly LabelRow[];
  readonly projects: readonly ProjectRow[];
  /** Every label attachment in the workspace: one read behind a hundred rows of chips. */
  readonly tags: readonly IssueLabelRow[];
  readonly team: ReadonlyMap<string, TeamRow>;
  readonly member: ReadonlyMap<string, MemberRow>;
  readonly label: ReadonlyMap<string, LabelRow>;
  readonly project: ReadonlyMap<string, ProjectRow>;
}

export const CatalogHeld = createContext<Catalog | undefined>(undefined);

const NONE: readonly IssueRow[] = [];

/**
 * The rows this screen is currently drawing, for the panel drawn beside them.
 *
 * A context and not a prop because the panel is the layout's `<Outlet />` rather than its child,
 * and the array is the list's own snapshot passed by reference — nothing is copied and nothing is
 * cached, so the two views cannot drift. What it is *for* is in `view.ts`'s `issuePanel`: a panel
 * whose own read comes back empty about a row the list is still drawing has not learned that the
 * row is absent, and must not say so.
 */
export const ShownRows = createContext<readonly IssueRow[]>(NONE);

export function useCatalog(): Catalog {
  const held = useContext(CatalogHeld);
  if (held === undefined) throw new Error("a component asked for the catalog outside <Workspace>");
  return held;
}

/** The rows on screen, empty outside the layout that provides them. */
export const useShownRows = (): readonly IssueRow[] => useContext(ShownRows);
