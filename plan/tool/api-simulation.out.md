seed 20261219, 400 worlds of 500 apps (200000 apps)

## Calibration: the model's cost for apps/notes against the count from its source

|  | setup lines | names to learn |
| --- | --- | --- |
| counted in apps/notes | 123 | about 52 |
| model, today's API | 125 | 56 |
| model, proposed API | 10 | 15 |

## The whole design, over every sampled app

|  | setup lines p10 / median / p90 | names p10 / median / p90 | chance of at least one trap | apps with a sharp edge | apps needing something the API cannot reach | plug and play |
| --- | --- | --- | --- | --- | --- | --- |
| today's API | 242 / 394 / 618 | 57 / 73 / 91 | 97% | 100% | 43% | 0% |
| proposed API | 14 / 25 / 43 | 14 / 18 / 22 | 49% | 44% | 0% | 48% |

The proposed design scores better than today's in 100% of worlds.

## Each choice: mean cost over the apps it applies to, and how often it wins

### How many packages does an app install and import from?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| one package per layer (today) | 0.0 | 8.0 | 5% | 0% | 1% |
| one package, entry points by role ← pick | 0.0 | 2.5 | 0% | 0% | 94% |
| a core package and one per adapter | 0.0 | 4.6 | 2% | 0% | 6% |

### How is a synced table declared, when the app already has a Drizzle table?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| syncedColumns + drizzleTable + sqliteReplica (today) | 22.4 | 4.3 | 29% | 0% | 0% |
| the Drizzle table itself, rules beside it ← pick | 3.7 | 1.1 | 3% | 0% | 100% |
| columns restated in syncmesh's own column helpers | 67.5 | 3.3 | 34% | 0% | 0% |

### How does a call say which workspace it is about?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| an id in every input, helper per app (today) | 45.6 | 2.1 | 9% | 0% | 0% |
| the procedure names its partition: `.partition(organization)` | 14.8 | 1.1 | 3% | 0% | 7% |
| `.partition(organization)`, and `api.with({ … })` fills it for a screen | 4.0 | 2.1 | 3% | 0% | 24% |
| the active one comes from sign-in; a call names an id only to reach another ← pick | 1.0 | 1.1 | 6% | 0% | 68% |
| a client is bound to one workspace when it is made | 9.5 | 1.1 | 14% | 0% | 2% |

### How does a procedure become reachable over plain HTTP?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| every procedure starts with a route (today) | 13.0 | 2.2 | 7% | 0% | 0% |
| an optional `.http(…)` line on the procedures that want one ← pick | 4.0 | 0.3 | 2% | 0% | 85% |
| a table of routes in the server file | 5.4 | 0.3 | 4% | 0% | 15% |

### Where does a server with a database keep what devices send it?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| its database, and a SQLite file per room (today) | 2.2 | 2.2 | 19% | 4% | 0% |
| the room log moved into the database: two copies | 0.0 | 1.1 | 6% | 0% | 0% |
| its database, once ← pick | 0.0 | 0.0 | 0% | 0% | 100% |

### How is the database handed to the server?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| a driver wrapped for storage and again for idempotency (today) | 3.3 | 4.2 | 3% | 0% | 0% |
| the Drizzle database the app already has ← pick | 1.1 | 1.0 | 2% | 0% | 100% |

### How do the routes and the sync socket get onto the app's server?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| the host registers routes and wires the socket | 58.6 | 6.4 | 29% | 0% | 0% |
| a plugin for Elysia, by hand elsewhere (today) | 42.9 | 5.6 | 22% | 0% | 0% |
| one line per framework, over one Request handler ← pick | 1.3 | 1.1 | 3% | 0% | 100% |

### How does the app's sign-in reach syncmesh?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| plugin, caller, verifyJoin, attach; better-auth only (today) | 74.6 | 9.5 | 39% | 0% | 0% |
| one `auth` option: an adapter, or two callbacks ← pick | 6.2 | 2.4 | 6% | 0% | 100% |
| syncmesh is only a better-auth plugin | 0.5 | 0.5 | 2% | 55% | 0% |

### How does a device get its access and its connection?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| fetch config, enrol, dial each room, re-enrol on a signal the app sends (today) | 40.4 | 7.5 | 46% | 0% | 0% |
| `url`: the client enrols, connects and renews by itself ← pick | 2.8 | 1.1 | 6% | 0% | 100% |

### Who writes the worker that holds the browser's copy?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| the app: worker, host and link files (today) | 51.4 | 8.5 | 22% | 0% | 0% |
| the app writes a two-line worker file and passes it | 7.3 | 2.1 | 7% | 0% | 15% |
| a bundler plugin; the two-line file where there is none ← pick | 2.5 | 1.3 | 7% | 0% | 80% |
| no worker: each tab opens the database | 0.0 | 0.0 | 40% | 0% | 5% |

### What does a phone app write before its first read?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| store, vault, crypto and app phases wired by the app (today) | 127.8 | 12.9 | 29% | 0% | 0% |
| the Expo entry point brings its own store, vault and phases ← pick | 4.3 | 2.1 | 9% | 0% | 100% |

### How are Bluetooth and LAN turned on?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| UUIDs, groups, names and callbacks per radio (today) | 70.8 | 10.6 | 34% | 0% | 0% |
| `nearby: [bluetooth(), lan()]`, ids derived from the app | 3.2 | 3.2 | 28% | 0% | 31% |
| `nearby: true` and one Expo plugin line: every radio the phone has ← pick | 2.1 | 1.0 | 29% | 0% | 69% |

