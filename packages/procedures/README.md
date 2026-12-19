# @syncmesh/procedures

The app's procedures over a mesh: `query` and `mutation`, the client every screen calls, and the
server that runs them for a caller. It opens no server of its own (D50).

## Inside your own server

`createServer` gives your server two things, and your router does the rest.

```ts
const server = await createServer({ schema, procedures, handlers, storage, log });

for (const route of server.routes)
  // name, method, path, params, tags, input, output, errors
  app.route(route.method, route.path, async ({ body, session }) => {
    const ended = await server.call(route.name, body, { caller: session.caller });
    const answer = httpAnswer(ended); // 200, 400, 403, 422, 404 or 500, and the JSON body
    return Response.json(answer.body, { status: answer.status });
  });
```

- **A route per procedure.** `.route()` names the method and path; a procedure without one is
  served at `POST /<group>/<leaf>`. A `GET` carries its input in the query string, so its schema
  must accept strings. A `{name}` in the path is a field of the input: pass the path's value over
  the body's, never the other way round.
- **The caller is yours to establish.** `caller` is what a grant would say about the session:
  `{ account, role, claims, partitions }`. A `query` and a `mutation` run as that caller, so the
  schema's rules decide what is read and written, and the role holds only in the partitions you
  name. With no caller the call is nobody's: it reads nothing a rule guards and writes nothing.
  A body's `principal` is that caller. An `.authority()` body runs under the server's own grant
  and is handed `caller` to judge by.
- **`call` says how it ended**: `answered`, `refused` (the input, the schema's rules, or an error
  the procedure declared), `failed` or `unknown`. `httpAnswer` gives the status and body.
- **No router?** `server.fetch` is the same two behind a path match; give `createServer` an
  `authenticate(request)` so it knows the caller.
- **A device calls the same routes**: `createClient({ link: httpLink(url) })`.
- **The API description** is `server.openapi({ title, version })`, with the real schemas.

### Sync rooms on the same port

With `custody: { dataDir, posture, join }` and no `port`, `server.custody` is the room host. Mount
it on a socket route: `gate(request, room)` before the upgrade answers a refusal or nothing,
`accept(bunRelaySocket(socket), room)` after it gives the session whose `receive`, `drain` and
`closed(code)` your socket callbacks call. `join` names the rooms the server's own node holds,
through a link that never leaves the process.

On Elysia 2, `@syncmesh/elysia` is both halves as one plugin: every procedure a route run as the
caller you name, and the rooms on one socket route.

```ts
new Elysia()
  .use(syncmesh(server, { caller: (request) => whoIs(request), rooms: "/sync" }))
  .use(yourHooks);
```

Use it **before** the app's hooks. Elysia runs a route's hooks again for every WebSocket message,
and a sync frame is not a request; the plugin's own entry check is a route-local `derive`, which
runs once per socket.

If the room is guarded by your session cookie (`posture.verifyJoin`), a browser page on another
site is refused by default: a stated `Origin` must be this host unless `allowedOrigins` lists it.

### What it tells you

`log` receives everything as plain data (D51): `{ level, event, message, fields, cause?, trace? }`.
Absent, warnings and errors go to the console. A socket accepted, refused, hung up on and closed;
a room opened, evicted or failing to open; each procedure call with its outcome and duration; a
grant issued or withdrawn; each event written and folded; every telemetry event at `debug`.

A relay names no room, peer or event unless `custody.identify` is `true`. An entry about one
synced write carries `trace`: the same trace id on the device, in the room and at the fold,
derived from the event's id. `traceparent` on the client and the server joins the traces you
already have; `@syncmesh/otel` reads OpenTelemetry's and turns entries into spans and metrics.

## Opening a protected workspace

After `client.$ready`, the trusted host calls `client.$workspace` with the account from login,
the selected partition and any membership checks. Check the returned Result before mounting a
view. Pass the session to the view and keep the privileged client with the host. The
[runnable queue](../../examples/src/workspace.ts) shows grant registration, a live query, a
membership change and cleanup. The [integration guide](../../research/foundations/README.md)
explains the lock reasons and the separate server checks.

## Serving windowed reads

`servedReads` runs a device's `query` procedure on the server, against Postgres, a page at a
time (D43). It takes a Drizzle of its own: one logged in as a login that holds the read role and
nothing else, never the app's own connection. The role, its policies and the login's grant come
from `servedReadDdl` in a migration.

The whole deployment, the migration and the server wiring, is in
[`@syncmesh/storage`'s README](../storage/README.md#serving-sync-window-reads-from-postgres-d43).
