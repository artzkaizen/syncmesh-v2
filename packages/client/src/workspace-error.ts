import { TaggedError } from "@syncmesh/result";

/** A protected operation refused by the current workspace or its host policy. */
export class WorkspaceUnavailable extends TaggedError("WorkspaceUnavailable")<{
  message: string;
  cause?: unknown;
}> {}
