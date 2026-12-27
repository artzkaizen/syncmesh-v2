# Issues

An issue tracker that keeps working with its server gone.

```sh
bun run server    # the server, on http://localhost:4340, with a workspace to look at
vp dev            # the page while you work on it, on http://localhost:5180
```

The server keeps one SQLite file, `.data/issues.db`. Every browser keeps a copy of the workspace and
works from it: filing, editing, commenting and dragging wait for nothing, and what was written with
no network goes out when it is back.

Open the page in two browsers, come in as two people, and stop the server while they work.

Ctrl+Shift+D opens the inspector while you work on it: what is in this browser's copy, who it reaches,
and a switch that holds a connection shut. A build leaves it out.

## What the server is for

- **Who may do what.** `src/schema.ts` says it once. A browser refuses a write by the same rules the
  server judges it with, which is why a button is off for a guest before anybody asks the server.
- **`ENG-42`.** An issue is filed as `ENG-•`. Only the server holds every team's issues, so it gives
  the number, as the issue arrives (`src/server/numbering.ts`).

## Signing in

There is no password: the first screen asks who you are and in what role, and the server believes
you. It is there to watch the rules work. An app whose people sign in hands `auth` its own library in
place of `src/server/seats.ts`, as `apps/notes` does.

## Where things are

|                   |                                                                   |
| ----------------- | ----------------------------------------------------------------- |
| `src/tables.ts`   | the Drizzle tables; `bun run db:generate` writes their migrations |
| `src/schema.ts`   | what syncs, the roles, the rules, what is merged and how          |
| `src/procedures/` | the reads and the writes                                          |
| `src/server/`     | the server: its database, its sign-in, numbering                  |
| `src/app/`        | the page                                                          |
