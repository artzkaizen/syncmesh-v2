# {{name}}

Notes that sync: Postgres through Drizzle, better-auth organizations, one server, and a React page
that keeps its own copy and works offline.

```sh
bun install
# set DATABASE_URL in .env
bun run db:migrate       # makes the tables
bun run server           # http://localhost:4320
bun run dev              # http://localhost:5210, while you work on the page
```

Open it in two browsers, sign up as two people, invite one from the other, and take one offline.

## Where to change things

| File                  | What it is                                                                              |
| --------------------- | --------------------------------------------------------------------------------------- |
| `src/db/schema.ts`    | The tables. After a change: `bun run db:generate`, then `bun run db:migrate`            |
| `src/sync.ts`         | What syncs, who may do what, and every read and write. The server and the page share it |
| `src/server/auth.ts`  | Sign-in: plain better-auth. After a change: `bun run auth:schema`                       |
| `src/server/index.ts` | The server                                                                              |
| `src/web/`            | The page                                                                                |

## Before it serves anybody

`bunx syncmesh secret` prints a `SYNCMESH_SECRET`, and 24 words that are the only way to replace its
key. Set the secret where the server runs, and keep the words somewhere else. Without it the server
keeps a key of its own in the database, and in production it does not start.
