/** The server in a Hono app: `app.route("/", syncmesh(server))`. */
import type { ServerFetch } from "@syncmesh/procedures";

import { noteRemoteAddress } from "@syncmesh/procedures";
import { Hono, type Context } from "hono";

import type { MountedServer } from "./mounts/mounted-server.js";

import { mountedAddresses } from "./mounts/mounted-server.js";

export type { MountedServer } from "./mounts/mounted-server.js";

/** Bun's server, which Hono hands on as `c.env` where the app is served by `Bun.serve`. */
type Upgrading = Parameters<ServerFetch>[1];

/** What Hono calls the environment: Bun's server under Bun, and some other runtime's own otherwise. */
interface Env {
  Bindings: Partial<Upgrading>;
}

const bunServer = ({ env }: Context<Env>): Upgrading | undefined =>
  // SAFETY: only Bun's server has `upgrade`, and it has the rest of it too
  env.upgrade === undefined ? undefined : (env as Upgrading);

/**
 * The server as a Hono app of its own, to be mounted in yours: enrolment, every `.http` route,
 * the OpenAPI document and the sync connection.
 *
 * On Bun, hand Bun the server's socket callbacks too: `websocket: server.websocket`. On any other
 * runtime Hono does not see the upgrade, and devices connect over an HTTP stream instead; on Node
 * `syncmesh/node` takes the upgrades on the same port.
 *
 * @example
 * const app = new Hono().route("/", syncmesh(server));
 * Bun.serve({ fetch: app.fetch, websocket: server.websocket });
 */
export function syncmesh(server: MountedServer): Hono<Env> {
  const app = new Hono<Env>();
  for (const { method, path } of mountedAddresses(server))
    // syncmesh writes a path's field as `{id}`, Hono as `:id`
    app.on(method, path.replaceAll(/\{(\w+)\}/g, ":$1"), (context) => {
      const { raw } = context.req;
      // which machine asked, for a sign-in that answers this one alone
      noteRemoteAddress(raw, bunServer(context)?.requestIP?.(raw)?.address);
      return server.handler(raw);
    });
  app.get(`${server.path}/:room`, async (context, next) => {
    const bun = bunServer(context);
    if (context.req.header("upgrade")?.toLowerCase() !== "websocket") return next();
    if (bun === undefined) return context.text("no WebSocket can be opened here", 426);
    // `undefined` once the socket is Bun's, which sends no response for it whatever is answered
    return (await server.fetch(context.req.raw, bun)) ?? new Response(null);
  });
  return app;
}
