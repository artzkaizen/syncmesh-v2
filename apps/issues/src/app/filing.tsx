import { useCan } from "syncmesh/react";

import { useCatalog } from "./context.js";
import { say } from "./say.js";
import { api } from "./sync.js";
import { INPUT, SPACE } from "./ui.js";

/**
 * Files an issue in the team on screen, or in the first one. It is there at once, on this browser's
 * own copy, as `ENG-•`: its number is the server's to give, when the issue gets there.
 */
export function Filing({ teamId }: { readonly teamId: string | null }) {
  const { teams } = useCatalog();
  const team = teams.find((each) => each.id === teamId) ?? teams[0];
  const mayFile = useCan(api.issues.create.can({ teamId: team?.id ?? "none", title: "may I?" }));
  if (team === undefined || !mayFile) return null;
  const file = (form: FormData) => {
    const title = String(form.get("title")).trim();
    return title === ""
      ? undefined
      : say(api.issues.create({ teamId: team.id, title, status: "todo" }));
  };
  return (
    <form action={file} style={{ padding: `${String(SPACE.sm)}px ${String(SPACE.lg)}px` }}>
      <input
        aria-label="New issue"
        maxLength={256}
        name="title"
        placeholder={`File an issue in ${team.name}…`}
        style={INPUT}
      />
    </form>
  );
}
