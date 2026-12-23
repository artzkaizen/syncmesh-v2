import type { PeerId } from "@syncmesh/kernel";
import type { AuthUser, ProcedureCall, ServerAccess, ServerFetch } from "@syncmesh/procedures";
import type { Watched, Write } from "@syncmesh/procedures/device";
import type { Operate, ServerStatus, StatusLedger } from "@syncmesh/procedures/internal";
import type { RelayHost } from "@syncmesh/relay";
import type { Result as ResultType } from "@syncmesh/result";

import { panic } from "@syncmesh/result";

import type { Asked, PassedAnswer, PassedCall, Question, Questions } from "./messages.js";

import { passResponse, receiveRequest } from "./messages.js";

/** What the process that runs sync answers from: the server it opened, by the members it is asked through. */
export interface Answering {
  readonly fetch: ServerFetch;
  readonly handler: (request: Request) => Promise<Response>;
  readonly call: ProcedureCall;
  readonly custody?: RelayHost;
  readonly access: ServerAccess;
  readonly recheck: (userId: string) => Promise<void>;
  readonly status: Watched<ServerStatus>;
  readonly operate: Operate;
  readonly hold?: (room: string) => Promise<void>;
  // oxlint-disable-next-line anti-slop/no-unknown-type-aliases -- the app's procedures as they are walked by name
  readonly api: object;
  readonly as: (user: AuthUser) => object;
  readonly mesh: {
    readonly engine: { readonly peerId: PeerId };
    readonly operations?: StatusLedger;
  };
}

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-type-aliases, anti-slop/no-runtime-typeof, anti-slop/no-object-parameters -- a procedure is found by its name and called with what its caller sent, which its own schema parses */
type Callable = ((input: unknown) => PromiseLike<ResultType<unknown, Error>>) & {
  readonly can?: (input: unknown) => PromiseLike<ResultType<void, Error>>;
};

/** The procedure a path names in an api: what `api.notes.add` is to `"notes.add"`. */
export const callable = (api: object, path: string): Callable => {
  let node: unknown = api;
  for (const step of path.split("."))
    // SAFETY: an api is objects down to its procedures, and a step that names nothing ends the walk
    node = (node as Readonly<Record<string, unknown>> | undefined)?.[step];
  // SAFETY: a leaf of an api is what this calls: a function of the procedure's input
  return typeof node === "function"
    ? (node as Callable)
    : panic(`${path} is not a procedure of this server: its processes run different code`);
};

const isWrite = (value: unknown): value is Write<unknown> =>
  typeof value === "object" && value !== null && "heldBy" in value && "accepted" in value;

const called = async (server: Answering, call: PassedCall): Promise<PassedAnswer> => {
  const leaf = callable(call.as === undefined ? server.api : server.as(call.as), call.path);
  const ended = await (call.rehearse ? leaf.can?.(call.input) : leaf(call.input));
  if (ended === undefined) return panic(`${call.path} is not a write, so there is no \`can\``);
  if (ended.isErr()) return { error: ended.error };
  const { value } = ended;
  if (!isWrite(value)) return { value };
  const { id, data, changes, partition, at } = value;
  const own = server.mesh.engine.peerId;
  return { write: { id, data, changes, partition, atMs: at.epochMilliseconds, server: own } };
};
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-type-aliases, anti-slop/no-runtime-typeof, anti-slop/no-object-parameters */

type Answers = {
  readonly [Q in Question]: (
    server: Answering,
    sent: Questions[Q]["sent"],
  ) => Promise<Questions[Q]["answer"]>;
};

const ANSWERS: Answers = {
  request: async (server, { request, by }) =>
    passResponse(await server[by](receiveRequest(request))),
  gate: async (server, { request, room }) => {
    const refused = await server.custody?.gate(receiveRequest(request), room);
    return refused === undefined ? undefined : passResponse(refused);
  },
  call: (server, { name, input, beside }) => server.call(name, input, beside),
  api: called,
  write: async (server, id) => (await server.mesh.operations?.get(id))?.unwrapOr(undefined),
  vouches: async (server, { peer, seq }) =>
    (await server.mesh.operations?.vouches(peer, seq))?.unwrapOr([]) ?? [],
  access: async (server, { change, user, device }) => {
    if (change === "refresh") await server.access.refresh(user);
    else if (change === "recheck") await server.recheck(user);
    else {
      const ended = await server.access.revoke(user, device === undefined ? {} : { device });
      if (ended.isErr()) return ended.error;
    }
    return undefined;
  },
  operate: async (server, { operation, given }) => {
    // SAFETY: a process asks an operation with what that operation is given, and both sides of a
    // server run one build
    const done = await server.operate(operation, given as never);
    return done.isErr() ? { error: done.error } : { value: done.value };
  },
  hold: async (server, room) => {
    await server.hold?.(room);
    return undefined;
  },
  status: (server) => Promise.resolve(server.status.get()),
};

/** Answers one question with the server this process opened. */
export const answer = <Q extends Question>(
  server: Answering,
  question: Q,
  sent: Questions[Q]["sent"],
): Promise<Questions[Q]["answer"]> => ANSWERS[question](server, sent);

/** {@link answer} for a question another process sent, whose name is known only as it arrives. */
export const answerAsked = (server: Answering, asked: Asked) =>
  // SAFETY: an `Asked` pairs each name with what that name sends
  answer(server, asked.question, asked.sent as never);
