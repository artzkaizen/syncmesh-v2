import type { ServerFetch } from "@syncmesh/procedures";
import type { ServerFace } from "@syncmesh/procedures/internal";
import type { RelayHost } from "@syncmesh/relay";

import { accessPath, noteRemoteAddress } from "@syncmesh/procedures";
import { remoteAddress } from "@syncmesh/procedures/internal";
import { asksUpgrade, createStreamDoor, requestRoom } from "@syncmesh/relay";
import { Result, panic } from "@syncmesh/result";

import type { Answering } from "./answers.js";
import type { Ask, Receiver } from "./asking.js";
import type { SocketsDeps } from "./sockets.js";
import type { Turn } from "./turn.js";

import { passedPath } from "./asking.js";
import { passRequest, receiveResponse } from "./messages.js";
import { createSockets } from "./sockets.js";
import { unanswered } from "./unanswered.js";

/** Methods that change nothing: one whose answer was lost may be asked again. */
const READS = new Set(["GET", "HEAD", "OPTIONS"]);

export interface DoorDeps extends SocketsDeps {
  readonly turn: Turn<Answering>;
  readonly ask: Ask;
  readonly receiver: Receiver;
  readonly face: ServerFace;
}

const pathname = (request: Request): string => new URL(request.url).pathname;

/** What only the process that runs sync has, for a member of the server that is asked for it. */
export const runningServer = <B>(turn: Turn<B>, what: string): B =>
  turn.now()?.built ??
  panic(`${what} is the running server's own, and another process of this server runs sync`);

/** The rooms as any process mounts them. */
const servedRooms = (deps: DoorDeps): RelayHost => {
  const { turn } = deps;
  const rooms = (what: string): RelayHost =>
    runningServer(turn, what).custody ?? panic("this server serves no rooms");
  return {
    ...createSockets(deps),
    get peerId() {
      return rooms("custody.peerId").peerId;
    },
    admits: (request, room) => rooms("custody.admits").admits(request, room),
    roomName: (room) => room,
    acquire: (room) => rooms("custody.acquire").acquire(room),
    live: () => turn.now()?.built?.custody?.live() ?? 0,
    atCapacity: (room) => turn.now()?.built?.custody?.atCapacity(room) ?? false,
    flush: () => turn.now()?.built?.custody?.flush() ?? Promise.resolve(),
    close: () => turn.now()?.built?.custody?.close() ?? Promise.resolve(),
  };
};

/**
 * What a mount hands its requests and connections to, in any process: answered here where sync
 * runs, and passed to the process that runs it otherwise.
 */
export function createDoor(deps: DoorDeps) {
  const { turn, ask, receiver, face } = deps;
  const { path } = face;
  const custody = servedRooms(deps);
  const passOn = async (request: Request, by: "handler" | "fetch", safe: boolean) => {
    const answered = await Result.tryPromise({
      try: async () =>
        receiveResponse(
          await ask("request", { request: await passRequest(request), by }, { safe }),
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return answered.isOk() ? answered.value : unanswered(answered.error);
  };
  const enrolment = accessPath(path);
  // held by the process that was asked: its rooms are the ones a socket would reach from here
  const streams = createStreamDoor(custody, { path });
  const route = async (request: Request, by: "handler" | "fetch"): Promise<Response> => {
    const posts = request.method === "POST";
    if (posts && pathname(request) === passedPath(path)) return receiver.answer(request);
    const streamed = streams.take(request);
    if (streamed !== undefined) return streamed;
    const enrols = posts && pathname(request) === enrolment;
    const here = turn.now()?.built;
    if (here === undefined) return passOn(request, by, enrols || READS.has(request.method));
    if (!enrols) return here[by](request);
    // access is signed from what this process knows, so it is handed out only while this is
    // still the server: a revocation the next owner heard is not known here
    const again = request.clone();
    noteRemoteAddress(again, remoteAddress(request));
    const answered = await here[by](request);
    return (await turn.confirm()) ? answered : passOn(again, by, true);
  };

  // SAFETY: the two overloads differ only in whether Bun's server is passed, and `undefined` is
  // answered only for an upgrade it took
  const fetch = (async (request: Request, upgrading?: Parameters<ServerFetch>[1]) => {
    noteRemoteAddress(request, upgrading?.requestIP?.(request)?.address);
    // never the running server's own `fetch`: it answers every GET with a room described, which is
    // a relay's port and not this one, whose GETs are the app's routes
    if (!asksUpgrade(request)) return route(request, "handler");
    // a room is served at its own name, and under the sync path, where another process asks for it
    const named = decodeURIComponent(requestRoom(request));
    const prefix = `${path.replaceAll(/^\/+|\/+$/g, "")}/`;
    const room = named.startsWith(prefix) ? named.slice(prefix.length) : named;
    const refused = await custody.gate(request, room);
    if (refused !== undefined) return refused;
    const upgraded = upgrading?.upgrade(request, { data: { room } });
    return upgraded === true
      ? undefined
      : new Response("syncmesh: hand Bun's server to fetch as its second argument", {
          status: 426,
        });
  }) as ServerFetch;
  return {
    custody,
    fetch,
    handler: (request: Request) => route(request, "handler"),
    closeStreams: streams.close,
  };
}
