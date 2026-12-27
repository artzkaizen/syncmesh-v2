import { ServerUnreachable } from "@syncmesh/procedures";

/** How long a caller is told to wait before asking again: a hand-over is usually over by then. */
const ASK_AGAIN_SECONDS = "1";

/**
 * The answer to a request no process could answer: a 503 in the form every failure of the server
 * has, whose sentence says whether the request may have run.
 */
export const unanswered = ({ message }: Error): Response =>
  Response.json(
    { code: "ServerUnreachable", message },
    { status: 503, headers: { "retry-after": ASK_AGAIN_SECONDS } },
  );

/** The same, as the failure a call made by the app's own code ends with. */
export const unansweredCall = (path: string, { message }: Error): ServerUnreachable =>
  new ServerUnreachable({ path, message });
