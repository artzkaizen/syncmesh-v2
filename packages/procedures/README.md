# @syncmesh/procedures

The app's procedures over a mesh: `query` and `mutation`, the client every screen calls, and the
server that runs them for a caller. It opens no server of its own (D50).

An app imports `syncmesh`, which exports what is here under its own names. This package is what
that one is built from.

## Inside your own server

A server answers through one handler, `server.handler(request)`: the `.http` routes, the `.server()`
calls devices make, and the OpenAPI document. A host with a router of its own can register each
route itself:

```ts
for (const route of server.routes)
  // name, method, path, params, tags, input, output, errors
  app.route(route.method, route.path, async ({ body, session }) => {
    const ended = await server.call(route.name, body, { caller: session.caller });
    const answer = httpAnswer(ended); // 200, 400, 401, 403, 422, 404 or 500, and the JSON body
    return Response.json(answer.body, { status: answer.status });
  });
```

- **A route per `.http` line.** A procedure without the line is reached by the app's own clients
  only. A `GET` carries its input in the query string, so its schema must accept strings. A
  `{name}` in the path is a field of the input: pass the path's value over the body's, never the
  other way round.
- **The caller** is what a grant would say about the session: `{ account, role, claims, partitions }`.
  A body runs as that caller, so the schema's rules decide what is read and written, and the role
  holds only in the partitions named. A `.server()` body is handed the caller as `user`, a `db`
  limited as theirs is, and the whole `database` apart.
- **`call` says how it ended**: `answered`, `refused` (the input, the schema's rules, or an error
  the procedure declared), `failed` or `unknown`. `httpAnswer` gives the status and body.
- **The API description** is `server.openapi()`, with the real schemas; `http.info` serves it.

### Sync rooms on the same port

With `custody: { dataDir, posture, join }` and no `port`, `server.custody` is the room host. Mount
it on a socket route: `gate(request, room)` before the upgrade answers a refusal or nothing,
`accept(bunRelaySocket(socket), room)` after it gives the session whose `receive`, `drain` and
`closed(code)` your socket callbacks call. `join` names the rooms the server's own node holds,
through a link that never leaves the process.

On Elysia 2, `@syncmesh/elysia` is one plugin: every `.http` route, the `.server()` calls, and the
rooms on one socket route.

```ts
new Elysia().use(syncmesh(server)).use(yourHooks);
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

`mesh.workspace(…)` opens one partition for one account, on a mesh the trusted host holds. Check
the returned Result before mounting a view, and pass the view the session, not the mesh. The
[integration guide](../../research/foundations/README.md) explains the lock reasons and the
separate server checks.

## Serving windowed reads

`servedReads` runs a device's `query` procedure on the server, against Postgres, a page at a
time (D43). It takes a Drizzle of its own: one logged in as a login that holds the read role and
nothing else, never the app's own connection. The role, its policies and the login's grant come
from `servedReadDdl` in a migration.

The whole deployment, the migration and the server wiring, is in
[`@syncmesh/storage`'s README](../storage/README.md#serving-sync-window-reads-from-postgres-d43).
