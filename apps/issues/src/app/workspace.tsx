import type { ReactNode } from "react";

import { useMemo } from "react";
import { useQuery } from "syncmesh/react";

import { CatalogHeld } from "./context.js";
import { api } from "./sync.js";
import { Toasts } from "./toasts.js";
import { byId } from "./view.js";

/**
 * The small tables every screen is drawn through: teams, people, labels and projects. They are
 * live, so a team renamed on another device changes its chips here without a reload.
 */
export function Workspace({ children }: { readonly children: ReactNode }) {
  const teams = useQuery(api.teams.list()).data;
  const members = useQuery(api.members.list()).data;
  const labels = useQuery(api.labels.list({})).data;
  const projects = useQuery(api.projects.list({})).data;
  const tags = useQuery(api.issueLabels.list()).data;

  // the rows keep their identity between changes that did not touch these tables, so the four
  // indexes are built again when the data changes and on no other render
  const catalog = useMemo(
    () => ({
      teams,
      members,
      labels,
      projects,
      tags,
      team: byId(teams),
      member: byId(members),
      label: byId(labels),
      project: byId(projects),
    }),
    [teams, members, labels, projects, tags],
  );

  return (
    <CatalogHeld value={catalog}>
      {children}
      <Toasts />
    </CatalogHeld>
  );
}
