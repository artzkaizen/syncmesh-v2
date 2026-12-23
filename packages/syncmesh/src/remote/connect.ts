import type {
  FilesMoved,
  Operate,
  OperatedSchema,
  ServerOperations,
  ServerStatus,
} from "@syncmesh/procedures/internal";
import type { Result as ResultType } from "@syncmesh/result";
import type { ColumnsMap, StandardSchemaV1, UserFields } from "@syncmesh/schema";

import { environment, serverOperations } from "@syncmesh/procedures/internal";
import { Result } from "@syncmesh/result";

import type { AskedOperation, OperationAnswer } from "./door.js";

import { decode, encode } from "../processes/codec.js";
import { operatePath } from "./door.js";

export interface ConnectOptions<C extends ColumnsMap, S extends StandardSchemaV1 | undefined> {
  /** The server's sync path: `"https://app.example/sync"`. */
  readonly url: string;
  /** A token `bunx syncmesh token` made; `SYNCMESH_TOKEN` when absent. */
  readonly token?: string | undefined;
  /** The app's schema, which types the tables an operation names. */
  readonly schema: OperatedSchema & { readonly tables: object; readonly user?: S } & {
    readonly "~columns"?: C;
  };
}

/** A running server's operations, from a script: what `connectServer` answers. */
export type ConnectedServer<C extends ColumnsMap, F> = ServerOperations<C, F> & {
  /** What the server is doing, and what is stuck, read now. */
  readonly status: () => Promise<ResultType<ServerStatus, Error>>;
  readonly files: {
    /**
     * Moves the files the server keeps from its database to the `fileStore` it was given, or back,
     * one at a time while it goes on answering.
     */
    readonly move: (to: "database" | "store") => Promise<ResultType<FilesMoved, Error>>;
  };
};

/** The server could not be reached, or did not answer as one. */
const unreachable = (url: string, cause: unknown): Error =>
  new Error(`the server at ${url} did not answer`, { cause });

/**
 * A running server's operations from a cron job, a queue worker or an import script. The script
 * opens no database and runs no sync: it asks the server that does, and may ask only what its
 * token was made for.
 *
 * @example
 * const server = connectServer({ url: "https://app.example/sync", schema });
 * await server.import(products, rows, { job: "catalogue-2026-12" });
 */
export function connectServer<
  C extends ColumnsMap = ColumnsMap,
  S extends StandardSchemaV1 | undefined = undefined,
>({ url, token, schema }: ConnectOptions<C, S>): ConnectedServer<C, UserFields<S>> {
  const presented = token ?? environment()["SYNCMESH_TOKEN"];
  const address = operatePath(url);
  const ask = async (asked: AskedOperation): Promise<ResultType<never, Error>> => {
    const sent = await Result.tryPromise({
      try: async () => {
        const answer = await fetch(address, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(presented !== undefined && { authorization: `Bearer ${presented}` }),
          },
          // SAFETY: the codec makes the bytes over a plain `ArrayBuffer`
          body: encode(asked) as Uint8Array<ArrayBuffer>,
        });
        // SAFETY: what the door answers with, whatever its status
        return decode(new Uint8Array(await answer.arrayBuffer())) as OperationAnswer;
      },
      catch: (cause) => unreachable(url, cause),
    });
    return sent.andThen((answer) =>
      "error" in answer
        ? Result.err(answer.error)
        : // SAFETY: an operation is answered with its own answer, and the caller's type names it
          Result.ok(answer.value as never),
    );
  };
  const operate: Operate = (operation, given) => ask({ operation, given });
  return {
    ...serverOperations<C, UserFields<S>>(schema, operate),
    status: () => ask({ operation: "status", given: {} }),
    files: { move: (to) => operate("files.move", { to }) },
  };
}
