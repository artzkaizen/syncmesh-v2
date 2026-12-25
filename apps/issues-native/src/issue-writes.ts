import type { IssueStatus } from "@syncmesh/issues";

import { useMemo } from "react";

import { attempt } from "./attempt";
import { api } from "./sync";

/** One pick per question the sheet asks about an issue, each a write. */
export const useIssueWrites = (id: string, attachedIds: ReadonlySet<string>) =>
  useMemo(
    () => ({
      pickStatus: (status: string) =>
        attempt(
          "The status change",
          // SAFETY: every key came from `STATUS_CHOICES`, which is the procedure's own enum
          api.issues.setStatus({ id, status: status as IssueStatus }),
        ),
      pickPriority: (level: string) =>
        attempt("The priority change", api.issues.edit({ id, priority: Number(level) })),
      // the empty key is "nobody", which the procedure takes as an explicit null
      pickAssignee: (who: string) =>
        attempt("The assignment", api.issues.assign({ id, assigneeId: who === "" ? null : who })),
      pickLabel: (labelId: string) =>
        attachedIds.has(labelId)
          ? attempt("Removing the label", api.issueLabels.detach({ issueId: id, labelId }))
          : attempt("Adding the label", api.issueLabels.attach({ issueId: id, labelId })),
    }),
    [attachedIds, id],
  );
