import type { Logger } from "@syncmesh/engine";
import type { ServerStatus } from "@syncmesh/procedures/internal";
import type { Operate, Operation } from "@syncmesh/procedures/internal";

import { Result } from "@syncmesh/result";

import type { openTokens } from "./tokens.js";

import { decode, encode } from "../processes/codec.js";
import { mayAsk } from "./tokens.js";

/** Where a script asks a server for its operations, under the sync path. */
export const operatePath = (path: string): string => `${path.replace(/\/+$/, "")}/operate`;

/* oxlint-disable anti-slop/no-unknown-type-aliases -- what an operation is given and answers with is that operation's own, and its name says which */
/** One operation as a script sends it. */
export interface AskedOperation {
  readonly operation: Operation | "status";
  readonly given: unknown;
}

/** What it is answered with. */
export type OperationAnswer = { readonly value: unknown } | { readonly error: Error };
/* oxlint-enable anti-slop/no-unknown-type-aliases */

interface OperateDoorDeps {
  readonly path: string;
  readonly tokens: Pick<ReturnType<typeof openTokens>, "check">;
  readonly operate: Operate;
  readonly status: () => ServerStatus;
  readonly log: Logger;
}

const answered = (answer: OperationAnswer, status = 200): Response =>
  // SAFETY: the codec makes the bytes over a plain `ArrayBuffer`; the DOM's type only doubts it
  new Response(encode(answer) as Uint8Array<ArrayBuffer>, {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

/**
 * Answers a script's operations (`connectServer`), each held to what its token was made for.
 * `undefined` for a request that is not one.
 */
export function createOperateDoor({ path, tokens, operate, status, log }: OperateDoorDeps) {
  const address = operatePath(path);
  return async (request: Request): Promise<Response | undefined> => {
    if (request.method !== "POST" || new URL(request.url).pathname !== address) return undefined;
    const token = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
    const allows = await tokens.check(token ?? "");
    // one answer for no token, a wrong one and one taken back: none of them says which it was
    if (allows.isErr()) return answered({ error: allows.error }, 401);
    const read = await Result.tryPromise({
      // SAFETY: the shape `connectServer` sends; an operation this server has not is refused below
      try: async () => decode(new Uint8Array(await request.arrayBuffer())) as AskedOperation,
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (read.isErr()) return answered({ error: new Error("this is not an operation") }, 400);
    const { operation, given } = read.value;
    if (!mayAsk(allows.value, operation))
      return answered({ error: new Error(`this token was not made for ${operation}`) }, 403);
    log.info("procedure.call", `a script asked for ${operation}`, { fields: { name: operation } });
    if (operation === "status") return answered({ value: status() });
    // SAFETY: a script asks an operation with what that operation is given; both are of one release
    const done = await operate(operation, given as never);
    return answered(done.isErr() ? { error: done.error } : { value: done.value });
  };
}
