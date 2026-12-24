import type { Socket } from "bun";

import { createSignIn } from "./scram.js";

/**
 * A transaction pooler, as small as one can be and still be one: it gives each transaction, and
 * each statement outside one, whichever of its connections to Postgres is free. It proves the
 * password to Postgres itself, asks its clients for none, and speaks to ones that prepare nothing.
 */
interface Backend {
  socket: Socket;
  user: Seat | undefined;
  /** Questions sent on it that it has not said it is ready after. */
  asked: number;
}
interface Seat {
  readonly client: Socket;
  backend: Backend | undefined;
  readonly waiting: Uint8Array[];
}

const READY = 0x5a; // 'Z'
const PASSWORD = 0x52; // 'R'
const IDLE = 0x49; // 'I'
/** What a server answers with one `Z`: a sync, and a simple query. */
const ASKS = new Set([0x53, 0x51]);

/** Splits a byte stream into Postgres messages: a type, a length, a body. */
const createSplitter = (take: (message: Uint8Array) => void) => {
  let rest = new Uint8Array();
  return (chunk: Uint8Array): void => {
    const held = new Uint8Array(rest.length + chunk.length);
    held.set(rest);
    held.set(chunk, rest.length);
    let at = 0;
    while (held.length - at >= 5) {
      const size = 1 + new DataView(held.buffer, at + 1, 4).getUint32(0);
      if (held.length - at < size) break;
      take(held.slice(at, at + size));
      at += size;
    }
    rest = held.slice(at);
  };
};

export async function startPooler(url: string, size: number) {
  const target = new URL(url);
  const at = { hostname: target.hostname, port: Number(target.port) };
  const idle: Backend[] = [];
  const queue: Seat[] = [];
  let startup: Uint8Array | undefined;
  let greeting: Uint8Array[] = [];
  const sockets: Socket[] = [];

  const seat = (one: Seat): void => {
    // the one used last is given out first, as poolers do: it keeps the fewest warm
    const backend = one.backend ?? idle.pop();
    if (backend === undefined) {
      if (!queue.includes(one)) queue.push(one);
      return;
    }
    one.backend = backend;
    backend.user = one;
    for (const bytes of one.waiting.splice(0)) {
      if (ASKS.has(bytes[0] ?? 0)) backend.asked += 1;
      backend.socket.write(bytes);
    }
  };
  /** Opens a connection to Postgres with the first client's own greeting. */
  const connect = (hello: Uint8Array): Promise<void> =>
    new Promise((resolve) => {
      let greeted = false;
      const heard: Uint8Array[] = [];
      // SAFETY: its socket is put on it as it opens, before anything is heard on it
      const backend: Backend = { socket: undefined as never, user: undefined, asked: 0 };
      const signIn = createSignIn(decodeURIComponent(target.password));
      const split = createSplitter((message) => {
        const ready = message[0] === READY;
        if (!greeted) {
          const said = message[0] === PASSWORD ? signIn(message) : undefined;
          if (said !== undefined) return void backend.socket.write(said);
          // what is left of the sign-in is between this and Postgres, but for "you are in"
          if (message[0] !== PASSWORD || message[8] === 0) heard.push(message);
          if (!ready) return;
          greeted = true;
          if (greeting.length === 0) greeting = heard;
          idle.push(backend);
          resolve();
          return;
        }
        const { user } = backend;
        user?.client.write(message);
        if (!ready) return;
        backend.asked -= 1;
        if (message[5] !== IDLE || backend.asked > 0) return;
        // the transaction is over: the connection is anybody's
        if (user !== undefined) user.backend = undefined;
        backend.user = undefined;
        idle.push(backend);
        const next = queue.shift();
        if (next !== undefined) seat(next);
      });
      void Bun.connect({
        ...at,
        socket: {
          open: (socket) => {
            backend.socket = socket;
            sockets.push(socket);
            socket.write(hello);
          },
          data: (_socket, bytes) => split(bytes),
        },
      });
    });

  const seats = new Map<
    Socket,
    { readonly one: Seat; readonly split: (bytes: Uint8Array) => void }
  >();
  const listening = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data: async (client, bytes) => {
        const known = seats.get(client);
        if (known !== undefined) return known.split(new Uint8Array(bytes));
        const one: Seat = { client, backend: undefined, waiting: [] };
        const split = createSplitter((message) => {
          if (message[0] === 0x58) return; // 'X': the client is going, the connection stays
          one.waiting.push(message);
          seat(one);
        });
        seats.set(client, { one, split });
        if (startup === undefined) {
          startup = new Uint8Array(bytes);
          for (let n = 0; n < size; n += 1) await connect(startup);
        }
        while (greeting.length === 0) await Bun.sleep(5);
        for (const message of greeting) client.write(message);
      },
    },
  });
  const through = new URL(url);
  through.hostname = "127.0.0.1";
  through.port = String(listening.port);
  return {
    url: through.toString(),
    stop: () => {
      listening.stop(true);
      for (const socket of sockets) socket.end();
    },
  };
}
