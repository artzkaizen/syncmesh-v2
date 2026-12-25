import type { RowWriteStatus } from "syncmesh";

import { syncNote } from "./sync-note.js";
import { COLOR, SEVERITY_COLOR, TEXT } from "./ui.js";

/** What became of the last write to this issue, selected with the issue itself. */
export function SyncBadge({ sync }: { readonly sync: RowWriteStatus | undefined }) {
  const note = syncNote(sync);
  if (note === undefined) return null;
  return (
    <span
      style={{
        ...TEXT.xs,
        color: note.severity === "critical" ? SEVERITY_COLOR.critical : COLOR.textDim,
      }}
      title={note.detail}
    >
      {note.label}
    </span>
  );
}
