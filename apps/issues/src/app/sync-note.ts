import type { RowWriteStatus } from "syncmesh";

/** What the detail header says about the last write to an issue, when there is anything to say. */
export interface SyncNote {
  readonly label: string;
  /** The sentence behind the label, on hover: the same fact, for somebody who wants the detail. */
  readonly detail: string;
  readonly severity: "pending" | "critical";
}

const NOTES = {
  "not-reached": {
    label: "On this device only",
    detail:
      "The server has not taken this write yet, so nobody else can see it. It is kept here and goes out by itself when the server is reachable.",
    severity: "pending",
  },
  waiting: {
    label: "Waiting",
    detail: "The server has this write and has not decided on it yet.",
    severity: "pending",
  },
  refused: {
    label: "Refused",
    detail: "The server turned this write away.",
    severity: "critical",
  },
  corrected: {
    label: "Overruled",
    detail: "The server wrote over this write.",
    severity: "critical",
  },
} satisfies Record<Exclude<RowWriteStatus["server"], "accepted">, SyncNote>;

/** A write that was accepted says nothing: that is how a write ordinarily ends. */
export function syncNote(status: RowWriteStatus | undefined): SyncNote | undefined {
  if (status === undefined || status.server === "accepted") return undefined;
  const note = NOTES[status.server];
  return status.reason === undefined ? note : { ...note, detail: status.reason.message };
}
