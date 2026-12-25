import type * as Relay from "@syncmesh/relay";
import type { Result as ResultType } from "@syncmesh/result";
import type { Transport } from "@syncmesh/transport";

import { Result } from "@syncmesh/result";

import type { AccessQuestion } from "../access/http.js";
import type { SendUnder } from "../files/server-line.js";

import { accessPath } from "../access/http.js";
import { asError } from "../errors.js";

/* oxlint-disable anti-slop/no-unknown-returns, anti-slop/no-unknown-type-aliases -- the wire boundary of enrolment on the device's end: the server's answer is JSON until the keeper has read each field */

/** What the server answered a device that asked for its access: any status is an answer. */
export interface Answered {
  readonly status: number;
  readonly body: unknown;
}

/**
 * How a device reaches its server: one question over HTTP, and one connection per partition.
 * A browser and a phone use {@link httpCarrier}; a test hands the server's own handler.
 */
export interface Carrier {
  /** Asks the server who this device is and what it may sync. An error is a server not reached. */
  readonly ask: (question: AccessQuestion) => Promise<ResultType<Answered, Error>>;
  /** The connection to one partition, by the name the server knows it under. */
  readonly connect: (partition: string) => Promise<Transport>;
  /**
   * What its connections run over now: a WebSocket, or an HTTP stream where one cannot open.
   * Absent on a carrier that has no such choice.
   */
  readonly using?: () => "websocket" | "stream";
  /** Sends a request to an address under the server's sync path: how files travel. */
  readonly send?: SendUnder;
}

export interface HttpCarrierOptions {
  /**
   * Headers that carry the session where there is no cookie jar: a bearer token on a phone, a
   * cookie in a test. Read per request. A browser needs none.
   */
  readonly headers?: () => Readonly<Record<string, string>>;
  /** The `fetch` to ask with; the platform's when absent. */
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** First reconnect delay of a connection, in milliseconds; the relay link's own default when absent. */
  readonly reconnectMs?: number;
}

/** The name a connection to the server for one partition runs under. */
export const SERVER_LINK = "server:";

/** `/sync` as a whole address, from the page or worker this runs in. */
const wholeUrl = (url: string): string => {
  // SAFETY: `location` where the runtime has one (a page, a worker), which is where a relative url resolves
  const here = (globalThis as { readonly location?: { readonly href: string } }).location?.href;
  return new URL(url, here).href.replace(/\/+$/, "");
};

/**
 * The default carrier: `POST <url>/access` with the page's cookies, and a WebSocket per
 * partition at `<url>/<partition>`. Where a WebSocket cannot open, every partition goes over one
 * HTTP stream at `<url>/stream`.
 *
 * @param url The server's sync path: `"/sync"`, or `"https://app.example/sync"`.
 */
export function httpCarrier(url: string, options: HttpCarrierOptions = {}): Carrier {
  const send = options.fetch ?? ((target: string, init: RequestInit) => fetch(target, init));
  let dialling: Promise<ReturnType<typeof open>> | undefined;
  let using: (() => "websocket" | "stream") | undefined;
  const open = (relay: typeof Relay) => {
    const whole = wholeUrl(url);
    const { headers } = options;
    const socket = (partition: string) =>
      relay.webSocketDial(
        // a partition's own colon stays as it is, so the room is named the same at both ends
        `${whole.replace(/^http/, "ws")}/${encodeURIComponent(partition).replaceAll("%3A", ":")}`,
        headers === undefined ? {} : { headers },
      )();
    const stream = relay.createStreamDials(relay.streamPath(whole), { headers, fetch: send });
    const dials = relay.createFallbackDial({ socket, stream });
    ({ using } = dials);
    return { relay, dial: dials.dial };
  };
  return {
    using: () => using?.() ?? "websocket",
    send: (under, init = {}) => {
      const headers = new Headers(options.headers?.());
      new Headers(init.headers).forEach((value, name) => headers.set(name, value));
      return send(`${url.replace(/\/+$/, "")}${under}`, {
        ...init,
        headers,
        credentials: "include",
      });
    },
    ask: (question) =>
      Result.tryPromise({
        try: async () => {
          const headers = new Headers(options.headers?.());
          headers.set("content-type", "application/json");
          const answered = await send(accessPath(url), {
            method: "POST",
            headers,
            credentials: "include",
            body: JSON.stringify(question),
          });
          const text = await answered.text();
          const body = Result.try({
            try: (): unknown => JSON.parse(text),
            catch: () => undefined,
          }).unwrapOr(undefined);
          return { status: answered.status, body };
        },
        catch: asError,
      }),
    connect: async (partition) => {
      // loaded here so a client with no server never pulls the connection code
      dialling ??= import("@syncmesh/relay").then(open);
      const { relay, dial } = await dialling;
      const tuning = options.reconnectMs === undefined ? {} : { reconnectMs: options.reconnectMs };
      return relay.relayTransport({
        dial: () => dial(partition),
        name: `${SERVER_LINK}${partition}`,
        partition,
        ...tuning,
      });
    },
  };
}
/* oxlint-enable anti-slop/no-unknown-returns, anti-slop/no-unknown-type-aliases */
