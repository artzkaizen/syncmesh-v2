import type { OwnerRow } from "@syncmesh/postgres";
import type { RelayDial, RelayHost, RelaySocket, SocketSession } from "@syncmesh/relay";

import {
  DEFAULT_LIMITS,
  REFUSAL_HEADER,
  ROOM_UNAVAILABLE,
  capacityRefusal,
  createSender,
  webSocketDial,
} from "@syncmesh/relay";
import { Result } from "@syncmesh/result";

import type { Answering } from "./answers.js";
import type { Ask, Receiver } from "./asking.js";
import type { Turn } from "./turn.js";

import { under } from "./asking.js";
import { fromBase64, toBase64 } from "./codec.js";
import { passRequest, receiveResponse } from "./messages.js";
import { sealQuestion } from "./sealed.js";
import { unanswered } from "./unanswered.js";

/** The header a process says who it is in, on a socket it opens for a device it let in. */
const PROCESS_HEADER = "x-syncmesh-process";

/** How many frames may wait for a device that reads slowly: a room's own ceiling. */
const WAITING_FRAMES = 1000;

export interface SocketsDeps {
  readonly turn: Turn<Answering>;
  readonly ask: Ask;
  readonly receiver: Receiver;
  /** The sync path. */
  readonly path: string;
  readonly maxBacklogBytes?: number | undefined;
}

/** The address of one room at the process that runs sync. */
const roomAddress = (owner: OwnerRow, path: string, room: string): string =>
  under(
    (owner.address ?? "").replace(/^http/, "ws"),
    // a partition's own colon stays as it is, so the room is named the same at both ends
    under(path, `/${encodeURIComponent(room).replaceAll("%3A", ":")}`),
  );

/**
 * The sync connections of one process, wherever sync runs. The rooms are the owner's: here, a
 * socket is handed to them, and in any other process its frames go both ways over a socket of
 * its own to the owner, unread and unkept. When the owner changes, every socket passed to the
 * last one is hung up on, and its device joins again and resumes.
 */
export function createSockets(deps: SocketsDeps) {
  const { turn, ask, receiver, path } = deps;
  const maxBytes = deps.maxBacklogBytes ?? DEFAULT_LIMITS.maxBacklogBytes;

  /** Whether another process of this server opens this socket, for a device the owner let in. */
  const fromProcess = (request: Request, room: string): boolean | undefined => {
    const said = request.headers.get(PROCESS_HEADER);
    if (said === null) return undefined;
    // what is sealed is the room this one socket is for
    return receiver.open(fromBase64(said)) === room;
  };

  const gate: RelayHost["gate"] = async (request, room) => {
    const passed = fromProcess(request, room);
    if (passed === false)
      return new Response("syncmesh: this is not a process of this server", {
        status: 403,
        headers: { [REFUSAL_HEADER]: "process" },
      });
    const here = turn.now()?.built?.custody;
    if (passed === true) return here?.atCapacity(room) === true ? capacityRefusal() : undefined;
    const asked = await Result.tryPromise(async () => {
      if (here === undefined)
        return ask("gate", { request: await passRequest(request, false), room }, { safe: true });
      return undefined;
    });
    if (asked.isErr()) return unanswered(asked.error);
    if (here === undefined) return asked.value && receiveResponse(asked.value);
    const refused = await here.gate(request, room);
    // whoever was let in was let in by what this process knows, which must still be the server's
    return refused ?? ((await turn.confirm()) ? undefined : gate(request, room));
  };

  /** Opens the owner's end of one passed socket. */
  const dial = (owner: OwnerRow, room: string): Promise<RelayDial> => {
    const headers = () => ({
      [PROCESS_HEADER]: toBase64(sealQuestion(owner.key, room).bytes),
    });
    return webSocketDial(roomAddress(owner, path, room), { headers })();
  };

  /** A device's socket in a process that does not run sync, joined to one at the owner. */
  const pass = (socket: RelaySocket, room: string): SocketSession => {
    const sender = createSender(socket, WAITING_FRAMES, maxBytes);
    let early: Uint8Array[] | undefined = [];
    let inner: SocketSession | undefined;
    let far: RelayDial | undefined;
    let over = false;
    let offMove = (): void => undefined;
    const finish = (): void => {
      over = true;
      early = undefined;
      offMove();
    };
    const hangUp = (reason: string): void => {
      if (over) return;
      finish();
      far?.close();
      socket.close(reason);
    };
    const receive = (frame: Uint8Array): void => {
      if (inner !== undefined) return inner.receive(frame);
      // copied: the runtime may use a frame's memory again once this returns
      if (far === undefined) return void early?.push(frame.slice());
      const sent = Result.try(() => far?.send(frame));
      if (sent.isErr() || (far.buffered?.() ?? 0) > maxBytes) hangUp(ROOM_UNAVAILABLE);
    };
    const flush = (): void => {
      const waiting = early ?? [];
      early = undefined;
      for (const frame of waiting) receive(frame);
    };
    const join = async (): Promise<void> => {
      const place = await turn.find();
      if (over) return;
      if (place.built !== undefined) {
        // a hand-over ended here: the socket is this process's own now
        inner = place.built.custody?.accept(socket, room);
        if (inner === undefined) return hangUp(ROOM_UNAVAILABLE);
        return flush();
      }
      const opened = await dial(place.run, room);
      if (over) return opened.close();
      far = opened;
      offMove = turn.onMove(() => hangUp(ROOM_UNAVAILABLE));
      opened.onFrame((frame) => sender.send(frame));
      opened.onClose((reason) => hangUp(reason ?? ""));
      flush();
      // the owner may have changed while the socket was opening
      if (turn.now()?.run.run !== place.run.run) hangUp(ROOM_UNAVAILABLE);
    };
    void Result.tryPromise(join).then((joined) => {
      if (joined.isErr()) hangUp(ROOM_UNAVAILABLE);
    });
    return {
      receive,
      drain: () => (inner === undefined ? sender.drain() : inner.drain()),
      closed: (code) => {
        if (inner !== undefined) return inner.closed(code);
        if (over) return;
        finish();
        far?.close();
      },
    };
  };

  const accept: RelayHost["accept"] = (socket, room) =>
    turn.now()?.built?.custody?.accept(socket, room) ?? pass(socket, room);

  return { gate, accept };
}