### Where does the server's signing key come from, and how does a device learn to believe it?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| an env key parsed by the app, named three times, fetched by the device (today) | 9.4 | 5.6 | 12% | 0% | 0% |
| one `secret` the app must set | 1.1 | 1.1 | 4% | 0% | 5% |
| made at first start and kept in the database; `secret` overrides ← pick | 0.0 | 0.0 | 3% | 0% | 95% |

### What does a call give back?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| a descriptor, a write handle, `.committed` (today) | 36.1 | 4.1 | 17% | 0% | 0% |
| await a read for rows, await a write for its result ← pick | 0.0 | 2.1 | 3% | 0% | 100% |

### How does the server write for a member, or for itself?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| a `server` role on every ladder and in every rule (today) | 6.9 | 3.2 | 34% | 0% | 0% |
| the server's own events skip the rules; nothing says for whom | 0.0 | 1.1 | 17% | 0% | 4% |
| `server.as(user)`: the event names the member, rules judge the member ← pick | 0.0 | 1.0 | 3% | 0% | 96% |

### What role does a person in two workspaces act with?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| the role of the workspace enrolled last (today) | 0.0 | 0.0 | 53% | 0% | 0% |
| a role per workspace, carried in the grant ← pick | 0.0 | 0.0 | 4% | 0% | 100% |

### How does the server act on rows that arrive?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| a watchdog function bound to one workspace (today) | 16.2 | 3.2 | 34% | 0% | 0% |
| `server.watch(table, fn)`, every workspace, resumed after a restart ← pick | 4.1 | 1.1 | 6% | 0% | 100% |

### Can a browser tab use presence and files?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| no: the worker link carries neither (today) | 0.0 | 0.0 | 0% | 100% | 0% |
| yes: `client.presence`, `client.files` ← pick | 0.0 | 2.2 | 6% | 0% | 100% |

### More than one server process

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| rooms fan out over LISTEN/NOTIFY; one node holds the data (today) | 15.7 | 4.2 | 34% | 0% | 1% |
| one process owns sync; the others hand their connections to it ← pick | 1.1 | 1.1 | 14% | 0% | 87% |
| every process runs sync on the shared database | 0.0 | 0.0 | 38% | 0% | 13% |

### What stands between a new project and the first synced row?

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| sign-in and grants must work before anything syncs (today) | 0.0 | 0.0 | 9% | 0% | 39% |
| no `auth` means anyone is let in | 0.0 | 0.0 | 17% | 0% | 7% |
| `auth: devAuth()`, refused in production ← pick | 1.1 | 1.1 | 2% | 0% | 55% |

### A mesh with no server

| option | lines | names | trap | blocked | best in (of 400 worlds) |
| --- | --- | --- | --- | --- | --- |
| the app handles the issuer key and grants (today) | 64.4 | 10.9 | 45% | 0% | 0% |
| an owner device that invites, removes and can be backed up | 12.6 | 4.2 | 14% | 0% | 33% |
| a shared key: everyone who has it is in | 2.2 | 1.0 | 30% | 28% | 1% |
| a shared key for a closed group, an owner device where people come and go ← pick | 8.9 | 3.4 | 12% | 0% | 66% |

## Which single change buys the most (score saved per app, averaged over all apps)

| change | p10 | median | p90 | worlds where it helps |
| --- | --- | --- | --- | --- |
| Can a browser tab use presence and files? | 293 | 401 | 524 | 100% |
| How does the app's sign-in reach syncmesh? | 93 | 146 | 233 | 100% |
| What does a phone app write before its first read? | 81 | 131 | 204 | 100% |
| How does a device get its access and its connection? | 80 | 125 | 206 | 100% |
| How do the routes and the sync socket get onto the app's server? | 53 | 89 | 143 | 100% |
| Who writes the worker that holds the browser's copy? | 53 | 81 | 130 | 100% |
| How is a synced table declared, when the app already has a Drizzle table? | 47 | 80 | 131 | 100% |
| Where does a server with a database keep what devices send it? | 41 | 72 | 117 | 100% |
| What does a call give back? | 44 | 69 | 111 | 100% |
| Where does the server's signing key come from, and how does a device learn to believe it? | 31 | 51 | 82 | 100% |
| How does a call say which workspace it is about? | 26 | 46 | 74 | 100% |
| How many packages does an app install and import from? | 18 | 39 | 76 | 99% |
| How does the server write for a member, or for itself? | 19 | 38 | 79 | 100% |
| How does the server act on rows that arrive? | 18 | 36 | 72 | 100% |
| What role does a person in two workspaces act with? | 13 | 32 | 75 | 100% |
| How are Bluetooth and LAN turned on? | 13 | 30 | 60 | 99% |
| How does a procedure become reachable over plain HTTP? | 14 | 25 | 40 | 100% |
| How is the database handed to the server? | 10 | 21 | 39 | 100% |
| More than one server process | 5 | 13 | 33 | 99% |
| A mesh with no server | 3 | 12 | 32 | 100% |
| What stands between a new project and the first synced row? | -7 | 1 | 17 | 58% |

## Where the proposed design is still expensive (mean score of apps with the feature, against all apps)

| apps with | mean score | against all apps |
| --- | --- | --- |
| client=both | 293 | 1.11x |
| multiInstance | 291 | 1.10x |
| nearby | 287 | 1.09x |
| restConsumers | 285 | 1.08x |
| auth=custom | 279 | 1.06x |
| auth=jwt | 278 | 1.06x |
| secondOrg | 275 | 1.04x |
| serverLogic | 275 | 1.04x |
| host=next | 274 | 1.04x |
| database=postgresOther | 273 | 1.04x |
| all apps | 264 | 1.00x |
