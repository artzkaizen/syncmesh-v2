# The syncmesh API, rethought

2026-12-19, second pass. **A proposal. Nothing in this file is built.** It is written for
sign-off: once the shape is agreed it becomes the requirement.

Jace's brief: overhaul the whole API as if it were new, with no backward compatibility; remove
what makes no sense; simulate scenarios; argue each choice for and against; apply the code
rules from company-os and the naming rules here; make it plug and play. After the first pass:
no area may be left open, the best part of every other library has to come together, and there
has to be one complete sequence. And a procedure must not look like an HTTP route.

What this is built on:

| Input | Where |
| --- | --- |
| Every public export today: 520 names, 37 entry points | `surface-app.md`, `surface-infra.md` |
| How the four apps and the host trial use it, line by line | `usage.md` |
| All 51 decision records, the gaps, the use cases | `history.md` |
| How 14 other libraries are set up, from their current docs | `competitors.md` |
| Kyber and Ditto (added on request) | section 10 |
| A simulation over 200,000 sampled apps | `plan/tool/api-simulation.ts`, section 8 |

The five `.md` inputs are working notes, kept outside the repo in
`~/Developer/outputs/syncmesh-api-rethink/`. Everything this document relies on from them is
quoted here.

---

## 0 · The short version

**Today**, the smallest real app (`apps/notes`) imports 32 names from 12 packages and writes
about 123 lines that exist only for syncmesh. It takes 37 ordered steps from nothing to a
signed-in member seeing live data. `createClient` has 26 options, `createServer` has 30 and
`custody` adds 24 more. One thing has eight names (partition, kind, instance, scope, room,
workspace, organization, store); the person acting has twelve.

**Proposed**, the same app imports 11 names from one package and writes about 10 lines for
syncmesh. Section 1 is that app, whole. Section 2 is what happens at run time, in order.

Eight things change in the surface:

1. **One package**, with one entry point per role (`syncmesh`, `syncmesh/server`,
   `syncmesh/react`, one per framework and per auth library).
2. **The app's own tools are the API.** The Drizzle table is the synced table. The Drizzle
   database is the server's storage. The app's sign-in says who is calling.
3. **Constructing is finishing.** No call is required after `createServer` or `createClient`:
   no attach, hold, enrol, register, dial or ready.
4. **A server with a database keeps one copy**, in that database. `custody`, `dataDir`,
   `posture` and room names leave the app's sight.
5. **A procedure is a read or a write, with an input and an output.** Reaching it over plain
   HTTP is a separate, optional line.
6. **A call returns what it did.** Await a read for rows. Await a write for the write: the
   data as written, and whether the server accepted it and which devices hold it.
7. **Who did it, and where, are never inputs the client keeps.** A handler is handed `user`,
   typed. Which organization and workspace a person is in comes from sign-in. A write the
   server makes for a member names that member.
8. **One word per thing.** About fifteen words in all (section 4).

**Reviewed the same day, and it has holes.** Two independent reviewers and a second simulation
went looking for them (section 14). They found four faults that block part of the engine plan
as I first wrote it, eight that change a decision, and about twenty gaps. The shape of the API
held: nobody found a reason to go back to many packages, four auth hand-offs or routes in front
of procedures. Each hole has a fix in section 14, and the decisions it changes are corrected in
place below. Three of the holes were in things I proposed in the last few turns: the active
organization on the sign-in session, access lasting one hour, and the signing key kept in the
database.

**The eight areas that review left without a design** are designed in section 15: one copy on
the server, restore from a backup, replacing the signing key, files, erasure, rows that already
exist, moving a row between partitions, and partitions inside partitions. The first version of
those designs went to two more reviewers, who found four faults that broke a design as written
and 34 that change a decision. Section 15 is the corrected text, 15.13 says what changed and
what is still open, and 15.10 lists fourteen more decisions for you (D-26 to D-39).

**The simulation** (section 8): median setup falls from 394 lines to 25 and names to learn from
73 to 18, across 200,000 sampled apps. On **today's** API, 43% of sampled apps need something
it cannot reach (presence or files from a browser tab). On the proposed API that is 0%. The
proposal scores better in all 400 redraws of my assumptions.

**Decisions for you** are in section 7. The ones that reverse something agreed before:

| # | Decision | Reverses |
| --- | --- | --- |
| D-3 | The app's procedures live under `client.api`; framework members lose the `$` | D47 |
| D-4 | The active organization and workspace come from sign-in; a call names an id only to reach another | "scope is input, never ambient" (D07's successor) |
| D-5 | A procedure states its kind; the HTTP route is an optional `.http(…)` line | the unified `procedure().route({ method, path })` |
| D-6 | A partition's column is an ordinary column the app names | hidden `_partition` (D20) |
| D-9 | `synced` means the server stored it | D42's "a durable relay room holds it" |
| D-12 | One read hook; the provider becomes optional | `plan/react-api.md` |
| D-14 | Reserved partitions are `everyone`, `personal`, `deviceOnly`; `user` means the caller | D07 names |

---

## 1 · The whole app, in the proposed API

`apps/notes`: Postgres through Drizzle, drizzle-kit migrations, better-auth organizations, one
Elysia server, a React client.

### The table, declared once

```ts
// src/db/schema.ts
export const notes = pgTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
  authorId: text().notNull(),
  authorName: text().notNull(),
});
```

Nothing from syncmesh is in it. `organizationId` is an ordinary column.

It is not a foreign key with a cascade, which my first pass showed as a benefit. A cascade is
the database deleting synced rows by itself: the guard refuses it, or no device ever hears of
it. Section 5.2 lists what a synced table may carry, and deleting an organization's data is a
call (`server.erase({ partition })`, section 15.5).

### What syncs, who may do what, and every read and write

```ts
// src/sync.ts — imported by the server and by the client
import { partition, ranked, syncSchema } from "syncmesh";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { notes } from "./db/schema";

export const organization = partition("organization", {
  roles: ranked("owner", "admin", "member"),
});

export const schema = syncSchema({
  // what the server vouches for about whoever is acting, beside their id and role
  user: z.object({ name: z.string() }),
  tables: {
    notes: {
      table: notes,
      partition: organization,
      allow: ({ user, row, and, eq, changesOnly }) => ({
        read: user.role("member"),
        // nobody writes in another member's name
        insert: and(user.role("member"), eq(row.authorId, user.id), eq(row.authorName, user.name)),
        // the author may change the body, and nothing else: not the author
        update: and(eq(row.authorId, user.id), changesOnly(row.body)),
        delete: user.role("admin"),
      }),
    },
  },
});

const { query, mutation } = schema;

export const procedures = {
  notes: {
    list: query
      .partition(organization)
      .handler(({ db }) => db.select().from(notes).orderBy(notes.id)),

    add: mutation
      .partition(organization)
      .input(z.object({ id: z.string(), body: z.string().trim().min(1) }))
      .output(z.object({ id: z.string() }))
      .handler(async ({ db, input, user }) => {
        await db.insert(notes).values({
          id: input.id,
          body: input.body,
          authorId: user.id,
          authorName: user.name,
        });
        return { id: input.id };
      }),

    remove: mutation
      .partition(organization)
      .input(z.object({ id: z.string() }))
      .handler(async ({ db, input }) => {
        await db.delete(notes).where(eq(notes.id, input.id));
      }),
  },
};
```

That is all a device needs. No path appears, because a device never calls one: a read runs on
the device's own copy and a write is made there and synced.

`.partition(organization)` says the call is about one organization: the one the person is
working in, which comes from sign-in. `db` is limited to that organization and fills
`organizationId` on insert. A caller passes `organizationId` only to reach a different one. `user` is
typed `{ id, role, name }` and is never undefined in a procedure that is in a partition with
roles.

What is gone: `syncedColumns()`, `drizzleTable(…)`, `sqliteReplica(…)`, the `inOrg` helper, the
`signature` parser, the `"server"` role, `$default`, and the route in front of every procedure.

### The same procedures, for callers without the client

Another service, a script, or a page that keeps no local copy has no client. For them, and
only for them, a procedure gets one more line:

```ts
    add: mutation
      .partition(organization)
      .input(z.object({ id: z.string(), body: z.string().trim().min(1) }))
      .output(z.object({ id: z.string() }))
      .http({ method: "POST", path: "/organizations/{organizationId}/notes" })
      .handler(/* unchanged */),
```

`.http(…)` does three things and nothing else: the server answers that route, runs the same
handler as whoever is signed in, and lists it in the OpenAPI document. A procedure without the
line is not reachable over plain HTTP and is not in the document.

The path has no `/api` in front. Where the routes are mounted, and which versions exist, is said
once, on the server (`http: { base: "/api" }`, below).

### Sign-in

```ts
// src/server/auth.ts — plain better-auth, nothing from syncmesh
export const auth = betterAuth({
  database: drizzleAdapter(db, { provider: "pg", schema: authTables }),
  emailAndPassword: { enabled: true },
  plugins: [organization()],
});
```

### The server

```ts
// src/server/index.ts
import { betterAuthAdapter } from "syncmesh/better-auth";
import { syncmesh } from "syncmesh/elysia";
import { createServer } from "syncmesh/server";

const server = await createServer({
  schema,
  procedures,
  database: db, // the Drizzle database the app already has
  auth: betterAuthAdapter(auth, { organization }),
  http: { base: "/api", info: { title: "Notes" } }, // every `.http` route is under /api
});

new Elysia()
  .use(syncmesh(server)) // the sync connection, enrolment, every `.http` route, /api/openapi.json
  .all("/api/auth/*", ({ request }) => auth.handler(request))
  .get("/*", serveBuiltClient)
  .listen(PORT);
```

What is gone: `createIdentity` and the key parsing, `identity`, `trust`, `issuerKey`,
`storage: postgres({ driver })`, `bunSqlDriver`, `sqlIdempotency`, `custody`, `dataDir`,
`posture`, `verifyJoin`, `sync.attach`, `sync.caller`, `rooms: "/sync"`, `syncmeshAuth`,
`sync.plugin`, `SYNC_SIGNING_KEY`, `SYNC_DATA_DIR`.

### The client

```ts
// src/web/sync.ts
import { createClient } from "syncmesh";

export const client = createClient({ schema, procedures, url: "/sync" });
export const { api } = client;
```

```ts
// src/web/auth-client.ts
import { syncmeshClient } from "syncmesh/better-auth";

export const authClient = createAuthClient({
  plugins: [organizationClient(), syncmeshClient(client)], // tells the client when the session changes
});
```

```ts
// vite.config.ts
import { syncmesh } from "syncmesh/vite";

export default defineConfig({ plugins: [react(), syncmesh()] });
```

What is gone: `mesh-worker.ts`, `host.ts` (62 lines), `mesh.ts`, the `BroadcastChannel`, the
three `announceSession()` call sites, `fetchSyncConfig`, `enrolDevice`, `$transports.add`,
`relayTransport`, `webSocketDial`, `wasmSqliteDriver`, `schemaName(syncedTables(schema))`,
`createTabPhases`, `knocks`, `serveMesh`, `connectMesh`, `openMeshLink`, `hostWorker`,
`await client.$ready`, the wasm and worker lines in the Vite config, the dev proxy.

### A screen

```tsx
import { useCan, useQuery } from "syncmesh/react";

export function Notes() {
  const notes = useQuery(api.notes.list());

  const add = async (form: FormData) => {
    const written = await api.notes.add({
      id: crypto.randomUUID(),
      body: String(form.get("body")),
    });
    setFailure(written.isErr() ? written.error.message : undefined);
  };
  // …
}

function Note({ note }: NoteProps) {
  const mayRemove = useCan(api.notes.remove.can({ id: note.id }));
  // …
}
```

No organization id appears in the component. The person chose their organization with the auth
library (`authClient.organization.setActive(…)`, in the app's own switcher). The server's
session holds that choice, and the client learns it with its access. When they switch, every
live read on screen follows.

### The count

| | Today | Proposed |
| --- | --- | --- |
| Packages imported | 12 | 1 (six entry points) |
| Names imported | 32 | 11 |
| Lines that exist for syncmesh | about 123 | about 10 |
| Files of plumbing on the client | 5 | 1 |
| Calls that must follow a constructor, in order | 8 | 0 |
| Environment variables for syncmesh | 2 | 0 |

The proposed counts are from the code above, which has not been compiled.

---

## 2 · The sequence, from install to a synced row

What happens, in order, and which piece does it. Nothing in this list is the app's code except
where it says so.

**Setting up**

1. `bun create syncmesh` writes the app in section 1. Or, in an existing app: add the package,
   write `sync.ts`, add the server lines and the client lines.
2. `bunx syncmesh generate` writes syncmesh's own tables as a Drizzle schema file.
   `drizzle-kit migrate` creates them with the app's tables.

**The server starts**

3. `createServer` finds its tables in the app's database. It makes its signing key on the first
   start and keeps it there. It installs the guard that refuses stray writes to synced tables.
4. It takes the lock that says "this process runs sync". With one process, that is all. With
   more, the others hand their connections to this one (section 5.4).

**A browser opens the app**

5. `createClient` returns at once. It starts one worker for every tab of this origin and opens
   the device's own SQLite. From here reads work: they answer from the local copy and say so
   (`answered: "local"`).
6. The client asks the server who it is, with the page's ordinary session cookie. Nobody is
   signed in: the status reads `signed-out` and nothing else happens.

**Somebody signs in** (the app's code: its own sign-in form)

7. better-auth sets the session. Its client plugin tells the syncmesh client.
8. The client enrols. The server asks the `auth` option two questions: who is this request,
   and what do they belong to. It signs this device's access: the user's id, what the schema
   says is known about a user, a role for each partition, and which organization and workspace
   the session has active. It is good for seven days unless the app says otherwise, and is
   renewed long before that, directly or carried by another device.
9. The client connects. The server checks the origin, the session and the access before the
   connection opens. Where a WebSocket cannot open, the same traffic goes over an HTTP stream.
10. Each side says what it holds per partition and sends the other what it lacks. The server
    sends only the partitions this access covers. The status goes `catching-up`, then
    `up-to-date`, and reads now say `answered: "settled"`.

**Somebody writes** (the app's code: `await api.notes.add({ … })`)

11. The input is parsed. The schema's rules are checked for `user`. The handler runs in one
    transaction on the device. The device signs the result as one event and commits it. The
    call resolves, and every live read on the device shows the change in the same tick.
12. The event goes to the server. The server checks the signature, the access, the partition,
    the schema and the rules, then stores the event and its row in one database transaction
    and acknowledges. On the device, the write's status goes from `not-reached` to `accepted`.
13. The server sends the event to the other devices that hold that partition. Each checks it
    the same way and shows the change.

**A write is refused**

14. The server does not store a refused event as a row. It tells the author's device, with a
    tag and a sentence. The write's status reads `refused`, and the app hears it on
    `client.writes.onCorrected`.

**A caller without the client** (a script, another service)

15. It calls a route a procedure declared with `.http(…)`. The server asks `auth` who it is,
    runs the same handler as that user on the server's database, and signs the event itself,
    naming the user. Devices judge the rules for the named user. From here it is step 13.

**Later**

16. Before its access lapses the client renews it without being asked.
17. The person switches organization, with the auth library. The session changes, the client
    hears it, and every call that named no id now means the new one. Live reads re-run.
18. A member is removed or re-roled. The auth adapter tells the server. The server re-issues or
    ends that user's access at once; the device drops the rows it may no longer read.
19. The device goes offline. Reads and writes go on. Phones in range of each other exchange
    events over Bluetooth or the local network. On reconnect, step 10 resumes where it stopped.
20. The process that runs sync stops. Another takes the lock and opens from the database.
    Devices reconnect and resume. Nothing committed is lost, because the database is the only
    copy.

---

## 3 · The rules the API follows

Each one is a rule from Clean Code, from *Designing Data-Intensive Applications*, from the
skills in this repo, or from something you rejected. Section 9 asks the books' questions of the
result.

| # | Rule | Where it comes from | What it removed |
| --- | --- | --- | --- |
| R1 | **One word per thing, one thing per word.** | Clean Code ch. 2; `naming` skill | eight names for a partition; `custody` with three meanings; `link` and `session` with five each |
| R2 | **A fact is declared once.** | `declare-once`; Clean Code G5 | the table declared three times; one key named three times; `"org"` spelled four ways; `"/sync"` in three files |
| R3 | **What the app already has is the API.** | "prefer libraries"; Kyber's drop-in driver | a second column language, a second storage wrapper, a second sign-in protocol |
| R4 | **Constructing is finishing.** | Clean Code ch. 3 (no hidden order); your "plug and play" | attach, hold, enrol, register, dial, ready |
| R5 | **A call returns what it did, and nothing is looked up by id.** | your REST rule; "no handle ids from mutations"; your question "does it carry info about the write?" | `.committed`, `["~mesh"].run()`, a handle returned before the write exists |
| R6 | **Who did it is never an input.** | `examples-are-the-real-app`; issues' 17 `actorId` call sites | `actorId`, `author`, hand-parsed `principal` |
| R7 | **Nothing is open by default, and a refusal says why.** | competitor complaint 5; Kyber's `LiveError` sentences | a room anyone can join when `verifyJoin` is forgotten |
| R8 | **Every engine capability stays reachable, under a plain name, and none is required.** | "library surface, not app usage" | nothing is removed from reach; 80 options stop being in the way |
| R9 | **The schema's rules are the only permission model.** | your decision in D10 and D50 | unchanged, and no procedure-level role check is added |
| R10 | **Errors are values with a tag and a sentence.** | `errors-are-values`; Clean Code ch. 7 | `CallError = Error`; relay refusals as bare strings |
| R11 | **A thing says what it is for.** | your note on the route | a path in front of every procedure, as if a device called it |

---

## 4 · Vocabulary

### The words an app developer meets

| Word | Means | Was |
| --- | --- | --- |
| **schema** | The tables that sync, their rules, and what is known about a user | schema, manifest |
| **table** | A Drizzle table that syncs | table, entry, replica |
| **partition** | A slice of data that syncs as one and that a membership gives access to. An organization is one. | partition, kind, instance, scope, room, workspace, store |
| **role** | What a user may do inside one partition | role, ladder rung |
| **rule** | A condition in a table's `allow` block | policy, allow, combinator |
| **user** | Whoever is acting: `{ id, role, …what the schema declared }` | principal, caller, account, actor, member, session, `as` |
| **query**, **mutation** | A named read; a named write | procedure, query, mutation, authority |
| **server** | The app's backend, which holds every partition and may refuse | server, authority, node, issuer, relay, custody |
| **client** | One device's copy and its connection | client, mesh, node, device, peer, follower, host |
| **device** | A phone, a laptop, a browser | peer, device, author, holder, identity, self |
| **status** | Whether this device is up to date, and why not | health, condition, answered, coverage |
| **presence** | Who is here right now; never stored | presence, topic |
| **file** | Bytes too large for a row, named by their hash | blob |
| **document** | A column several people edit at once | document, doc, lineage |
| **nearby** | Reaching other devices without the server: Bluetooth, the local network | transport, medium, radio, fabric, network |

### Words that leave the app's sight

They stay in the engine, where they mean one thing each.

| Word | Why it goes |
| --- | --- |
| custody, posture, room, join, hold, relay | A server with a database has no rooms to configure (E1) |
| trust, issuer, issuerKey, identity, vault | One server key, made by the server; a device learns it from the server it connects to |
| grant, enrol, session | The auth adapter issues, renews and withdraws. A mesh with no server says "access" and "invite" |
| knock, phases, follower, host, link, wire port | The library owns the worker and the tab |
| replica, driver, storage, idempotency | `database: db` |
| authority | "the server"; `.authority()` becomes `.server()` |
| principal, caller, account, actor | "user" |
| watchdog | `server.watch(table, fn)` |
| blob | "file" |
| route | `.http(…)`, on the procedures that want one |
| mesh | The network is "the devices"; the object is "the client" |
| `$default`, `ladder`, `flat` | Every operation is named; roles are `ranked` or `unranked` |

---

## 5 · The API, layer by layer

### 5.1 Entry points

| Import | Gives | Who imports it |
| --- | --- | --- |
| `syncmesh` | `syncSchema`, `partition`, `ranked`, `unranked`, `everyone`, `personal`, `deviceOnly`, `createClient`, `sharedKey` | shared file, client |
| `syncmesh/server` | `createServer`, `devAuth` | server |
| `syncmesh/react` | `useQuery`, `useSuspenseQuery`, `useCan`, `useStatus`, `usePresence`, `useFile`, `useDocument`, `SyncProvider` | components |
| `syncmesh/elysia`, `/hono`, `/next`, `/node`, `/bun`, `/cloudflare` | `syncmesh(server)`: one mount line | server |
| `syncmesh/better-auth` | `betterAuthAdapter` (server), `syncmeshClient` (auth client plugin) | both |
| `syncmesh/vite` | `syncmesh()` bundler plugin | build |
| `syncmesh/expo` | `createClient` with the phone's store, key vault, app-state and radios wired; an Expo config plugin | native client |
| `syncmesh/loro` | `loro()` for document columns | shared file |
| `syncmesh/otel` | `otelLog`, `otelMetrics` | server |
| `syncmesh/devtools` | what is on this device, who it reaches, why a write was refused | development |
| `syncmesh/relay` | `createRelay`: a forwarder with no database | operators |
| `syncmesh/transports` | `createTransport`: a way of the app's own to reach a device, over a radio or a library in Rust | client apps |
| `syncmesh/testing` | `createTestServer`, `createTestDevice` | tests |
| `syncmesh/advanced` | the engine, wire and storage pieces an expert reaches for | rare |

Two commands: `bun create syncmesh` and `bunx syncmesh generate`. Whether the npm name
`syncmesh` is free has not been checked.

### 5.2 Schema

```ts
syncSchema({
  user?,      // a Standard Schema: what the server vouches for about a user
  tables,     // { name: TableEntry }
  presence?,  // { topic: { partition, value: StandardSchema, ttl? } }
  version?,   // stamped on every event; additive changes only
  dropped?,   // names of tables once declared
})
```

A table entry:

| Key | Required | Meaning |
| --- | --- | --- |
| `table` | yes | The Drizzle table |
| `partition` | yes | A partition value, or `everyone`, `personal`, `deviceOnly` |
| `allow` | with a declared partition | `({ user, row, … }) => ({ read, insert, update, delete })` |
| `fields` | no | Per-column read rules |
| `merge` | no | Per column: `"max"`, `"min"`, `"counter"`, or a document adapter. Default: last write wins |
| `visibility` | no | `"server"`: the server decides which rows reach which device |
| `window` | no | `true`: the server keeps the table and serves pages; devices hold no copy |
| `retired` | no | Still read from other devices, refused for new writes |

**Partitions.**

```ts
partition("organization", { roles: ranked("owner", "admin", "member"), sealed?: boolean })
```

- `ranked(…)` lists roles most senior first: an admin may do what a member may.
  `unranked(…)` lists roles with no order. There is no bare array, so position is never secret
  meaning. (That rule is kept from today's `ladder` and `flat`; only the words change.)
- A table in the partition `organization` has a column `organizationId`. A table with another
  name for it says so: `partition: organization.column(notes.org)`.
- Three partitions need no declaration:

| Value | Who holds the rows | Who writes | Was |
| --- | --- | --- | --- |
| `everyone` | every device | the server | `global` |
| `personal` | the user's own devices | the user | `user` |
| `deviceOnly` | this device; never sent | this device | `local` |

**A partition inside another.** A workspace in an organization, a project in a workspace.

```ts
export const organization = partition("organization", { roles: ranked("owner", "admin", "member") });

export const workspace = partition("workspace", {
  within: organization,
  // who in the organization is in every one of its workspaces without being added
  inherit: { owner: "owner", admin: "admin" },
});
```

```ts
// src/db/schema.ts: both ids are ordinary columns
export const pages = pgTable("pages", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  workspaceId: text().notNull(),
  title: text().notNull(),
});

// src/sync.ts
pages: {
  table: pages,
  partition: workspace,
  allow: ({ user }) => ({ read: user.role("member"), write: user.role("member") }),
},

list: query.partition(workspace).handler(({ db }) => db.select().from(pages)),

// a screen: the workspace the person is working in, from sign-in
const pages = useQuery(api.pages.list());

// a screen that shows a different workspace: its own id, nothing else
const other = useQuery(api.pages.list({ workspaceId }));
```

What `within` means:

| | |
| --- | --- |
| Belonging | A workspace is in exactly one organization, for good |
| Columns | A table in `workspace` has `organizationId` and `workspaceId`. syncmesh fills both |
| Calls | With no id, a call is about the active workspace. To reach another, a call passes that workspace's id and nothing else: the device already knows which organization each workspace is in. An `.http` path, which has no client behind it, carries both: `/organizations/{organizationId}/workspaces/{workspaceId}/pages` |
| What a device holds | A workspace's rows only if its user is in that workspace. Each workspace syncs on its own. That is the wall |
| Roles, when it declares none | A user's role in a workspace is their role in the organization, provided they are in the workspace |
| Roles of its own | `roles: ranked("admin", "editor", "viewer")`, and `inherit: { owner: "admin", admin: "admin" }` maps an organization role to a workspace role |
| In a rule | `user.role("editor")` is the role in this row's workspace, inherited or given. `user.role(organization, "admin")` asks about the enclosing organization by name |
| Memberships | `workspace.membership({ organizationId: "acme", workspaceId: "design" }, "member")` |
| better-auth | `betterAuthAdapter(auth, { organization, team: workspace })`. The active organization and active team on the session are the active partitions. better-auth's teams have no role of their own, so the workspace declares none and uses the organization's |
| Reading across | A `query.partition(organization)` may read tables of the workspaces within it, and sees the ones this device holds. A mutation still writes one partition |
| Offline | An organization admin can make a new workspace with no connection: the id is made on the device, and the inherited role already covers it |
| Deeper | `partition("project", { within: workspace })`: three ids |

**When a workspace is not a wall.** If everyone in the organization may hold every workspace's
rows, and a workspace only organises them, it is a column and not a partition:

```ts
tasks: {
  table: tasks, // has organizationId and an ordinary workspaceId
  partition: organization,
  allow: ({ user, row, and, inArray }) => ({
    read: and(user.role("member"), inArray(row.workspaceId, user.workspaces)),
    write: and(user.role("member"), inArray(row.workspaceId, user.workspaces)),
  }),
},
```

`user.workspaces` is a list the server vouches for, declared in `user`. This hides rows from a
person's queries and refuses their writes. It does not keep the rows off their device: the whole
organization syncs as one.

The question that picks: must somebody in the organization but outside the workspace be unable
to hold its rows? Yes: a partition `within`. No: a column.

**Rules.** The full rule language, `check`, abilities, custom roles and `actions` are in
`plan/api-redesign-rules.md`, which replaces the table below. The callback is handed typed
handles and the operators, by Drizzle's names:

| Handle or operator | Meaning | Today |
| --- | --- | --- |
| `user.role("admin")` | The user's role in this row's partition is admin or more senior | `role("admin")` |
| `eq(row.authorId, user.id)` | The row's column equals the user's id | `owner("authorId")` |
| `eq(row.authorName, user.name)` | The row's column equals something the server vouches for | `claim("name").equals("authorName")` |
| `inArray(row.teamId, user.teams)` | The column is in a list the user carries | `claim("teams").has("teamId")` |
| `eq(row.status, "signed")`, `gt`, `gte`, `lt`, `lte`, `ne` | The column against a constant | `rowIs({…})`, `gt`, … |
| `changesOnly(row.body, row.title)` | The write touches only these columns | `patchOnly([…])` |
| `and`, `or`, `not`, `always`, `never` | Composition | `all`, `any`, `not`, `allow`, `deny` |

They are passed in rather than imported, so a file can use Drizzle's own `eq` in its handlers.
They build the same rule data the engine evaluates today on every device (`PolicyNode`), so
this changes no verdict and no wire format.

Every operation is named: `{ read, insert, update, delete }`, or `{ read, write }` where
`write` covers the three. A missing operation is a type error, not a silent default. `row` is
the row as it was for `update` and `delete`, and as written for `insert`.

### 5.3 Procedures

```ts
const { query, mutation } = schema;

query                      // a read
mutation                   // a write
  .partition(partition)    // which kind of partition a call is about; the active one unless an id is passed
  .input(standardSchema)   // what the caller passes
  .output(standardSchema)  // what comes back
  .errors({ RoomTaken: { message: "…" } }) // failures the body may raise, typed in the caller's result
  .http({ method, path, since?, until? }) // optional: also reachable over plain HTTP, and listed in OpenAPI
  .handler(fn)             // the body runs where the call is made
  // or
  .server()                // the body lives on the server; offline, the call fails like fetch
```

Every line except the head and the ending is optional.

| Line | When it is needed |
| --- | --- |
| `.partition(partition)` | The procedure touches a table that is in a declared partition. The caller's input gains an optional id for it. The handler's `input` always has the id, and the ids of the partitions it is within. One mutation, one partition: one write is one event in one partition, and that is unchanged |
| `.input(schema)` | The caller passes anything beside the partition's id |
| `.output(schema)` | Required with `.server()`, where the caller has no body to infer from. Otherwise optional: the type comes from the handler, and the OpenAPI entry from the Drizzle table |
| `.errors({…})` | The body refuses for reasons of its own |
| `.http({ method, path })` | Somebody without the client must call it. `since` and `until` only where a version differs |

**Which partition a call is about.** In order:

1. The id the caller passed, if any.
2. Otherwise the active one from sign-in.
3. Otherwise the call is refused with `NoActivePartition`, and the sentence says to choose one
   with the auth library or to pass an id.

A write is about the partition that was active when it was called. The
write it returns names that partition (`write.partition`).
A live read follows the active partition when it changes. The active partition is kept on the
device with its access, so it survives a reload and works offline; choosing a different one
goes through the auth library and so needs the server.

**What `.http` is, and is not.** A device with the client never uses it. A read runs on the
device's copy. A write is made on the device and synced. A `.server()` call from a device goes
to the server over syncmesh's own endpoint under the sync path, with no route declared. `.http`
exists for callers that have no client: it makes the server answer that method and path, run
the handler as the signed-in user, and describe the route in `server.openapi()`. Path
parameters fill input fields of the same name; the rest of the input is the query string for a
`GET` and the JSON body otherwise.

**The base path is said once.** A procedure's `path` starts after the server's `http.base`. With
`http: { base: "/api" }`, the path `/organizations/{organizationId}/notes` is served at
`/api/organizations/{organizationId}/notes`. No procedure repeats `/api`.

**Versions.** Only the HTTP face has versions, and section 5.13 says why. The server lists the
versions it serves; a procedure is in all of them unless it says otherwise.

```ts
// server
http: { base: "/api", versions: [1, 2] } // routes at /api/v1/… and /api/v2/…
```

```ts
// version 2 added a title
add: mutation
  .partition(organization)
  .input(z.object({ id: z.string(), title: z.string(), body: z.string() }))
  .http({ method: "POST", path: "/organizations/{organizationId}/notes", since: 2 })
  .handler(({ db, input, user }) => writeNote(db, user, input)),

// what version 1 callers still send; deleted when version 1 is switched off
addWithoutTitle: mutation
  .partition(organization)
  .input(z.object({ id: z.string(), body: z.string() }))
  .http({ method: "POST", path: "/organizations/{organizationId}/notes", until: 1 })
  .handler(({ db, input, user }) => writeNote(db, user, { ...input, title: "" })),
```

| Rule | |
| --- | --- |
| No `since` or `until` | The route is in every version the server serves. Most routes never say either |
| `since: 2` | Not in version 1 |
| `until: 1` | Not in version 2 or later |
| Two routes with one method and path in the same version | The server refuses to start, and names both |
| `since` or `until` on a server with no `versions` | The server refuses to start |
| Switching a version off | Remove the number from `versions`, then delete the procedures marked `until` it |
| The OpenAPI document | One per version, at `/api/v1/openapi.json` and `/api/v2/openapi.json` |

`query` and `mutation` come from the schema, so a handler's `user` and `db` are typed for this
app. A handler receives:

| Field | Type | Meaning |
| --- | --- | --- |
| `input` | the parsed input, with the partition's id | |
| `db` | Drizzle, limited to the call's partition and to what `user` may read | read-only in a `query` |
| `user` | `{ id, role, …schema.user }` | whoever is acting; `undefined` only in a procedure that is in no partition with roles |
| `device` | the device's id | for the rare body that needs it |

A `query` handler returns its Drizzle query un-run, so the same query can be kept live.

Bodies for `.server()` procedures are given to `createServer({ handlers })` and receive the
same four fields. `db` is limited exactly as in a `.handler`: to the call's partition and to
what `user` may read. The whole database is a separate field, `database`, so that moving a
body to the server never widens what it returns. A `.server()` procedure in no partition
refuses a caller with no user, unless it says `.public()`.

### 5.4 Server

```ts
const server = await createServer(options);
```

| Option | Required | Default | Meaning |
| --- | --- | --- | --- |
| `schema` | yes | | |
| `procedures` | no | `{}` | |
| `database` | yes | | A Drizzle database, Postgres or SQLite. The server's only store |
| `auth` | yes | | An adapter, two callbacks, or `devAuth()` |
| `handlers` | no | | Bodies for `.server()` procedures |
| `path` | no | `"/sync"` | Where devices connect and enrol |
| `http` | no | `{ base: "" }` | `{ base, versions?, info? }`: where the `.http` routes are mounted, which versions are served, and the title of the OpenAPI document. With `info`, the mount serves the document at `<base>/openapi.json` |
| `address` | with more than one process | | Where the other server processes can reach this one |
| `secret` | no | made at first start, kept in the database | The server's signing key, when it should come from the environment or a key service |
| `fileStore` | no | the database | Where file bytes are kept: `s3({…})`, or any files-sdk adapter (section 15.4) |
| `log` | no | JSON lines on the console | One function; every entry has a level, an event name, a sentence and fields |
| `access` | no | `{ lifetime: 7 days }` | How long other devices take a device's writes without its access being renewed. It never stops the device writing, and renewal reaches it through other devices too: `plan/api-redesign-rules.md` section 11 |
| `limits`, `retention`, `documents`, `nearby`, `clock` | no | today's defaults | The engine's existing options, grouped (section 5.12) |

What comes back:

| Member | Meaning |
| --- | --- |
| `server.api` | The procedures, run as the server itself |
| `server.as(user)` | The procedures, run as that user. The event is signed by the server and names the user (E2) |
| `server.watch(table, fn)` | Run `fn` for each row change the server takes in, in every partition; resumes after a restart |
| `server.access.refresh(userId)` | Memberships changed: re-issue or narrow that user's devices now |
| `server.access.revoke(userId)` | End that user's access on every device |
| `server.handler(request)` | A Web `Request` in, a `Response` out: enrolment, `.server()` calls and every `.http` route |
| `server.routes` | The `.http` routes as data, with their schemas |
| `server.openapi({ version? })` | The OpenAPI document for the `.http` routes, for code that wants it as data |
| `server.status` | What the server is doing and what is stuck |
| `server.close()` | Stops cleanly |

**Mounting** is one line, because sockets differ per runtime and routes are best registered in
the host's own router:

```ts
new Elysia().use(syncmesh(server))               // syncmesh/elysia
app.route("/", syncmesh(server))                 // syncmesh/hono
export const { GET, POST, PUT, PATCH, DELETE } = syncmesh(server) // syncmesh/next
Bun.serve(syncmesh(server))                      // syncmesh/bun
```

**Auth.** One option, three forms.

```ts
// 1. An adapter for the auth library the app uses
auth: betterAuthAdapter(auth, { organization })

// 2. Two callbacks, for any other sign-in
auth: {
  user: async (request) => {
    const session = await verify(request);
    return session && { id: session.userId, name: session.name };
  },
  memberships: async (user) =>
    (await membershipsOf(user.id)).map((m) => organization.membership(m.organizationId, m.role)),
  // optional: which one the session is working in
  active: async (user, request) => ({ organizationId: (await verify(request))?.organizationId }),
}

// 3. Development: everyone is one user with the top role. Refuses to start in production.
auth: devAuth()
```

From that one option the server derives everything it needs four hand-offs for today: who is
calling a route, who may open the connection, what each device may sync, which organization
and workspace are active, when access is renewed and when it is withdrawn. `betterAuthAdapter` also listens for a member being removed or
re-roled and calls `server.access.refresh` itself. With callbacks, the app calls it where it
changes a membership.

`organization.membership(id, role)` is typed: a role the partition did not declare is a type
error.

**More than one process.** Every process is started with the same code. One of them runs sync;
the others hand their connections to it.

```ts
const server = await createServer({
  schema, procedures, database: db, auth,
  address: process.env.INTERNAL_URL, // where the other processes can reach this one
});
```

- The process that holds a lock in the database runs the engine and writes its address beside
  the lock.
- Every other process accepts requests and connections as usual and passes each one to that
  address over the internal network. It keeps nothing.
- When the owner stops, the lock is released. Another process takes it and opens from the
  database. Devices reconnect and resume from where they were.
- A second process on the same database with no `address` refuses to start, and says why.
- The lock needs a direct database connection, not a transaction pooler.
- The limit, stated: sync throughput is one process's. Section 7, D-18, has why this and not an
  engine in every process.

### 5.5 Client

```ts
const client = createClient(options); // synchronous; usable at once
```

| Option | Required | Default | Meaning |
| --- | --- | --- | --- |
| `schema` | yes | | |
| `procedures` | no | `{}` | |
| `url` | no | | The server's sync path. Absent: a client with no server (section 5.9) |
| `auth` | no | the browser's cookies | `{ token: () => string }` for apps that hold a token instead |
| `transports` | no | `[]` | The ways to reach another device without the server: `[ble(), lan(), awdl(), wifiAware(), hotspot()]`, a `relay(address)`, and any of the app's own, made with `createTransport`. All from `syncmesh/transports` (`plan/transports.md`) |
| `battery` | no | `"balanced"` | `"save"` or `"fast"`: what matters more. The phone's own battery saver always wins |
| `access` | no | from the server | `sharedKey(secret)` for a closed group with no server |
| `storage` | no | by platform | SQLite in the origin's private files in a browser; the phone's SQLite on Expo; a file on Bun and Node |
| `name` | no | from the schema | Two independent copies in one origin |
| `documents`, `files`, `log`, `clock` | no | today's defaults | |

What comes back:

| Member | Meaning |
| --- | --- |
| `client.api` | The procedures |
| `client.active` | Which organization and workspace this person is working in, from sign-in; `get()` and `subscribe()` |
| `client.status` | `get()` and `subscribe()`: one of `opening`, `signed-out`, `offline`, `catching-up`, `up-to-date`, `blocked`, with a sentence saying why |
| `client.auth` | `user`, `refresh()` after sign-in or sign-out, `signOut()` |
| `client.presence` | `client.presence.cursor()`: `set`, `clear`, `peers` |
| `client.files` | `put(source)`, `get(ref)`, `fits(source, column)`, `keep(ref)`, `release(ref)` (section 15.4) |
| `client.documents` | Opens a document column for editing |
| `client.writes` | The ledger of this device's writes: `unsent()`, `get(id)`, `undo(write)`, `onCorrected(fn)` |
| `client.transports` | `status`, `request()` to ask the phone for permission |
| `client.battery` | `get()`, `set()`, `subscribe()`: the app's own switch for its users |
| `client.devices` | Which devices this one reaches, and over what |
| `client.access` | With no server: create a partition, invite, accept, remove (section 5.9) |
| `client.recovery` | What is stuck and what can be done about it |
| `client.close()` | |

What a client does without being asked: opens its store; in a browser, starts the one worker
every tab shares; asks the server who it is and what it may sync; connects, over a WebSocket
or an HTTP stream; renews its access before it lapses; reconnects; narrows or clears what it
holds when access is withdrawn; reports `signed-out` rather than a dead network when the
server refuses it.

### 5.6 React

| Hook | Argument | Returns |
| --- | --- | --- |
| `useQuery(call)` | `api.notes.list(input)`, or `undefined` to skip | `{ data, isPending, error, answered }`; live |
| `useSuspenseQuery(call)` | the same | `{ data, answered }`; suspends until the device's copy answers |
| `useCan(question)` | `api.notes.remove.can(input)` | `boolean` |
| `useWrite(write)` | the value a write returned | its `WriteStatus`, live |
| `useDevices(client)` | the client | the devices in reach, live |
| `useStatus(client)` | the client | the status reading |
| `usePresence(topic)` | `client.presence.cursor(input)` | the people here |
| `useFile(ref)` | a file reference from a row | `{ url, status, progress, error }` (section 15.4) |
| `useDocument(ref)` | a document column of a row | the document and its state |

A call knows its client, so no hook needs a provider. `<SyncProvider client={client}
fallback={…} signedOut={…}>` is optional: it draws `fallback` until the device's copy is open,
and `signedOut` while nobody is signed in.

`answered` keeps today's three values (`none`, `local`, `settled`): an empty list never claims
that the server agrees. There is still no `useMutation`: a write is a call.

### 5.7 What calls return

| Call | Awaited gives | Notes |
| --- | --- | --- |
| `api.notes.list(input)` | `Result<{ data, answered }, ReadError>` | Also what `useQuery` takes |
| `api.notes.add(input)` | `Result<Write<T>, WriteError>` | Settles when this device has committed it, online or off |
| `api.notes.add.can(input)` | `Result<void, WriteError>` | Runs the rules and the body without writing |
| `api.rooms.reserve(input)` (a `.server()` procedure) | `Result<T, CallError>` | Offline: `ServerUnreachable`, at once |

**A write gives back the write.** What was written, and what has happened to it since.

```ts
const written = await api.notes.add({ id: crypto.randomUUID(), body });
if (written.isErr()) return setFailure(written.error.message);

const write = written.value;

write.data;      // what the handler returned: { id: "n1" }
write.changes;   // the rows as this device wrote them:
                 // [{ table: "notes", kind: "insert", key: "n1", row: { id: "n1", body: "…", authorId: "ada", … } }]
write.id;        // names this write
write.partition; // { organizationId: "acme" }
write.at;        // when

write.status();  // what has happened to it since, read now
write.subscribe((status) => { /* … */ }); // or watched
```

| Field | Type | Meaning |
| --- | --- | --- |
| `data` | `T` | The handler's output |
| `changes` | `readonly Change[]` | Every row this write inserted, updated or deleted, as the device wrote it. This is the data on screen: it is in the device's copy already, and every live read shows it in the same tick |
| `id`, `partition`, `at` | | Which write, where it went, when |
| `status()` | `WriteStatus` | See below |
| `subscribe(fn)` | | Called each time the status changes |
| `accepted({ within })` | `Promise<Result<void, Refused \| NotYet>>` | Waits, for at most that long, for the server's answer |
| `heldBy(device, { within })` | `Promise<Result<void, NotYet>>` | Waits, for at most that long, for one named device to hold it |

```ts
interface WriteStatus {
  // absent in a mesh with no server
  server: "not-reached" | "waiting" | "accepted" | "refused" | "corrected";
  // with "refused", "corrected" or "waiting": a tag, and a sentence composed on this device from the tag
  reason?: { tag: string; message: string };
  // when the write names files (15.4): how many of them the server has
  files?: { total: number; onServer: number };
  // other devices that have signed for holding this write
  heldBy: readonly { device: DeviceId; user?: string }[];
  // devices whose own check turned it away, and why
  refusedBy: readonly { device: DeviceId; tag: string; message: string }[];
}
```

| `server` | Means |
| --- | --- |
| `not-reached` | Nobody but this device has told it they have this write. Offline, or not sent yet |
| `accepted` | The server checked it against the rules and stored it |
| `refused` | The server checked it and turned it away. `reason` says why. The server then writes a correction that takes the change back out on every device (the rules document, R-9). The write, its rows and its input stay in `client.writes.refused()` until the app dismisses or re-submits it |
| `waiting` | The server has it and has not judged it yet. `reason` says what it waits for: its author's access, a table this server does not know, a row that has not arrived, a move the key holder has not made yet, or its time being ahead of the server's clock (section 15.1). Not a refusal |
| `corrected` | The server stored it and then wrote over it. `reason` says why. The correction is a new write, already on screen |

Why "accepted" is now a thing that can be said. Today a device's acknowledgement comes from a
relay room, which judges nothing, so it only ever meant "arrived". After E1 the acknowledgement
comes from the server's engine after it has judged and stored the event, so it means what an
app wants to know.

**What can be taken back.** A write is true on this device the moment the call resolves. It
changes afterwards in one way only: the server writes a correction, with a reason, either
because it refused the write or because it overruled it. A correction is an ordinary signed
write that every device applies, so the app does not handle a rollback; it sees the row change
and hears it on `onCorrected`. My earlier text said nothing is ever taken back. That was wrong
for a refused write, which today stays on the writer's device for good while everyone else
rejects it.

One more way was found when restore was designed (15.2): after the server's database has been
restored from a backup, a write that read `accepted` reads `not-reached` again until the server
has it back. The device sends it again by itself.

**The waits are bounded.** `accepted` and `heldBy` take `within` and answer `NotYet` when the
time is up. A device that is offline is not failing, and a promise that never settles would
hang the screen that awaits it.

```ts
// "do not drive off until the depot tablet has this"
const safe = await write.heldBy(depot, { within: { seconds: 30 } });
```

**In React**, the same status, live:

```tsx
const status = useWrite(write); // WriteStatus, re-rendering as it changes
```

**In a list**, a row carries the status of the last write to it, when the query asks:

```ts
list: query
  .partition(organization)
  .handler(({ db }) => db.select({ ...columns(notes), sync: writeStatus(notes) }).from(notes)),
```

```tsx
{notes.data.map((note) => <li key={note.id}>{note.body} <small>{label(note.sync.server)}</small></li>)}
```

A row written by someone else has `sync.server: "accepted"`, since it reached this device from
the server, or the status the other device's write has when it came from nearby.

**Everything at once.** `client.writes` is the ledger: `client.writes.unsent()` for "am I the
only one holding anything?", `client.writes.get(id)`, `client.writes.undo(write)`, and
`client.writes.onCorrected(fn)`, the one place an app hears about every write that was refused
or corrected after the fact, including ones made before a reload.

**The devices themselves**, apart from any one write: `client.devices` lists which devices this
one reaches right now and over what, and `client.status` says whether this device is signed
in, connected and up to date (section 5.5).

**Errors.** One union per call, typed, each with a `_tag` and a sentence a developer can act on:

| Tag | When | Was |
| --- | --- | --- |
| `InputInvalid` | The input failed its schema | same |
| `NotAllowed` | A rule refused; `rule` is the rule in words | `PolicyDenied` |
| `SignedOut` | Nobody is acting where somebody must be | `NeedsAuth` |
| `NoActivePartition` | A call named no organization and none is active | `WrongPartition` |
| `ServerUnreachable` | A `.server()` call with no connection | `AuthorityUnreachable` |
| `NothingWritten` | A write that changed nothing | same |
| a procedure's own declared errors | Raised by the body before the write | same, now in the type |
| `StoreFailed` | The device's database failed | `StoreFailure` |

### 5.8 Presence, files, documents

Declared in the schema, reached from `client`, usable from a browser tab (they are not today).

```ts
presence: { cursor: { partition: organization, value: z.object({ x: z.number(), y: z.number() }) } }

client.presence.cursor().set({ x, y });
const here = usePresence(client.presence.cursor());

const photo = (await client.files.put(file)).unwrap(); // a FileRef: { hash, size, type, name? }
const { url, status } = useFile(row.photo);            // section 15.4 has the whole design

// a document column: several people editing one value
tables: { pages: { table: pages, partition: organization, merge: { content: loro() }, allow } }
```

### 5.9 Devices near each other, and a mesh with no server

**Turning the radios on.** One option and one line of app config.

```ts
import { createClient } from "syncmesh/expo";
import { awdl, ble, hotspot, lan, wifiAware } from "syncmesh/transports";

export const client = createClient({
  schema,
  procedures,
  url: SERVER,
  transports: [ble(), lan(), awdl(), wifiAware(), hotspot()],
});
```

```json
{ "expo": { "plugins": ["syncmesh/expo"] } }
```

- Each names one way of reaching another phone, and one that this phone lacks does nothing. The client
  gives each a job: Bluetooth and the local network wait, and the others are switched on for something
  big. It picks the best link it has to each device and moves to a better one when it appears.
- A phone talks only to devices whose access was signed by the same key. What it advertises is
  derived from the mesh id, which outlives a replaced key (section 15.3). No UUIDs, group names or ids are configured.
- The config plugin adds the permission texts, the background modes and the Android service.
- `client.transports.request()` asks the phone's owner for permission. The system requires that to
  come from a tap, so the app decides where the button is. `client.transports.status` reads `on`,
  `off`, `no-permission`, `no-hardware` or `in-background`, with a sentence.
- `client.devices` lists who is in reach and over what.
- In a browser they do nothing and the status says so: a browser has no radios to offer.

**No server at all.** `createClient` with no `url`. There are two ways for devices to belong
together, and the app picks by who the group is.

*A closed group where everyone is equal* (a family, a crew, a kiosk fleet): a shared key.

```ts
const client = createClient({
  schema, procedures, transports: [ble(), lan()],
  access: sharedKey(secret, { partition: organization.membership("crew-7", "member") }),
});
```

Every device with the key is in, with that role. There is nobody to remove one device; to shut
one out, change the key. A device's `user.id` is its own and can be relied on in rules; what it
says its name is cannot, because nobody vouches for it.

*A group where people come and go*: one device owns it.

```ts
const site = (await client.access.create(organization, { name: "Site 12" })).unwrap();
// this device now signs access for that organization

const invite = (await client.access.invite(site, { role: "member", expiresIn: { hours: 24 } })).unwrap();
// bytes: show them as a QR code, send them as a link, or hand them over Bluetooth

await other.access.accept(invite);
```

| Call | Does |
| --- | --- |
| `access.create(partition, { name })` | Starts a partition this device owns |
| `access.invite(owned, { role, expiresIn })` | Bytes that let one device in |
| `access.accept(invite)` | Joins |
| `access.requests(owned)`, `access.approve(request, { role })` | A device in range asks to join; the owner says yes |
| `access.members(owned)`, `access.setRole(…)`, `access.remove(owned, userId)` | Who is in, and changing that |
| `access.addOwner(owned, userId, { words })` | A second owner, so one lost phone does not end the group. It needs the words, because it adds a signing key (section 15.15) |
| `access.restore(words)` | On a new phone: makes a new signing key for the group from the words `access.create` showed once (section 15.15) |
| `access.linkDevice()` | A code that puts the same person on a second device |

A group that starts without a server can gain one later: the server is added as an owner, and
from then on it is section 5.4.

### 5.10 Operating it

| Concern | Answer |
| --- | --- |
| Migrations | drizzle-kit migrates the app's tables. `bunx syncmesh generate` writes syncmesh's own tables as a Drizzle schema file, as better-auth does, so drizzle-kit migrates those too. The guard and capture triggers are installed at start, because drizzle-kit cannot express them |
| Logs | One `log` function. Entries name the user, partition and event only with `identify: true` |
| Metrics and traces | `log: otelLog(tracer)`, `otelMetrics(meter)`; the trace context of a request is carried into what it causes |
| Outside writers | A job or another service writing a synced table directly is refused by default, as today |
| More than one process | `address` (section 5.4) |
| A network that blocks WebSockets | The client falls back to an HTTP stream by itself; the status says which it is using |
| An edge host | `syncmesh/cloudflare`: the same `createServer` inside a Durable Object, on its SQLite through Drizzle |
| A relay with no database | `createRelay` from `syncmesh/relay`: forwards and keeps signed bytes, judges nothing. For devices that share no server |

### 5.11 Testing

```ts
const server = await createTestServer({ schema, procedures }); // in memory
const phone = await createTestDevice(server, {
  user: { id: "ada", name: "Ada" },
  membership: organization.membership("acme", "member"),
});

await phone.api.notes.add({ organizationId: "acme", id: "n1", body: "hello" });
await server.settled();
```

No sockets, no keys, no vault, no log option to silence.

### 5.12 What happens to today's options

Nothing is removed from reach (R8). The 80 options sort into four groups:

| Group | Today | Proposed |
| --- | --- | --- |
| Derived, so not asked for | `identity`, `trust.*`, `storage`, `idempotency`, `custody.dataDir`, `custody.join`, `posture.verifyJoin`, `knocks`, `vault`, `entropy`, `transports` for the server link | gone from the default path; overridable under `secret`, `storage`, `nearby` |
| Sensible defaults, kept by name | `log`, `now`, `clockDrift`, `undoDepth`, `documents`, `limits`, `retention`, `mesh.churn`, `mesh.stale`, `mesh.maxConnections` | `log`, `clock`, `documents`, `limits`, `retention`, `nearby` |
| Duplicates of another option | `authenticate`, `caller`, `verifyJoin`, `authorize` (four ways to say who a request is from) | `auth` |
| Expert | `certificate`, `admission`, `onNarrowed`, `store`, `stateStore`, `openRoomStore`, `fanout` | `syncmesh/advanced`, unchanged in meaning |

### 5.13 What needs a version, and what does not

There are three ways into the server, and they age differently.

| Way in | Who uses it | How a change is made safely |
| --- | --- | --- |
| **Sync** | Devices with the client | No API version. A device runs the procedure code it shipped with, on its own copy, and what travels is the event. The schema's rule covers it: changes are additive, every event carries the schema `version` it was written under, and an event a device cannot read yet is kept and read after it updates |
| **`.server()` calls** | Devices with the client, for bodies only the server runs | By name. An input may gain optional fields. A change that would break an old build is a new procedure; the old one stays until no build in the field calls it |
| **`.http` routes** | Callers without the client | `versions`, `since`, `until` (section 5.3) |

So a version number appears in exactly one place, the public HTTP face, where callers cannot be
updated by shipping a new build.

---

## 6 · What must change underneath

The surface above is not a renaming. These are the changes it needs. Sizes are my estimates
from reading the code, not measured.

| # | Change | Why the API needs it | Size | Touches the wire |
| --- | --- | --- | --- | --- |
| **E1** | **The server accepts device connections on its own engine.** Today a server takes sockets only through a relay room, which keeps its own log, and the server's engine then joins that room as one more member. The symmetric protocol two devices use over Bluetooth and the local network (`bridgeFramedLink`) needs only a link and an engine. An acceptor on the server's engine uses it, and the server stores each event once, judged, in its database | "one copy"; no `custody`, `dataDir`, `hold`, room names | Large | No new frames. The direct link must gain what only a room offers today: a durable acknowledgement, files, server-decided visibility, served pages, a check before the connection opens |
| **E2** | **An event may name the user it was written for.** A write the server makes through `server.as(user)` is signed by the server and carries that user. Every device judges the rules against the named user, and accepts the naming only from the server's key | "who did it is never an input"; removes the `server` role | Medium | Yes: one additive field in the signed event; new conformance vectors; the Rust peer |
| **E3** | **A role per partition.** Access carries a role for each partition, not one role for all of them | `user.role` is right for a person in two organizations | Medium | Yes: the grant format |
| **E4** | **The partition column is the app's.** A named column holding the id, filled by syncmesh, in place of the hidden `_partition` holding `kind:id`. Column names follow the Drizzle column's database name, so `author_id` works | the plain `pgTable`; foreign keys; existing tables | Medium | No |
| **E5** | **One `db` type for both dialects.** A handler written against the app's `pgTable` type-checks and runs on the device's SQLite. It already runs; only the types refuse | no `sqliteReplica` | Medium | No |
| **E6** | **Enrolment, renewal and withdrawal owned by the library.** The server serves enrolment under `path`; the client renews before expiry; `access.refresh` and `revoke` narrow or end a device's access at once | no enrol code; removing a member takes effect | Medium | No |
| **E7** | **Presence, files and documents across the worker link** | they are unreachable from a browser tab today | Medium | No |
| **E8** | **The worker is the library's.** A bundler plugin emits it; where there is no plugin the app writes a two-line worker file | no worker, host or link files | Small | No |
| **E9** | **`server.watch` across every partition, with its position kept in the database** | replaces watchdogs bound to one workspace | Small | No |
| **E10** | **Typed errors with sentences**, including connection refusals | R10 | Small | No |
| **E11** | **`.server()` calls over syncmesh's own endpoint**, so a route is never needed for a device to reach the server; `.http` only adds a public route | a procedure is not a route | Small | No |
| **E12** | **One owner process and hand-over**: a database lock, the owner's address beside it, and non-owners passing requests and connections through | more than one process | Medium | No |
| **E13** | **An HTTP-stream carrier** for the same frames, tried when a WebSocket cannot open | networks and hosts that block upgrades | Medium | No new frames |
| **E14** | **Radio defaults and the Expo config plugin**: ids derived from the signing key, permissions and background modes written by the plugin, `client.transports` | `transports: [ble(), lan()]` | Small in code; needs phones to prove | No |
| **E15** | **The access surface for a mesh with no server**: shared key, owner device, invites, requests, a second owner, backup words. Grants, grant requests and account links exist; the shared key, the second owner and the backup are new | section 5.9 | Medium | The shared key and second owner: yes, small |

| **E16** | **Partitions inside partitions.** A partition's id carries the ids of what it is within (`workspace:acme/design`). Access can say "every workspace within organization acme, as admin". So an inherited role, and a workspace made offline, are judged the same by every device with no lookup. A device read may span the partitions within one. Today partitions are flat, and D07's tree was never built; this builds the keys and the access, not tree storage | `within`, `inherit` | Large | Yes: the partition key and the grant format |

| **E17** | **The write as one value.** The ledger, the signed receipts from holders, the refusals and the corrections exist today behind `$operations`, `useOperation` and `useRefusedBy`. They become the status of the write a call returns, with the server's judged acknowledgement from E1 as `accepted` | section 5.7 | Small, after E1 | No |

**E1 changes one promise.** Today `synced` means "a durable relay room holds the event". After
E1 it means "the server has stored the event in its database", which is what an app developer
already assumes it means. The room's log also kept events the server would refuse; after E1 the
server keeps what its engine took and parks the rest, as every device does.

**E1, corrected on review.** The row above says "an acceptor on the server's engine uses" the
device-to-device protocol, with "no new frames". Both are wrong (section 14, H1). The corrected
E1: the server keeps the room's connection code and wire; a room keeps no log and reads the
server's log for its partition; the acknowledgement is sent after the server's engine has
judged and stored. That needs a read of the log by partition, a durable record of refused
writes, the folded state loaded on demand and not all at start, and a way for the server's log
to be trimmed. Large, as before, and now with a known shape.

**E1 does not delete the relay.** A forwarder that judges nothing is still the right thing
between devices that share no server. It becomes its own entry point instead of an option on a
server that has a database.

---

## 7 · Decisions, with the arguments

Each has the options considered, the case for and against the pick, and what the simulation
said. "Wins in N%" is the share of 400 redraws of my assumptions in which that option had the
lowest cost; the method is in section 8.

### D-1 · One package

| | |
| --- | --- |
| Options | (a) a package per layer, as today; (b) one package with entry points by role; (c) a core plus one package per adapter |
| For (b) | One install, one version, no skew between packages. better-auth, Drizzle and Jazz all ship this way. An adapter's dependency stays optional |
| Against | Every adapter releases with the core. A broken adapter blocks a core release |
| Simulation | (b) wins in 94%, (c) in 6%, (a) in 1% |
| Pick | **(b)** |

### D-2 · The Drizzle table is the synced table

| | |
| --- | --- |
| Options | (a) `syncedColumns` + `drizzleTable` + `sqliteReplica`, as today; (b) the table itself, with rules beside it; (c) columns restated in syncmesh's own helpers |
| For (b) | The table is declared once. Existing tables with data and snake_case columns work. Foreign keys are real |
| Against | Needs E4 and E5. Drizzle's types are the hard part: two dialects behind one `db` type |
| Simulation | (b) wins in 100%. Today's form carries a 30% chance of a silent column mismatch on existing tables |
| Pick | **(b)** |

### D-3 · `client.api`, and no `$`

| | |
| --- | --- |
| Options | (a) procedures at the root and 21 framework members spelled with `$`, as today; (b) procedures under `client.api`, framework members plain |
| For (b) | Components already write `const { api } = mesh`. `server.api === server` and `server.mesh === server.$mesh` stop being aliases of one object. A member reads as what it is: `client.status`, `client.files` |
| Against | `client.api.notes.add` is four characters longer than `client.notes.add`. Reverses D47 |
| Simulation | Not modelled: no measurable setup cost either way |
| Pick | **(b)**. Yours to overrule |

### D-4 · Where a call is about comes from sign-in

| | |
| --- | --- |
| Options | (a) an id in every input, through a helper each app writes, as today; (b) an id in every call, typed by `.partition(organization)`; (c) (b) plus `api.with({ organizationId })` bound per screen, my last pass; (d) a client bound to one partition when it is made; (e) the active organization and workspace come from sign-in, and a call names an id only to reach another |
| For (e) | The client keeps no ids. The value comes from the backend session, where the person chose it, and better-auth already holds it (`activeOrganizationId`, the active team). Switching is the one call to the auth library the app makes anyway. `issues` writes `workspaceId: WORKSPACE_ID` 89 times today; under (e) it writes it nowhere. Two organizations can still be on screen together, by passing the other's id |
| Against | A call's target is not on the page where the call is. A write lands in whatever was active when it was called, so a slow form submitted after a switch needs care; the write returned names the partition it went to, and a form that must not move can pass the id. Choosing a different one needs the server. An app that takes its workspace from the URL passes the id itself |
| Why not (c) | Your objection: the client should not be assembling ids. It also made a nested call carry two |
| Why not (d) | A person in two organizations needs two clients |
| The word | `.partition(…)`, the same word a table uses (`partition: organization`), so one thing has one name. Considered and dropped: `.in` (too slight to read as a declaration), `.scope` (five meanings today), `.within` (taken by a partition inside another), `.on` (reads as an event) |
| Simulation | (e) wins in 68%, (c) in 24%, (b) in 7%, (d) in 2% |
| Corrected on review | The first form of (e) kept the active organization on the sign-in session, which every tab shares. The second simulation put that at about 28 misplaced writes per 10,000 and about 15% of people in two organizations hit at least once a month; and switching failed with no connection. So: the active organization is kept **per tab, on the device**, seeded from sign-in, switched with `client.active.set(…)` (which works offline and tells the auth library when it can). It is not part of the signed access. An app that takes its organization from the URL sets it from the route, once, in its layout. `createClient({ active: "explicit" })` turns the default off and makes the id required in every call's type |
| Pick | **(e), per tab**. It brings back an ambient default that an earlier decision removed, and it puts one call back on the client (the switch), so it is yours to confirm |

### D-5 · A procedure is a read or a write; HTTP is one optional line

| | |
| --- | --- |
| Options | (a) `procedure().route({ method, path })` opens every procedure and the method picks the kind, as today; (b) `procedure.get(path)`, my first pass; (c) `query` and `mutation`, with `.input`, `.output` and an optional `.http({ method, path })`; (d) no route on the procedure at all, and a table of routes in the server file |
| For (c) | It says what the thing is: a read or a write with an input and an output. The path stops looking like something a device calls, because it is not there unless a caller without the client needs it. An app with no such callers writes no paths. The route sits beside the procedure it exposes, so it is declared once |
| Against | Reverses the unified `procedure().route()` form. Two words, `query` and `mutation`, where the method was one |
| Why not (b) | Your objection: it does not say the path is only for HTTP callers |
| Why not (d) | The cleanest split, but a procedure and its route then live in two files and can drift |
| Simulation | (c) wins in 85%, (d) in 15%, (a) in 0% |
| Pick | **(c)**, and `procedure().route()` is deleted |

### D-6 · The partition's column is the app's

| | |
| --- | --- |
| Options | (a) a hidden `_partition` column holding `kind:id`, added by `syncedColumns()`; (b) an ordinary column the app declares, named `<partition>Id` by convention |
| For (b) | Existing tables already have it. SQL on the server joins on it. Nothing in the `pgTable` comes from syncmesh |
| Corrected on review | It cannot be a foreign key with a cascade (section 14, H3) |
| Against | Child tables must carry the column (they carry `_partition` today, unseen). A convention is one more thing to know |
| Unchanged | The app never sets it; it cannot be updated; a write for the wrong partition is refused |
| Pick | **(b)** |

### D-7 · Rules in Drizzle's words, over typed `user` and `row`

| | |
| --- | --- |
| Options | (a) `role`, `owner(column)`, `claim(name).equals(column)`, as today; (b) `user.role(…)`, `eq(row.x, user.y)` |
| For (b) | No new words for a Drizzle user. Columns and user fields are typed, so a misspelt column is a compile error. `owner("authorId")` beside a role called `"owner"` stops being a pun |
| Against | A callback with six parameters. The same rule data underneath, so two spellings exist until the old one is deleted |
| Pick | **(b)** |

### D-8 · One `auth` option

| | |
| --- | --- |
| Options | (a) a plugin, `caller`, `verifyJoin` and `attach`, better-auth only, as today; (b) one option: an adapter or two callbacks; (c) syncmesh as a better-auth plugin and nothing else |
| For (b) | One hand-off. Forgetting it is impossible, where forgetting `verifyJoin` today leaves a room open. Works with any sign-in |
| Against | The adapter must hear about membership changes; with callbacks the app tells it |
| Why not (c) | It shuts out the 55% of sampled apps that do not use better-auth |
| Simulation | (b) wins in 100%. It is the second-largest saving of any change |
| Pick | **(b)** |

### D-9 · A server with a database keeps one copy

| | |
| --- | --- |
| Options | (a) the database and a SQLite file per room, as today; (b) the room log moved into the database, still two copies; (c) the database, once (E1) |
| For (c) | Your point: the server has Postgres and needs no SQLite. One backup. An event and its row commit in one transaction. `synced` means what people assume |
| Against | The largest change in this document. The direct link must gain five things only a room has today. It changes what `synced` promises (D42) |
| Why not (b) | The storage code fixes one schema name, so it is not small either, and it keeps the duplicate |
| Simulation | (c) wins in 100% |
| Corrected on review | "One copy" stands. How I said to get there does not. The device-to-device protocol has no notion of a tenant: on connect it sends every access record and every author's position to the other side, so one server engine speaking it to every device would hand each organization's device keys to all the others, and do work that grows with connections times authors (section 14, H1). The fix keeps the room's connection code and its wire, which already page, limit, carry files and gate, and gives a room no log of its own: it reads the server's log for its partition and acknowledges after the server's engine has judged and stored. Rooms still leave the app's sight |
| Pick | **(c)** |

### D-10 · The server makes its own key

| | |
| --- | --- |
| Options | (a) an environment key the app parses and names three times, and the device fetches which key to believe, as today; (b) one required `secret`; (c) a key made at first start and kept in the database, with `secret` to override |
| For (c) | Nothing to configure. Every process on the same database shares it |
| Against | A stolen database is a stolen key. It already holds the data, the device key and every grant, so this adds little; `secret` is there for a key service |
| Simulation | (c) wins in 95%, (b) in 5% |
| Corrected on review | A database dump carries the key, and dumps travel: to staging, to a contractor, to a warehouse. Whoever holds one can sign access for any user and write as the server. The second simulation puts teams that restore a production dump somewhere less guarded at 32% to 78% a year. Rotation was not designed at all (section 14, H4) |
| Pick | **(c) in development only.** In production the key comes from outside the database (`SYNCMESH_SECRET`, read by default), and the server refuses to start without it. The stored key is stamped with a deployment name, so a restored copy refuses to sign as the original. Rotation is a set of keys with an overlap. Section 15.3 designs it, and changes one thing here: only a recovery key, kept offline, can replace the signing key |

### D-11 · An event names the user it was written for

| | |
| --- | --- |
| Options | (a) a `server` role on every ladder and in every rule, as today; (b) the server's events skip the rules and say nothing about for whom; (c) `server.as(user)`: the event names the user and the rules judge that user (E2) |
| For (c) | An HTTP caller and a device produce the same verdict on every peer. History says who it was for. No app writes a rule about the server. Jazz 2 has the same pair (`forUser`, `withAttribution`) |
| Against | A wire addition, with new conformance vectors and a change in the Rust peer |
| Simulation | (c) wins in 96%, (b) in 4% |
| Corrected on review | Not one additive field. An old build ignores a field it does not know and judges the write as the server's, so it reaches a different verdict from new builds for any rule that reads the user. About 8% of device-days in the first two months are on old builds, and 1% to 5% of devices never update. The naming has to travel in a form an old build sets aside until it updates (a new kind of change, which old builds already park), it has to carry the user's id, role and vouched fields whole, and the server's own writes need an exemption in the rule check that does not exist today (section 14, H10) |
| Pick | **(c)** |

### D-12 · One read hook, and an optional provider

| | |
| --- | --- |
| Options | (a) `useQuery` and `useLiveQuery` for the same read, plus a factory and a provider, as today; (b) `useQuery`, always live, no provider needed; (c) the same under the name `useLiveQuery` |
| For (b) | Six of fourteen libraries call the live read `useQuery`; `{ data, isPending, error }` is the commonest return. A call knows its client, so nothing needs a provider |
| Against | An app that also uses TanStack Query imports two `useQuery`. You asked for a provider on record (`plan/react-api.md`), for status and peers; `useStatus(client)` covers both without one |
| Pick | **(b)**, with `<SyncProvider>` kept as an optional gate. Yours to overrule on the name |

### D-13 · A write returns the write

| | |
| --- | --- |
| Options | (a) a handle returned at once, with `.id`, `.committed`, `status()`, as today; (b) only the handler's output, my last pass; (c) the write: its data, the rows it changed, and a status that can be read, watched or waited on for a bounded time; (d) two promises, one for this device and one for the server, as Zero does |
| For (c) | One awaited value answers every question about the write: what was written, where, whether the server accepted or refused it and why, and which devices hold it. It exists only after the device has committed, so it cannot be mistaken for the commit, which was a real fault with (a). Nothing is looked up by id |
| Against | It is an object with live members, not plain data. You rejected a handle whose `.id` was stashed in React state and followed with a second hook; here the id is never needed, but `useWrite(write)` is still a hook over a value kept in state |
| Why not (b) | Your objection: it carried nothing about the write |
| Why not (d) | A promise for the server never settles while offline. A bounded wait says `NotYet` instead |
| Depends on | E1. "Accepted" is only true once the acknowledgement comes from the server's engine and not from a relay room |
| Simulation | (c) and (b) cost the same to set up; both win over (a) in 100% |
| Corrected on review | Two faults (section 14, H2 and H28). A write the server refuses holds the server's position for that device below it for good, so every later write from that device would read `not-reached` for ever and `unsent()` would never empty. The server needs a durable record of what it refused, and an answer per write. And the server's answer about a write reaches only its author, directly: through another phone acting as courier there is no path today, and a row written by someone else has no status to show. `heldBy` and `refusedBy` carry a tag only; the sentence is composed on the device |
| Pick | **(c)** |

### D-14 · `everyone`, `personal`, `deviceOnly`; and `user` means the caller

| | |
| --- | --- |
| Options | (a) `global`, `user`, `local` for the reserved partitions and `principal`/`caller` for who is acting; (b) plain words for the partitions, `user` for who is acting |
| For (b) | `user` is the word every app already uses for it. One word cannot mean both a partition and a person |
| Against | Renames three values from D07 |
| Pick | **(b)** |

### D-15 · `.server()`

| | |
| --- | --- |
| Options | (a) `.authority()`, as today; (b) `.server()` |
| For (b) | "Authority" names three things today: a key, a process and a lease. "The server" is what the developer runs |
| Against | In a mesh whose owner is a phone, a `.server()` body has nowhere to live. Such an app declares none |
| Pick | **(b)** |

### D-16 · `server.watch(table, fn)`

| | |
| --- | --- |
| Options | (a) `watchdogs: [(api) => stop]` and `watch(call, react)`, bound to one workspace; (b) `server.watch(table, fn)` over every partition, resumed after a restart |
| For (b) | A server reacts to rows, not to workspaces. An organization created at run time is covered without wiring |
| Against | At-least-once: `fn` must tolerate a repeat |
| Simulation | (b) wins in 100% |
| Pick | **(b)** |

### D-17 · `devAuth()`

| | |
| --- | --- |
| Options | (a) sign-in must work before anything syncs, as today; (b) no `auth` means anyone is let in; (c) `auth: devAuth()`, refused in production |
| For (c) | A first synced row in minutes. The open door is one visible line that cannot ship. Ditto's development mode is the precedent, and Ditto says of it "this is not secure" |
| Against | (b) is zero lines, and is how four competitors got an open-by-default reputation |
| Simulation | (c) wins in 55%, (a) in 39%, (b) in 7%. The weakest result here: it depends on how much a slow first run is worth |
| Corrected on review | "Refused in production" relied on an environment variable that previews and staging often leave unset; about 1.7% of projects would ship it open. `devAuth()` answers only requests from the same machine, whatever the environment says, and logs a line at every start |
| Pick | **(c)** |

### D-18 · More than one process: one owner, the rest hand over

| | |
| --- | --- |
| Options | (a) relay rooms on every process fanning out over `LISTEN`/`NOTIFY`, and one node holding the data, as today; (b) one process owns sync and the others pass their connections to it; (c) an engine in every process on the shared database |
| For (b) | The app writes one option. Nothing is kept outside the database, so a failover loses nothing. Zero splits the same way: a replication manager on a private port owns the change stream, and view-syncers hold the client connections. It is also what today's fleet already is, minus the room logs |
| Against | Sync throughput is one process's. The processes must reach each other. The lock needs a direct database connection |
| Why not (c) | The engine holds its working state in memory today. Two engines with one key on one log would each believe a state the other has moved. Making that safe is an engine rewrite, and nothing in the API would differ, so it can follow later without a second redesign |
| Simulation | (b) wins in 87%, (c) in 13%, (a) in 1% |
| Corrected on review | Three faults (section 14, H5 and H6). The lock is held by one connection while the engine writes through others, so it does not stop an old owner writing; two owners can number the same event. Fix: an owner number in the database, raised on each change of owner and checked inside every write transaction, so a stale owner's write fails by the database's own rule. A transaction pooler cannot hold the lock, and `database: db` is often one; so `connection` names a direct URL, and a pooler is detected at start. And a nightly job, an import or a queue worker started with the same code would take over sync when the owner restarts (about 8 times a month in the simulation); such processes get `connectServer({ url, token })`, which calls the owner and never runs sync (a token made for scripts, never the signing secret: section 15.3). The owner has to be a long-lived process: a serverless function cannot be one |
| Pick | **(b)** |

### D-19 · Radios: `nearby: true` (replaced)

**Replaced on 2026-12-24 by (b), as an open list:** `transports: [ble(), lan()]`, to which an app can add a
transport of its own. The argument is in `plan/transports.md`. Below is why (c) was picked first.

| | |
| --- | --- |
| Options | (a) UUIDs, groups, names and callbacks per radio, 65 lines in `issues-native`, as today; (b) `nearby: [bluetooth(), lan()]`; (c) `nearby: true` and one config plugin line |
| For (c) | An app has no opinion on a service UUID. Ditto does the same: the app chooses which kinds of link are allowed and the library picks and upgrades. Who a phone will talk to follows from the signing key, so it cannot be misconfigured into talking to strangers |
| Against | Asking for permission still needs a tap, so one call stays the app's |
| Simulation | (c) wins in 69%, (b) in 31%, (a) in 0%. The 25% trap on this row is the same for every option: it is the radios never having run on phones, which no API changes |
| Pick | **(c)** |

### D-20 · No server: a shared key, or an owner device

| | |
| --- | --- |
| Options | (a) the app handles the issuer key and grants itself, as today (issues web, issues-native, rounds-web and the rounds example all ship the issuer's private key to the device); (b) an owner device that invites and removes; (c) a shared key; (d) both, picked by who the group is |
| For (d) | A closed crew wants two lines and no ceremony: that is Ditto's shared key. A group where people leave needs somebody able to remove them: that is the owner device, which syncmesh's grants already support. Neither fits the other's case |
| Against | Two ways to do one thing. The rule that picks is simple: can anyone ever be removed? |
| Why not (c) alone | It cannot remove one person, and it cannot give two people different roles |
| Simulation | (d) wins in 66%, (b) in 33%, (c) in 1% |
| Pick | **(d)** |

### D-21 · A connection that survives a network without WebSockets

| | |
| --- | --- |
| Options | (a) WebSocket only, as today; (b) the client tries an HTTP stream when the socket cannot open |
| For (b) | Corporate proxies strip upgrades, and some hosts cannot upgrade at all. Jazz 2 falls back the same way |
| Against | A second carrier to keep correct. It is slower |
| Pick | **(b)** |

### D-22 · The same server on an edge host

| | |
| --- | --- |
| Options | (a) a relay room per Durable Object, as today's adapter; (b) the same `createServer` inside the object, on its SQLite through Drizzle |
| For (b) | After E1 a server is an engine, a database and an acceptor. A Durable Object has all three. One API on every host |
| Against | Not tried. Hibernating sockets and the object's storage limits will have something to say |
| Pick | **(b)**, as the last host to build |

### D-23 · The base path, once

| | |
| --- | --- |
| Options | (a) the whole path on every procedure, `/api` included; (b) `http.base` on the server; (c) a prefix on the mount line; (d) a base in the shared schema |
| For (b) | `/api` is written once. The routes and the OpenAPI document both come from the server, so they cannot disagree. The shared file says nothing about where the server is mounted |
| Against | A procedure's `path` is no longer the whole path; the reader looks at the server for the rest |
| Why not (c) | The document is made by the server, not by the mount, so the prefix would be said twice |
| Why not (d) | A device never uses these routes, so the client's bundle has no use for it |
| Pick | **(b)** |

### D-24 · Versions of the HTTP face

| | |
| --- | --- |
| Options | (a) the version written into every path; (b) one version in the base, and a second server for the next; (c) `versions` on the server, `since` and `until` on the routes that differ; (d) a version header on each request |
| For (c) | A route that did not change is written once and served in every version. A breaking change costs one new procedure and one word on the old one. Switching a version off is deleting a number, and the server then names every procedure that can go |
| Against | Whole numbers only. A route's versions are not on the page unless it differs |
| Why not (a) | It is the repetition D-23 removes, moved one segment along |
| Why not (b) | Two servers on one database is a second deployment for a path prefix |
| Why not (d) | A caller must know to send it, and a route cannot be tried from a browser's address bar |
| Scope | Only `.http` routes have versions. Sync and `.server()` calls do not need them (section 5.13) |
| Pick | **(c)** |

### D-25 · A workspace inside an organization

| | |
| --- | --- |
| Options | (a) flat partitions only: the app relates them by a column and lists every workspace in each user's access, as today allows; (b) `within`, with ids that carry their enclosing ids and roles that inherit; (c) one partition and a workspace column filtered by rules; (d) a membership table that rules look up |
| For (b) | The wall is real: a device outside a workspace never holds its rows. An organization admin reaches every workspace without a row per workspace, including one made a minute ago or made offline. Deleting an organization cascades. The call says exactly where it is |
| Against | It needs E16, which changes the partition key and the grant on the wire. An `.http` path in a workspace carries two ids |
| Why not (a) | An admin sees a new workspace only after their access is re-issued, and nobody can make one offline |
| Why not (c) alone | It is not a wall. It stays available, for when a workspace only organises |
| Why not (d) | A verdict would depend on rows one device holds and another does not, and two devices could judge one write differently. That rule is not up for change |
| Simulation | Not priced: the model has nested tenancy as a kind of app but no cost for it |
| Corrected on review | Four things (section 14, H8, H12, H26). A row cannot move between workspaces in one write, and with authorship rules a device cannot move other people's rows at all; a move is a server call that writes the removal and the arrival in one database transaction, keeping ids and authors. A device does not know which organization a workspace is in until it has a row from it, so `within` names the table that lists them (`table: workspaces`), which is synced to members. An admin whose role reaches every workspace would hold all of them (about 4% of admins over 1 GB, up to 16%); a device holds the workspaces the person has opened, and `client.keep(…)` / `release(…)` say otherwise. Sections 15.7 and 15.8 design the move and the full cost. And `/` must be refused inside an id of a nested partition |
| Pick | **(b)** for a wall, **(c)** for a view |

---

## 8 · The simulation

`bun plan/tool/api-simulation.ts` reproduces every number here. The full output is in
`plan/tool/api-simulation.out.md`.

### What it is

A decision model, not a measurement. It cannot say the proposal is right. It can say whether
the ranking of the options depends on my guesses.

- **An app** is a random draw: host framework, database, sign-in, tenancy, client platform, and
  twelve yes/no features (server-only logic, files, presence, radios, more than one process,
  existing tables, a person in two organizations, and so on).
- **A choice** is one of twenty-one questions from section 7, with two to four options. For
  each app an option costs lines of setup that are not the app's feature, names to learn, a
  chance of a failure nothing reports, and possibly "the app needs something this cannot
  reach".
- **A world** redraws every assumption: how common each kind of app is, every cost (within
  about half to double), every trap probability, and what a name and a trap are worth in lines.
  There are 400 worlds of 500 apps.

### Calibration

Today's costs are anchored to the usage audit's counts. For the notes app's profile:

| | Setup lines | Names to learn |
| --- | --- | --- |
| Counted in `apps/notes` | 123 | about 52 |
| The model, today's API | 125 | 56 |
| The model, proposed API | 10 | 15 |

The proposed costs are estimates from the code in section 1. They are the weakest numbers in
the model, which is why every world redraws them.

### Result

| | Setup lines, p10 / median / p90 | Names, p10 / median / p90 | Apps needing something the API cannot reach | Plug and play |
| --- | --- | --- | --- | --- |
| Today's API | 242 / 394 / 618 | 57 / 73 / 91 | 43% | 0% |
| Proposed API | 14 / 25 / 43 | 14 / 18 / 22 | 0% | 48% |

- The 43% is about **today's** API. Those are browser apps that need presence or files, which a
  tab cannot reach on what ships now. The proposal reaches them (E7).
- "Plug and play" means at most 40 lines of setup, no single choice that fails silently more
  than about one time in seven, and nothing out of reach.
- The proposed design scored better than today's in all 400 worlds. An earlier run of the
  model under two other seeds gave the same result within two points.

**Why the proposal is plug and play for 48% and not for all.** No app is over the line count.
The other 52% carry a risk the model will not wave away until it is proven: mostly Bluetooth
and the local network, which have never run on real phones (a 25% trap under any API), and a
failover between two processes that nobody has run yet (12%). Those numbers fall when the
hardware test and the failover drill in section 13 pass. They are not places where the design
stops.

### What each change is worth

Score saved per app, averaged over all apps, in setup-line equivalents:

| Change | Median | Helps in |
| --- | --- | --- |
| Presence and files reachable from a tab (E7) | 401 | 100% of worlds |
| One `auth` option (D-8) | 146 | 100% |
| A phone app's setup | 131 | 100% |
| The client enrols and connects by itself | 125 | 100% |
| One mount line per framework | 89 | 100% |
| The library owns the worker (E8) | 81 | 100% |
| The Drizzle table is the synced table (D-2) | 80 | 100% |
| One copy on the server (D-9) | 72 | 100% |
| Plain results (D-13) | 69 | 100% |
| The server makes its key (D-10) | 51 | 100% |
| The active partition comes from sign-in (D-4) | 46 | 100% |
| One package (D-1) | 39 | 99% |
| The event names the user (D-11) | 38 | 100% |
| `server.watch` (D-16) | 36 | 100% |
| A role per partition (E3) | 32 | 100% |
| `nearby: true` (D-19) | 30 | 99% |
| HTTP as an optional line (D-5) | 25 | 100% |
| `database: db` | 21 | 100% |
| One owner process (D-18) | 13 | 99% |
| A shared key or an owner device (D-20) | 12 | 100% |
| `devAuth()` (D-17) | 1 | 58% |

### Where the proposal costs most

| Apps with | Cost against the average app |
| --- | --- |
| Web and native clients together | 1.11 times |
| More than one server process | 1.10 times |
| Bluetooth or the local network | 1.09 times |
| Callers without the client | 1.08 times |

The spread is narrow: no kind of app costs more than about a tenth above the average.

### Limits

- The priors are mine. Nobody has counted what people build on syncmesh.
- The trap probabilities are judgment. They are redrawn within a factor of about three.
- Costs add up across choices; the model has no interactions between them.
- It prices setup, not what an app is like to live with after month six.
- Seven decisions are not in it because they have no setup cost worth pricing: `client.api`,
  the hook's name, the reserved partition names, the HTTP fallback, the edge host, the base path
  and HTTP versions. Partitions inside partitions (D-25) are not priced either.

---

## 9 · The book check

The questions are from `company-os/.claude/skills/ask-the-books`. I asked them of the API in
section 5, not of code, since there is none yet.

### Clean Code

| Question | What it found |
| --- | --- |
| Is any fact written twice? (ch. 3, G5) | Fixed: the table (3 times), the server key (3), `"org"` (4 spellings), `"/sync"` (3 files), `auth` (3 hand-offs), `schema` (3 constructors), the database driver (2), the partition in a route path and again in the input, `/api` in front of every route. Left: `schema, procedures` are still passed to two constructors, because a procedure needs the schema's types and a large app splits them across files |
| Does one word mean one thing? (ch. 2, "don't pun") | Fixed: section 4. One pun is left on purpose: `server` is both the process and, in `.server()`, where a body runs |
| Is the name the product's word or the implementation's? | `custody`, `posture`, `knock`, `replica`, `driver` were implementation words on an app-facing constructor. A route in front of every procedure was the transport's word on a thing that is a read or a write |
| Can each function be described without "and"? | `enrolDevice` registered a grant **and** set the session. `procedure().route()` declared a procedure **and** published an endpoint. `createServer` no longer needs `attach` to finish what it started |
| More than three arguments, or a flag argument? | `mesh.can("notes.insert", undefined, "org:acme")` had a placeholder argument; `start: false` switched a constructor into another mode. Both gone |
| Does it answer a question and change state? (command–query) | A `query` handler's `db` has no write verbs, in the type and at run time. Unchanged, and kept |
| Is a failure a value with a tag, or does `undefined` carry a meaning? (ch. 7) | `principal?.account ?? ""` gave an empty author when nobody was signed in. `user` is now present by type, or the call is refused with `SignedOut` |
| Does a third-party type leak past the one place that should know it? (ch. 8) | The reverse was the fault: syncmesh re-declared what Drizzle and better-auth already know. They are now accepted at the boundary, and nowhere else |
| Does it depend on something the reader cannot see? (ch. 3, side effects) | Yes, by choice: a call with no id is about the active partition. That is hidden input. It is accepted because the alternative put ids in every component, and it is bounded: the id can always be passed, the write returned names the partition written, and a call with nothing active is refused rather than guessed |
| Is configurable data at a high level? (G35) | BLE UUIDs, the storage name and the worker path were constants an app had to supply. They are derived |

### Designing Data-Intensive Applications

| Question | What it found |
| --- | --- |
| What happens when this fails halfway? (ch. 1, 7) | Today an event is in the room's SQLite and not yet in Postgres, or the reverse. After E1 the event, its row and the request's answer commit in one transaction |
| Is the same fact kept in two stores that must be kept in step? (ch. 11) | Yes, today: the room log and `syncmesh.events`. E1 removes it |
| Who is the leader, and what happens when it dies? (ch. 5, 9) | One process holds a database lock. The lock dies with its connection, so there are never two owners by the database's own rule. A new owner opens from the database. What must be drilled: an owner that is alive but cut off from the database must stop serving |
| If it runs twice, is the result the same? (ch. 7) | An HTTP call carries a request id and its answer is stored in the same database. `server.watch` is at-least-once and says so |
| Can old and new code both read what is stored and sent? (ch. 4) | E2 and E3 add fields. An old device must still judge an event that names a user: it has to be an addition a device that does not know it treats as "written by the server", and that needs its own decision record |
| Which clock decides? (ch. 8) | Access expiry is judged against the event's own stamp, never the receiver's clock. Unchanged. A person who sets their phone's clock back can stamp a write before their removal; section 14, H9, has what bounds that |
| Does a read cause a write? (ch. 1) | No. A query is an inert value until a hook runs it. Unchanged |
| Can an operator see why it did what it did? (ch. 1) | Every refusal carries a tag and a sentence; connection refusals stop being bare strings |
| What is the load, and what is unbounded? (ch. 1) | Opening a relay room reads its whole log. After E1 the server's engine opens once. Sync throughput is bounded by one process, and D-18 says so |

---

## 10 · The best of each, brought together

Read from each library's current documentation on 2026-12-19.

| Concern | Who does it best | What syncmesh takes | Where |
| --- | --- | --- | --- |
| First five minutes | Convex, InstantDB: one create command, one package | `bun create syncmesh`; one package; `devAuth()` | 5.1, D-17 |
| Mounting on your own server | Jazz 2, better-auth: one object, one line per framework, a Web `Request` handler | `syncmesh(server)`; `server.handler(request)` | 5.4 |
| No extra service to run | Jazz 2: the engine runs inside the app's backend | Already true; kept | — |
| The schema you already have | Zero: generated from Drizzle | Stronger: the Drizzle table *is* the schema, no generator | D-2 |
| Being a drop-in | Kyber: its client is the Postgres driver you already use | The Drizzle database and the Drizzle table are the API | R3 |
| Permissions | Jazz 2, Triplit: typed, beside the schema, deny by default | Typed `user` and `row`; every operation named; no second language | D-7 |
| Who is calling | Jazz 2: one `authenticate(request)` reusing the app's session; no JWT plumbing | The `auth` option | D-8 |
| The server acting for a user | Jazz 2: `forUser`, `withAttribution` | `server.as(user)`, and the event names the user so every device agrees | D-11 |
| Ending someone's access | Jazz 2: `revokeUser` reaches every instance | `server.access.revoke`, `refresh`; the adapter calls it | 5.4 |
| A refusal you can act on | Kyber: every refusal is a sentence saying why and what to do | A tag and a sentence on every error | R10 |
| Hearing about writes that failed later | Jazz 2: one mutation-error listener | `client.writes.onCorrected` | 5.7 |
| What happened to one write | Zero: `.client` and `.server` on the result; Jazz 2: `.wait({ tier })` | The write returned has `status()`, `accepted({ within })`, `heldBy(device, { within })`; bounded, so offline never hangs | D-13 |
| A signed-out state that is not "offline" | Zero: `needs-auth` | `signed-out` in the status | 5.5 |
| Devices near each other | Ditto: no pairing, the library picks the fastest link and upgrades | `nearby: true` | D-19 |
| No server at all | Ditto: an offline shared key | `sharedKey`, plus an owner device where people come and go | D-20 |
| A development mode that cannot ship | Ditto: it calls its own "not secure" | `devAuth()` refuses to start in production | D-17 |
| Plain nouns on one object | Ditto: `ditto.auth`, `ditto.sync`, `ditto.presence` | `client.auth`, `client.status`, `client.presence`, `client.files` | D-3 |
| One handler for sign-in and renewal | Ditto: the expiry handler | The client renews by itself | 5.5 |
| More than one process | Zero: a private replication manager feeds the view-syncers that hold connections | One owner, the rest hand over | D-18 |
| A network without WebSockets | Jazz 2: an HTTP-stream fallback | The same | D-21 |
| Server and client plugins for sign-in | better-auth: one line on each side | `betterAuthAdapter`, `syncmeshClient` | 5.4, 1 |
| Live reads in React | Six of fourteen: `useQuery` returning `{ data, isPending, error }` | The same, plus `answered` | D-12 |
| Reacting to rows on the server | Kyber: watch any query and get what changed | `server.watch(table, fn)` | D-16 |
| A public HTTP face | oRPC, tRPC's OpenAPI add-on: a route as metadata on a procedure | `.http({ method, path })`, optional | D-5 |

What syncmesh has that none of them puts together: writes that work offline **and** are judged
by the server, on devices that also sync with each other, with the rules running the same on
every device. Zero, Convex and Supabase have no offline writes. Electric and PowerSync leave
the write path to the developer. Ditto's rules are not in the schema. Jazz 2 has no Postgres.

What not to take: a code generator after every schema change (Jazz 2); a separate sync service
(Zero, Electric, PowerSync); rules in a second, untyped language (InstantDB, Firestore,
PowerSync); open by default (Electric, InstantDB, Triplit); JWT and JWKS plumbing (PowerSync,
Convex, Triplit); a browser copy that lives in memory (Ditto).

Kyber itself is not a part to adopt. The earlier study stands: it is live query results on a
trusted server connection, with no client, no offline and no log.

---

## 11 · Scenarios

Every scenario the plan and research files record, against the proposed API. **Covered**: the
surface in section 5 expresses it. **Needs En**: it depends on that change in section 6.
Nothing is left without a design.

| Scenario | How it is written | Verdict |
| --- | --- | --- |
| Notes across one person's phone and laptop | Tables in `personal`; drafts in `deviceOnly` | Covered |
| "No notes" versus "the server has not answered" | `answered` on every read | Covered |
| Dental practice: staff with fixed roles, offline receptionists | `partition("practice", { roles: ranked(…) })` | Covered |
| Switching practice | The auth library's switch; one client holds both, and every read follows | Needs E3 |
| Shared catalogues every practice reads | A table in `everyone`, written by `server.api` | Covered |
| Roles that are data, with a per-module permission table | Abilities derived from the schema, roles as rows (`plan/api-redesign-rules.md`) | Covered for writes; for reads see H7 |
| Removing a member purges their rows | `server.access.refresh(userId)` | Needs E6 |
| A report visible only once signed | `visibility: "server"` on the table, so the server sends a report only once it is signed. A plain `read` rule would hide it from queries and still put it on the phone (section 14, H7) | Needs E1 |
| A video-consult token valid in a time window | `visibility: "server"`; the server decides per device | Needs E1 |
| A patient in several clinics | One user, a membership per clinic | Needs E3 |
| Onboarding a phone over Bluetooth with no internet | `access.requests` / `approve`, or `invite` / `accept`, with `nearby: true` | Needs E14, E15 |
| An organization whose key is on the owner's phone | `access.create`; `addOwner`; `restore` | Needs E15 |
| A crew sharing one tablet set, no accounts | `access: sharedKey(secret)` | Needs E15 |
| The same person on a second device, no server | `access.linkDevice()` | Needs E15 |
| A workspace inside an organization that outsiders must not hold | `partition("workspace", { within: organization })` | Needs E16 |
| A workspace that only organises an organization's rows | A `workspaceId` column and a rule over `user.workspaces` | Covered |
| An organization admin makes a workspace offline | The inherited role covers it; the id is made on the device | Needs E16 |
| Company workspace with teams, projects and private messages | Teams and projects as partitions `within` the workspace; one connection; `sealed: true` for messages | Needs E16 |
| An inbox of millions of rows in a browser tab | `window: true`; `useQuery` pages it | Needs E1 |
| Leaving a project drops its rows | Withdrawal narrows the device | Needs E6 |
| A Rust desktop app with document columns | The Rust peer; unchanged | Covered, outside this API |
| Collaborative prose | `merge: { content: loro() }`, `useDocument` | Needs E7 in a browser |
| A gapless human number (`ENG-42`) | `server.watch(issues, …)` fills it | Needs E9 |
| Reserving a unique name from a dead zone | A request row; `server.watch` answers it | Needs E9 |
| A phone with no internet using a neighbour's connection | `nearby: true`; `.server()` calls route through | Needs E14 |
| Ward rounds with a per-row delivery state | `sync: writeStatus(observations)` selected by the query | Needs E1 for `accepted` |
| "Do not drive off until the depot has this" | `await write.heldBy(depot, { within })` | Covered |
| "Am I the only one holding this?" before sign-out | `client.writes.unsent()`; `client.auth.signOut()` refuses | Covered |
| A phone in a drawer for weeks | Unchanged engine behaviour | Covered |
| A returning device after others compacted | `client.recovery` | Covered |
| A stolen phone | `server.access.revoke(userId, { device })` | Needs E6 and H9 |
| A device with a fast clock | Unchanged | Covered |
| "A tech holds at most one job"; "closing a job charges the card" | A `.server()` procedure | Needs E11 |
| Highest bid wins | `merge: { amount: "max" }` | Covered |
| Photos over Bluetooth | `client.files.put`; slow, as today | Needs E14 |
| Cursors and typing indicators | `client.presence`, `usePresence` | Needs E7 in a browser |
| Several browser tabs | One worker, started by the client | Needs E8 |
| An existing Postgres table as a read-only source | Change capture; unchanged, under `syncmesh/advanced` | Covered |
| A cron job writing a synced table | `server.api.x(…)`; a raw SQL write is refused | Covered |
| A webhook writing for a member | `server.as(user).x(…)` | Needs E2 |
| A third party calling the API | `.http(…)` on what it may call; the document at `/api/openapi.json` | Covered |
| A breaking change to the public API while old callers remain | `versions: [1, 2]`; `since: 2` on the new route, `until: 1` on the old | Covered |
| An old app build calling the server after a change | The old `.server()` procedure stays by name; events are additive | Covered |
| One Elysia server, one port | `.use(syncmesh(server))` | Covered |
| Several server processes | `address` | Needs E12 |
| A Durable Object or Rivet actor | `syncmesh/cloudflare`; or `createRelay` for a forwarder | Needs E1, then D-22 |
| Logs and traces to a collector | `log: otelLog(tracer)` | Covered |
| A proxy that strips WebSocket upgrades | The client falls back to an HTTP stream | Needs E13 |
| A person in two organizations with different roles | `user.role` per partition | Needs E3 |
| A schema change with old devices in the field | Additive only; unchanged | Covered |

---

## 12 · What does not change

The behaviour the engine guarantees stays as it is. The digest lists 64 such rules; these are
the ones an API change could have broken and does not.

- A device's write is a signed event, judged by every receiver against its access and the
  schema's rules.
- The schema's `allow` block is the only permission model. No procedure-level role check.
- Receivers never run app code. A handler runs once, where the write is made.
- A write is true when the device commits it. Nothing waits on the server unless the app asks,
  and then for a bounded time.
- A server-only call fails at once when offline. Nothing is queued by the engine.
- One write is one event in one partition.
- A render never causes a write.
- A device write is never turned into a callback to the app's API.
- Ids are made on the device. A number for people is data the server fills in.
- Schema changes are additive.
- A correction is a new write with a reason, never a rollback.

Two rules change, and both are named above: what `synced` promises (E1), and that a
server-written event may name a user (E2).

---

## 13 · The build sequence

Complete: every change in section 6 and every proof it needs. Each step leaves the repo's
checks passing and `apps/notes` running on what is built so far.

| # | Step | Changes | Done when |
| --- | --- | --- | --- |
| 1 | The names that need no engine change | one package and its entry points; `client.api`; plain results; `query` / `mutation` with `.partition`, `.input`, `.output`, `.http`; `http.base` and versions; the rule handles; `.server()`; typed errors (E10, E11) | `apps/notes` runs on the new names; no path in a procedure a device calls |
| 2 | The table as declared | E4, E5 | `apps/notes` has a plain `pgTable` with a foreign key; a table with `author_id` syncs |
| 3 | `auth` as one option | E6; `devAuth()`; `betterAuthAdapter`; `syncmeshClient` | removing a member in better-auth ends that device's access within seconds, in a test |
| 4 | The client owns the browser | E7, E8; `syncmesh/vite` | `apps/notes` has no worker file; presence and a file work in a real browser |
| 5 | One copy on the server | E1 | the server writes no file; an event and its row commit together; the chaos harness converges |
| 6 | The wire additions | E2, E3, E16 | new conformance vectors; the Rust peer reads them; the `server` role is gone from `apps/notes`; an app with workspaces inside organizations syncs each workspace on its own |
| 7 | More than one process | E12 | a drill: two processes, kill the owner mid-write, nothing lost, devices resume |
| 8 | A network without WebSockets | E13 | the browser test passes behind a proxy that strips upgrades |
| 9 | `server.watch` and the other hosts | E9; Hono, Next, Node, Bun mounts | the issue-numbering job in `apps/issues` runs across workspaces |
| 10 | Phones | `syncmesh/expo`; E14 | `apps/issues-native` on the new client; two real phones exchange a write over Bluetooth with the network off |
| 11 | No server | E15 | two phones with a shared key; an owner invites, removes, and is restored from its backup words |
| 12 | The edge host | D-22 | the notes server runs in a Durable Object |
| 13 | The other apps, and the old surface deleted | `apps/issues`, `rounds-web`; `bun create syncmesh` | no export from the old packages remains |

Steps 1 to 4 need no decision record beyond this file. Steps 5, 6, 7 and 11 each need one,
because each changes a promise or the wire.

---

## 14 · Review: the holes, and what closes each

Asked "is this a good API, are there holes": two independent reviewers were given the proposal
and told to break it, and a second simulation played out what happens to people using an app
built on it.

| Source | What it did | Where |
| --- | --- | --- |
| Reviewer A | Checked every engine change and promise against the source, file by file | `review-feasibility.md` |
| Reviewer B | Wrote six applications on paper against the API, then a security and an operations pass | `review-apps.md` |
| Second simulation | Thirteen experiments, 300 redraws of every assumption each | `plan/tool/api-scenarios.ts`, output in `api-scenarios.out.md` |

The two reviews are in `~/Developer/outputs/syncmesh-api-rethink/`. Neither reviewer ran
anything; their findings are from reading code and documentation. I have not re-verified each
line they cite.

### The verdict

The surface is sound and the plan under it was not. Nobody found a reason to undo one package,
the Drizzle table as the schema, one `auth` option, plain procedures with an optional `.http`
line, or a write that reports what happened to it. What they found is that several things I
wrote as settled were wrong about the engine, unsafe, or missing.

| | Count |
| --- | --- |
| Faults that block part of the engine plan as first written | 4 (H1, H2, H3, H5) |
| Holes that change a decision | 8 (H4, H6, H7, H8, H9, H10, H11, H12) |
| Gaps: things an ordinary app needs that the proposal did not say | 18 |
| Of all of these, in something I proposed in the last few turns | 5 (H4, H7 in part, H11, H13, H14) |

### Faults that block part of the plan

| # | Hole | Found by | Fix |
| --- | --- | --- | --- |
| **H1** | **One server engine on the device-to-device protocol leaks tenants and does not scale.** On connect that protocol sends every access record and every author's position; a server speaking it to all devices would send each organization's device keys to every other. It has no frames for files, pages, a per-write answer or a reason, no presence forwarding, no limits, and the server's log would never be trimmed | Reviewer A | E1 corrected (section 6): keep the room's connection code and wire, give the room no log, read the server's log by partition, acknowledge after the engine has judged |
| **H2** | **One refused write stops every later write from that device reading `accepted`.** A refused event holds the server's position for its author below it for good. The server's memory of refused writes is 128 entries shared by all organizations; the simulation fills it in about four hours (0.02 to 2.3 days) | Reviewer A; simulation 10 | A durable record on the server of each refused write, which lets its position pass; an answer per write on the wire; D-13 corrected |
| **H3** | **A synced table cannot carry the database constraints I showed.** A cascade into a synced table is refused by the guard, or goes unseen by every device. A unique index, a check, a `NOT NULL` added later, or a child arriving before its parent fails the server's whole step as a storage error, not as a refusal, and the write is offered again for ever. Two people taking "the next number" offline collide on almost every working day in the simulation | Both reviewers; simulation 9 | The table below. The server refuses at start, by name, a synced table that carries anything else |
| **H5** | **The owner lock does not stop an old owner writing.** It is held by one connection; the engine writes through others. Two owners can number the same event. Opening from the database loads every organization's rows into memory | Reviewer A | D-18 corrected: an owner number checked inside every write; state loaded on demand |

**What a synced table may carry** (closes H3):

| In the `pgTable` | On a synced table | Instead |
| --- | --- | --- |
| A primary key made on the device (text, uuid) | Yes | |
| A serial or identity key, a composite key | No | A random id; a number for people filled by `server.watch` |
| A foreign key to a table that is not synced, no cascade | Yes | |
| Any cascade, or a foreign key between two synced tables | No | Deleting a partition: `server.erase({ partition })` (section 15.5). Rows that belong with another row: `follows`, declared in the schema, which a delete, an erasure and a move all obey (15.5) |
| A unique index beyond the key | No | A `.server()` procedure that reserves the value, or `server.watch` assigning it |
| `NOT NULL` | Only on columns present since the first release | A later column is nullable; a `check` rule in the schema says what must hold |
| A check constraint, an enum, a length limit | No | A `check` rule in the schema, judged on every device (`plan/api-redesign-rules.md`) |
| A database default (`defaultNow()`, `gen_random_uuid()`) | No | The handler sets the value; `at` in a rule is the write's own time |
| Arrays, `numeric`, generated columns, 64-bit integers | No, today | Listed in E5 as work, not as given |

This table is about tables devices write. A table that says `writes: "server"` has one writer,
and may keep its unique indexes, checks, defaults and foreign keys (section 15.6).

### Holes that change a decision

| # | Hole | Found by | Fix |
| --- | --- | --- | --- |
| **H4** | **The signing key in the database** travels with every dump; no rotation was designed. A staging server restored from production signs as production, and its phones advertise the same radio identity | Reviewer B; simulation 7 | D-10 corrected |
| **H6** | **Only the process that runs sync can write.** A cron job, an import, a queue worker and a serverless webhook either refuse to start or take over sync and exit (about 8 times a month) | Reviewer B; simulation 11 | D-18 corrected: `connectServer({ url, token })` |
| **H7** | **A `read` rule over a row is not access control, and reads like one.** Sync is per partition, so `read: eq(row.patientId, user.id)` hides other patients from queries and still puts every patient's records on every patient's phone. The same for `fields`. Three scenarios I marked "Covered" were not | Reviewer B | A `read` or `fields` rule that mentions `row` is a type error unless the table says how it is enforced: `visibility: "server"` (the server decides what each device is sent, and the table never travels device to device), or `hides: "queries"`, which states in the code that the rows are on the device. Scenarios corrected |
| **H8** | **A row cannot move between partitions**, and with authorship rules a device cannot re-insert other people's rows at all | Reviewer B | D-25 corrected: a server-side move |
| **H9** | **Removal does not fully remove.** Setting a phone's clock back stamps writes before a removal. Renewal ahead of time is carried by other phones and needs no live session, so "sign out everywhere" after a theft does not stop it. Revocation is per user, not per device. The adapter cannot listen to better-auth with `auth.ts` left "plain": its member hooks are options given when `betterAuth()` is built | Reviewer B | Access is bound to a device and to the session that enrolled it, and is re-issued ahead of time only while that session lives. `revoke(userId, { device })`. A write stamped before a withdrawal but first seen after it stands only if another device signed for it earlier. `auth.ts` gains one line: `plugins: [organization(), syncmesh()]` |
| **H10** | **An event naming its user is not one additive field** | Reviewer A; simulation 4 | D-11 corrected |
| **H11** | **The active organization on the sign-in session** is shared by every tab; a call that omits the id is never a type error; switching fails offline | Both reviewers; simulation 1 | D-4 corrected: per tab, on the device; `active: "explicit"` |
| **H12** | **A device holds every partition its access covers.** An admin holds everything | Reviewer B; simulation 5 | D-25 corrected: on-demand holding |

### Gaps

Things an ordinary app needs on day one that the proposal did not say. Each has a line here;
the ones marked * need their own design before they are built.

| # | Gap | Fix |
| --- | --- | --- |
| H13 | The first example let an author rewrite a note's author | Corrected in section 1. A column compared with `user` in an insert rule is locked on update unless the rule says otherwise, which is the form you approved before ("reading `old.x` locks the column") |
| H14 | `access` was one hour in places and seven days in others; with one hour, on the engine as it was this morning, a field worker could not write for about 91% of their offline time | Seven days, said once (5.4), and lapsed access never blocks a device's own write (rules document, O1). Simulation 2 |
| H15 | A `.server()` body was handed the whole database; a procedure in no partition let in a caller with no user | Corrected in 5.3 |
| H16 | A refused day of offline work: with `update: eq(row.assigneeId, user.id)` and a dispatcher reassigning, about 3% of updates are refused and a technician loses something on about 44% of working days | `client.writes.refused()` keeps the write, its rows and its input until dismissed or re-submitted. The rules guide says that a write rule over a column someone else can change makes offline work refusable, and shows the insert-only form. Simulation 8 |
| H17 | Names, avatars, organization and workspace names live in better-auth's tables, which a device does not have | The adapter exposes them as read-only synced tables, one line each in the schema |
| H18 | better-auth has two levels and no guest; a third level, or memberships kept in the app's tables, could not use the adapter | `betterAuthAdapter(auth, { organization, team, memberships })`, where `memberships` adds to what better-auth says |
| H19 | `.http` routes: a write on `GET`, cross-site requests on a cookie, a partner key that is not a person, a list with no page size | A mutation refuses `GET`. A cookie-authenticated route checks the origin. `auth.user` may return a service identity with its own memberships. A query's `.http` line takes `limit` and gives a cursor. The request id header is named |
| H20 * | Files had no partition, owner, stream, status or delete | Designed in 15.4. The rule first written here, "readable by whoever may read a row that names it", was wrong: D44 rejected it, and 15.4 keeps D44 |
| H21 * | Erasure on request has no design: the events hold the data, devices hold the events, files are named by hash | Designed in 15.5 |
| H22 | Reads cannot be audited: a read runs on the device | Said plainly in section 12. A hook on `window` tables and `.server()` queries, and the delivery record (device, partition, when) as a table |
| H23 * | Rows that existed before syncmesh, and bulk import | Designed in 15.6: adopted at start with no call; `server.import(table, rows)` |
| H24 | Sign-out, and the next person on the same browser | One store per user per device, closed and kept at sign-out while it holds unsent writes; one sign-out path, through the auth library; `deviceOnly` is per user |
| H25 | Browsers: private windows have no private file system; Safari clears storage after seven days away (about 14% of Safari visits find the copy gone, 0.6 to 9 per 1,000 lose unsent writes); after a deploy about 30% of people have two builds open on one device; a module-level `createClient` runs on the server under Next.js | A store kept in memory as a named fallback, online only. `client.status` gains a storage line (`persistent`, `best-effort`, `unavailable`) and a call to ask for persistence. An old tab yields to a new build and says so. `createClient` does nothing outside a browser or a phone. Simulations 12, 13 |
| H26 * | Nested partitions: about twenty places match a partition by exact text, in TypeScript and Rust; a sealed workspace cannot be covered by "every workspace within"; the access format has to change version so old builds set its author's writes aside | Designed in 15.8. The count is 80 places, of which 35 change |
| H27 | One handler runs on SQLite on a device and on Postgres for an HTTP caller: `LIKE`, ordering and dates differ | The `db` type allows only what behaves the same on both, and `syncmesh/testing` runs every procedure on both |
| H28 | The server's answer about a write reaches only its author, directly; nothing carries it through another phone, and other people's rows have no status | The answer travels like access does, through whoever is near. Until then `heldBy` is honest about what it knows |
| H29 | Migrations: nothing stops a rename or a type change; the guard is installed at start, which needs rights many production roles lack; a phone three months out of date just stops seeing new writes | `syncmesh generate` compares with the last released schema and refuses what is not additive. The guard's SQL is written as a migration file. The status gains `update-needed` |
| H30 * | Restoring the server from a backup: devices are ahead of it | Designed in 15.2 |

### What the second simulation measured

Thirteen experiments. Each row is the median world, with the 5th to 95th percentile.

| # | Question | Result | Changes |
| --- | --- | --- | --- |
| 1 | Writes that land in the wrong organization, active organization shared by all tabs | 28 per 10,000 (7 to 83); 15% of people in two organizations hit monthly (9% to 25%). Per tab: 0 | D-4 |
| 2 | Offline time during which a field app cannot write, if lapsed access blocks writing | 1 hour: 91%. 1 day: 24%. 7 days: 1.4%. Removal of an online device takes seconds at any lifetime | H14 |
| 3 | Seconds a day with no server answering sync, across deploys and crashes | One owner and a standby: 63 (21 to 107). A single process: 157 (52 to 265) | Supports D-18 |
| 4 | Old builds in the first 60 days after a new kind of event | 8% of device-days (5% to 14%); 95% updated after 27 days (10 to 83); 2.5% never | D-11 |
| 5 | An admin's device holding every workspace | Over 1 GB: 3.6% (0.2% to 16%). Holding only opened ones: 0.2% | D-25 |
| 6 | The server's answer to a write within 10 seconds | 77% (59% to 92%). Never within a minute: 20% (4% to 37%) | Supports the bounded wait in D-13 |
| 7 | Settings that ship by mistake | `devAuth()` guarded by environment: 1.7% of projects. A dump carrying the key: 57% of teams a year | D-17, D-10 |
| 8 | Offline updates refused because the row changed meanwhile | 3.2% of updates; something lost on 44% of working days (15% to 75%) | H16 |
| 9 | A unique index with numbers taken on the device | A collision on nearly every working day (14% to 100%) | H3 |
| 10 | The server's memory of refused writes | Full after 0.18 days (0.02 to 2.3) | H2 |
| 11 | A short job taking over sync | 8 times a month (1 to 36) | H6 |
| 12 | Safari clearing storage after seven days away | 14% of Safari visits (3% to 25%) | H25 |
| 13 | Two builds open on one device after a deploy | 30% of people on a given day (18% to 47%) | H25 |

These are models with my own ranges for every parameter. A wide range in the result means the
answer depends on those guesses; experiment 9 is the clearest case.

### What is still not designed

When this section was written, H20 (files), H21 (erasure), H23 (import and adoption), H26 (the
full cost of nested partitions), H30 (restore from backup), key rotation inside D-10, and the
move primitive in D-25 each had a direction and no design, and the corrected E1 had a shape and
had not been tried. Section 15 designs all eight. What is open after that is listed in 15.13.
None of it is built.

### What the other conversation changed

`plan/api-redesign-rules.md` (rules, abilities, offline) was written in a side conversation on
the same day, and it edited the engine and this document while this review ran. Three of its
conclusions are relied on above: lapsed access never blocks a device's own write (O1), a refused
write is taken back out by a correction from the key holder (R-9), and the rule language has
`check`, `row` and `next`. Reviewer A notes that R-8(b), "apply it and take it back out later",
is provisional data and a rollback, which section 12 here says the engine does not have. That
is a contradiction between the two documents that you need to settle, not me.

---

## 15 · The areas that had no design

Section 14 ended with eight things that had a direction and no design: one copy on the server
(the corrected E1), restore from a backup (H30), replacing the signing key (D-10), files (H20),
erasure (H21), rows that already exist and bulk import (H23), moving a row to another partition
(H8) and the full cost of partitions inside partitions (H26). This section designs each.

**Status.** A design for sign-off, in its second version. Nothing here is built and no sample
is compiled. The first version was given to two reviewers who were told to break it. They found
four faults that broke a design as written and 34 that change a decision. This is the corrected
text; section 15.13 says what they found and what changed, and what is still open after it.

| Input | What it is | Where |
| --- | --- | --- |
| Four fact sheets | How the engine does each of these today, with file and line for every statement, by four readers told to report and not to design | `facts-files.md`, `facts-log-erasure-restore.md`, `facts-keys-partitions.md`, `facts-server-writes-rooms.md` |
| Ten more experiments | Numbers 14 to 23, appended to the second simulation | `plan/tool/api-scenarios.ts`, section 15.9 |
| Two reviews of the first version | One against the source, file by file. One that wrote six applications and five operator runs against it on paper | `review-designs-feasibility.md`, `review-designs-scenarios.md` |

The fact sheets and reviews are in `~/Developer/outputs/syncmesh-api-rethink/`. None of the
readers ran anything. I checked a handful of statements myself and the first reviewer checked
ten more against the source; the four statements the first version marked "not verified" were
confirmed by that reviewer.

**Choices here that touch something already decided or built.** Each is argued where it
appears and listed again in 15.10.

| Choice | Touches |
| --- | --- |
| Everything in this document ships as one protocol version | D-11's correction and experiment 4, which assumed old and new builds syncing together |
| "The server" is whoever holds a record saying so, not one key in every device's config | `trust.authority` |
| A kept row gains two things it does not have today: an erased state that nothing can undo, and a stamped placement | the record format; "a row's partition is fixed by its first write" |
| Erasure removes events from every log, a device's own included | the append-only log; D45 |
| A row may be declared to follow another row | section 14's rule that two synced tables have no foreign key between them |
| The server serves rows as they stand to a new device, and stops forwarding writes it refuses | D43 |
| Overwriting a file column lets the old file go | D30's addendum |
| A device is sent records before the door between two devices decides | the admission door as built |

### 15.0 Four things the designs share

**1. One protocol version.** Your brief was a new thing with no backward compatibility. Several
designs below change what travels between devices: the kept row, access, the answer to a write.
The first version tried to let old builds keep syncing beside new ones, and each attempt cost a
second format or a divergence (experiment 22: a new access format for everyone leaves old
builds seeing nothing new on 16% of device-days in the first 60).

**Pick:** everything in this document is one protocol version, and a device on an older one is
told `update-needed` when it connects. There is no fleet in the field on the new API to break.
After the first release the rule for any later change is the engine's existing one: a build
that does not know a thing sets it aside and never judges it by older rules.

**2. Records before the door.** Two devices that meet exchange access records first. But that
exchange happens only after the admission door has let the connection in, and the door refuses
a device this one holds no live record for (`transport/src/gate.ts:102-129`,
`transport/src/bridge.ts:339`). So a phone that was away for ten days, with a seven-day
lifetime, refuses the colleague who is carrying its renewal. A crew cut off for longer than the
lifetime close their doors on each other. The code names the missing piece: a corridor called
`requesting` that "nothing sets yet".

This breaks more than this section. `plan/api-redesign-rules.md` section 11 says a renewal
"carried" by a neighbour works today; it does while the records are live, and not after.

**The design:** before the door decides, the two devices exchange a small, size-limited set of
signed things: key records (15.3), the server's own records, notices from the key holder, and
for each device its key, a signature, and a salted tag per partition it is in. The tags let two
devices learn whether they share a partition and nothing else. The door lets in a device that
shares one, and only then are full access records exchanged and checked; a device whose record
does not verify is dropped. Devices that share no partition exchange nothing more, and neither
has learned who the other is or which organizations it works for. An earlier version of this
paragraph sent the whole access record first, which carries the user's id, their vouched fields
and every partition they are in.

**3. A blank.** An event id that a device will never hold, with the key holder's signed reason:
`refused` or `erased`. A blank counts as held, so a position passes it. Whoever holds a blank
hands it over in place of the event, and a device that does hold the event removes it.

- Whenever the key holder blanks an event it also sends the rows that event touched, as they
  now stand with their stamps, merged by the engine's existing repair
  (`engine/src/digest.ts:124-134`). So a device that had applied the event and a device that
  never saw it end with the same rows.
- A blank for a refused write is kept as long as history is (30 days, 15.1) and then goes with
  it. Only the keys of erased rows stay for good (15.5).
- The server's answer to a write, and a blank, are signed, so another phone can carry them to
  an author who has no path to the server (H28).

**4. The server's key.** Today the server signs with one fixed key and numbers its writes "last
number in my log, plus one". An event is identified by its author's key and that number, and
nothing compares the bytes of two events with the same id: the first copy a device sees wins,
silently (`engine/src/admit.ts:153`, `relay/src/ingest.ts:55-57`). A server whose database went
back to a backup hands out numbers that are already taken.

| Option | For | Against |
| --- | --- | --- |
| (a) One key; the start refuses to number when it can tell the database was restored | No new concept | It cannot always tell. Experiment 14: 12% of restores still fork (3% to 26%) |
| (b) A new key at every start | Nothing to detect | An author per start for ever. Devices cannot drop one, because a device that was away brings it back. Experiment 15: 427 server keys per organization after two years (49 to 1,370), 17 KB exchanged at every meeting, plus a record for each |
| (c) **A new key whenever the last run did not end cleanly** | A new author only after a crash, a failover or a restore: a few a year | Rests on a clean stop being recognisable, below |

**Pick: (c).** Experiment 14: with one key numbered from the log, 91% of restores fork (29% to
99%), with a median of 10 events sharing an id with a lost one.

How it works:

- Each of the server's keys is derived from the secret (15.3) and a random value made for that
  key and kept in the database. So no private key is stored, neither a leaked secret nor a
  leaked database alone gives one, and a database that goes back to a backup cannot give the
  same key twice: the next start makes a new random value. An earlier version used a counter
  in the database, which a restore turns back to a number already used. With a key service
  holding the signing key, a server key is made at random and kept in the database wrapped to
  that service.
- The server tells its own keys from others by a tag in each key's record, computed from the
  secret. That survives a restore, which the database's list of keys does not.
- A run numbers its writes from a counter in memory. It never reads the number back from the
  database, so a database that goes back under a running process (a failover to a replica that
  is behind) cannot make it reuse one.
- A clean stop writes a seal: this key ended at this number, at this time.
- A start that finds a seal less than a minute old continues under the same key. Any other
  start takes the next key. A crash, a restore and a failover all look the same and all get a
  new key.
- What is left: a backup taken while the server was cleanly stopped, restored, and started
  again all within that minute. The second line of defence is what exists today: a device that
  shows the server one of its own writes it does not have raises the number past it
  (`engine/src/own-position.ts`).
- Each key has a record, signed by the signing key, that says "this is the server". It names no
  partitions, so the same record goes to every device, and it is renewed while the server runs.
  "Is this author the server" becomes one function over the records a device holds, used at the
  roughly twelve places in TypeScript and five in Rust that compare with one configured key
  today (corrections, reserved tables, the read gate, withdrawal notices).
- The counter that says who owns sync (D-18) is replaced by a random id per run, compared for
  equality inside every write, so a process left running across a restore cannot pass the
  check.

An owner's phone (5.9) is a device and keeps one key, as every device does today. Restoring it
from its words makes a new key. Restoring it from a phone backup reuses numbers; that is today's
exposure for every device, and it is not closed here.

### 15.1 One copy on the server (E1)

**Today** (`facts-server-writes-rooms.md`, sections 9 to 13):

| Fact | Where |
| --- | --- |
| Every device event is stored twice and its signature checked twice: in the room's SQLite file and in Postgres | `relay/src/ingest.ts:45-63`, `engine/src/writes.ts:307-333` |
| The room acknowledges after its own append, before the server's engine has seen the event | `relay/src/ingest.ts:139-178` |
| The room checks signatures only. It stores and forwards writes the server will refuse | `relay/src/connection.ts:287-288` |
| A room reads its whole log into memory at open and filters by partition afterwards | `relay/src/room.ts:220-254`, `relay/src/catchup.ts:148-153` |
| An author's numbers run across every partition. A device gets past the ones it was not sent only because the room states how far the author's whole run goes | `relay/src/catchup.ts:9-45`, `relay/src/passover.ts:49-80` |
| `syncmesh.events` has no index on the partition and no arrival order; the kept rows have no partition column at all | `storage/src/dialect-postgres.ts:113-132` |
| The server stores its own events with no signature and signs them as they leave | `storage/src/event-store.ts:22-38` |
| A refused event is kept in memory only, 128 per reason for all organizations, and its author's position stops below it | `engine/src/quarantine.ts:154-216`, `engine/src/admit.ts:131-134` |
| A refused update whose row has not arrived is left alone on purpose, and judged again when the row arrives | `client/src/refusal-corrections.ts:23-34` |
| The engine loads every row of every organization at open | `engine/src/boot.ts:151-201` |
| A room serves history only. A new device replays every event since the start | `relay/src/catchup.ts:91-179`, D43 |

**The design.** The room stays: its sockets, seats, limits, paging, presence and fan-out are
the part that works. It loses its log.

| # | Part | What changes |
| --- | --- | --- |
| 1 | The log | `syncmesh.events` gains `room` (the top-level partition the event is in), an `arrival` number, and a signature on the server's own events, written when the event is. The kept rows gain a partition column. Both are indexed |
| 2 | The room's store | The six calls a room makes (`all`, `compactedBelow`, `has`, `append`, `allSince`, `compactBelow`) are answered from that table. `append` hands the event to the server's engine |
| 3 | How far an author's run goes | The server keeps, per author, how far it holds that author's whole run across all rooms, counting accepted events and blanks. A room's catch-up sends the events of that room and states the author's run up to that point, or up to just below the first event in this room that is still waiting (part 5). A write waiting in another organization does not hold this one back |
| 4 | The answer | A batch of arriving events is judged, stored and folded in one database transaction. After the commit each event gets a signed answer: `accepted`, `refused` with the reason, or `waiting` with what it waits for. Only then is an accepted event sent on. A refused one is not |
| 5 | Refused and waiting writes | A write refused for good becomes a blank. A write is `waiting`, kept in the database and judged again when what it waits for arrives, in four cases: its author's access has not arrived; it names a table this build does not know; the row it reads has not arrived; or an event it says its permission came from has not arrived (D53). Each organization has a budget, 10,000 events or 64 MiB, shared out per device; over it, the oldest is answered "send again later" and dropped |
| 6 | State on demand | The server folds a batch against only the rows that batch touches, fetched in one query, and writes back what changed. The first reviewer checked this against how the rules read state and found it sound: a rule reads the row being written, and the rest is read by key |
| 7 | Rows for a new device | A device with nothing, or one behind the trim floor, is sent the rows as they stand, then the events after them. The server signs one statement per partition over those rows, made once for each trim floor and reused. Rows of a table whose visibility the server decides (H7) are sent outside that statement and are never handed on by a device |
| 8 | Trimming | The server keeps 30 days of history (`retention.history`). Below that the rows are the record |
| 9 | Turns | One process writes the log, one transaction at a time. It takes organizations in turn, and bulk work (15.6) goes last, so one organization's import does not starve another's edits |

What follows from it:

- `accepted` means the server's engine judged the write and Postgres committed it.
- An `arrival` number is in commit order because one process writes the log. `server.watch`
  keeps its place by it.
- An event in no partition (a table everyone holds) is served to every organization. The place
  marker that change capture writes moves out of the event log into a table of its own, so a
  write by another service in one organization does not send an event to every device of every
  other.
- The "clear the tables and fold again" repair for a damaged state store
  (`storage/src/projection.ts:153-156`) is removed on the server. Below the trim floor there is
  nothing to fold again from, and for rows that were adopted (15.6) it would delete them. A
  damaged store is restored from a backup (15.2).
- How many writes a second one process takes is not known. The repo's figure of 1,000 to 2,000
  rows a second was measured on PGlite inside the test process with everything in memory
  (`bench/README.md:130-134`), not on a Postgres server and not with this fold.

Experiment 23, a new device's first sync of one organization: every event since the start takes
180 seconds in the median world (59 to 754) and over a minute for 78% of organizations; rows as
they stand take 15 seconds (5 to 73) and over a minute for 18%. The install rate in that model
is my estimate.

**The trial.** E1 "has not been tried" stays true until these pass.

| # | Trial | Passes when |
| --- | --- | --- |
| T1 | The room's six store calls answered from Postgres | the relay package's existing tests and the chaos harness pass with no room file on disk |
| T2 | Answer after judgement | a write reads `accepted` only after its row is in the app's table; a refused write reads `refused`, and the same device's next write reads `accepted`; an edit that arrives before its row's insert is `waiting` and then `accepted` |
| T3 | Two organizations on one server | no frame sent to a device of one names a device or an event of the other; a person in both, with one write `waiting` in one, does not stall the other |
| T4 | A server with a million rows | memory after start does not grow with the row count |
| T5 | Throughput | the events a second one process accepts on a Postgres server, with 1 and with 100 organizations writing |
| T6 | A process killed mid-batch | no write that read `accepted` is missing after restart; devices send the rest again |

### 15.2 Restoring the server from a backup (H30)

**Today.** The server numbers from its log, so a restore reuses numbers (15.0). No test
restores a server from an older copy.

**The hard fact.** After a restore the server does not know what it has lost. Devices know, and
bring it back. But the server cannot wait for devices it cannot see: an organization whose
phones are all closed gives it no sign. So bringing data back can be automatic, and stopping
the server from acting on yesterday's truth in the meantime cannot. That part needs the
operator to say that a restore happened.

**The design.**

1. **A restore is declared.** After restoring the database and before starting the server:

   ```sh
   bunx syncmesh restored --backup-time 2026-12-18T02:00Z
   ```

   The server also declares one itself when it can see that the database's identity changed (a
   new cluster, a new timeline), taking the newest stamp in the log as the backup's time. A
   restore into the same database is not visible to it.
2. **No number is reused** (15.0). The restored server starts under a new key, and its lost
   writes come back as another author's.
3. **Devices bring back what they hold.** Every device that holds a signed event the server
   lacks sends it, whoever wrote it. This is ordinary sync and exists today
   (`relay/src/outstanding.ts:18-43`). A device keeps a signed event for seven days after the
   server accepted it (`retention.recoverable`). No clock on the device decides that: the server
   states, signed, how far each author's run stood seven days ago, and a device drops what is
   below it. Experiment 16: dropped as soon as the server has
   it, nothing comes back; kept one day, 91% is back within a day and 7% never (1% to 42%); kept
   seven days, 99% and 0.1%.
4. **Each organization recovers on its own, and the server listens first.** While an
   organization is recovering the server takes everything its devices send and sends them
   nothing new. It issues and renews no access there. `server.watch` does not run there. Calls
   through `.http` and `.server()` are answered `recovering`, to be tried again, unless the
   procedure says `duringRecovery: "serve"`.
5. **An organization is released** when every device that was active in the seven days before
   the backup has come back, or 24 hours after the restore, or when the operator says so.
   Then the server sends again, watchers run, and access is issued.
6. **Before the first device is served**, the server applies every erasure it can find outside
   the database (15.5), and moves every key sequence of a synced table forward by a million, so
   a row made after the restore does not take the key of a row that is about to come back.
7. **A write that read `accepted` reads `not-reached` again** on its device until the server
   has it back. It is sent again without the app doing anything. It can be refused the second
   time if what allowed it was rolled back too.
8. **A removal that comes back wins.** If a returning removal names a user the sign-in tables
   list as a member again, the server writes the removal again, stamped now, so it also binds
   any access issued since, and lists the mismatch for the operator.
9. **An undeclared restore** is found per organization when the first device proves it, by
   showing the server its own signed answer for a write it no longer holds. From that proof on
   it is as above. What the server did before the proof is not prevented: a number handed out
   twice, a removed member served.

```
$ bunx syncmesh status
recovering  acme     412 writes back; 9 of 14 devices   releases when all are back, or 2026-12-20T14:00Z
recovering  globex   no device yet
mismatch    acme     ada@acme.test: removed after the backup, a member again in the sign-in tables
                     keep removed: bunx syncmesh resolve acme ada@acme.test --removed
conflict    acme     invoices 9001: a returning row has the key of one made since the restore

$ bunx syncmesh restored --release globex
```

**What a restore undoes, and what brings it back.**

| Rolled back | What brings it back | What cannot come back |
| --- | --- | --- |
| Writes by devices | Devices, as above | A write every holder has dropped |
| The server's own writes | Devices hold them signed, under the old key | One no device received |
| Access issued since the backup | Devices hand over every record they hold | |
| Members removed since | The removal is a signed write; devices bring it back | The sign-in library's own tables: they are the app's |
| Erasures since | From outside the database when files are in a bucket, and from any device that heard | One made with no bucket that no device heard. Every erasure is also in the log output with its id |
| Files kept in the database | A device that holds a file the server lacks sends it again | A file no device holds |
| Keys of sealed partitions made since | A member that holds one gives it back, wrapped to the server (15.8). The server makes no new key for that partition while it recovers, and numbers the next one so that it cannot be taken for a lost one | A key no device holds |
| The record of which calls have run (the idempotency table) | | Nothing: a caller that tries again runs the call again. Every handler is given the call's own id, which survives a retry, to pass to a payment provider as its idempotency key |
| Rows with a serial key or a unique value made since | The returning rows. A returning row whose key or unique value was taken since the restore is refused, blanked and listed as a conflict | |

**With no server in reach.** Devices keep working and exchanging. What they hold is what
repairs the server.

**What it does not do.** It does not bring back what only the server had. It does not stop a
`.server()` procedure repeating an effect outside the database unless that effect is keyed by
the call id. It is not safe unless declared.

### 15.3 Replacing the signing key (D-10)

**Today** (`facts-keys-partitions.md`, sections 1 to 7). A device believes one key, fixed when
the client is built (`client/src/options.ts:44-50`); `apps/notes` asks the server which key on
every open and keeps no record of the answer. A grant does not say which key signed it. The
relay already takes a list of keys; devices and the Rust peer take one. The threat model says
rotation does not exist (`plan/security/threat-model.md:456-458`).

**The keys.** The names are fixed here, because the first version used "root key" and "signing
key" for one thing.

| Key | Where it lives | What it signs | Replaced by |
| --- | --- | --- | --- |
| The **signing key** | The server's environment, in `SYNCMESH_SECRET` | Access records; the record for each of the server's keys | A record signed by the recovery key |
| The **recovery key** | Nowhere online. Printed once as 24 words when the secret is made | Only the replacement of a signing key | A record signed by itself |
| The **server's keys** | Derived from the secret and a counter (15.0) | The server's writes, its answers, its statements over rows | The next unclean start |
| The **unwrapping key** | Derived from the secret, the same across starts | Nothing. Members wrap sealed partitions' keys to it when they give them back to the server | With the signing key. After a theft the server starts a new key for every sealed partition, since the thief can open what was wrapped to the old one |
| The **deployment id** | In the secret | Nothing. It is signed into every access record and into the server's own record, and a device accepts neither from another deployment | `secret` and `detach` make a new one |
| The **mesh id** | In the secret, in the database, on every device | Nothing. It names the mesh for good. Radio identifiers are derived from it, which corrects E14 and 5.9 | Never |

In development none of this is asked for: a key is made at first start and kept in the
database, as D-10 has it.

```sh
bunx syncmesh secret            # makes SYNCMESH_SECRET, prints the 24 words once
bunx syncmesh secret rotate     # asks for the 24 words; prints the new SYNCMESH_SECRET
bunx syncmesh secret rotate --stolen --since 2026-12-01T09:00Z
bunx syncmesh token             # a token for a script: see below
```

- **Only the recovery key replaces a signing key.** The first version let a signing key name
  its own successor "when it is not stolen". A thief can do that too, and a device would follow
  whichever successor it heard first. Replacements are numbered; a device follows the highest
  number, and two with the same number are both refused and reported.
- **`SYNCMESH_SECRET` may hold two signing keys.** During a planned replacement the new value
  holds the new key first and the old one second. A process signs with the first and believes
  records signed by either. So two processes in a rolling deploy agree, and the old key is
  dropped when the overlap ends, one access lifetime later. This is D-10's "a set of keys with
  an overlap".
- **A script does not get the secret.** `connectServer({ url, token })`: a token made by
  `bunx syncmesh token`, kept hashed in the database, limited to what it names (import, erase,
  status) and revocable. This corrects H6 and D-18, which passed the secret itself.
- **A key service** keeps the private half: `secret: signer({ sign, publicKey, unwrap })`.
  `unwrap` is needed because members give sealed partitions' keys back wrapped to the server.

**What a device believes.** At its first enrolment a device records the mesh id, the recovery
key's public half and the signing keys in use. After that it changes them only on a record the
recovery key signed. Those records are kept by every device and exchanged before the door
(15.0), so a device that was away for a year can follow them from a neighbour. A grant gains
one field naming the key that signed it.

**Two cases.**

| Case | What the server does | What devices do |
| --- | --- | --- |
| **Planned, or lost** | Signs with the new key. What the old key signed stays good until the overlap ends | Nothing visible. Access is renewed under the new key as it comes due |
| **Stolen** | The old key is dropped at once, and with it everything it signed. Under the new key the server signs again: access for every device it has a record of enrolling; a record for each of its own past keys, which closes that key at its last number and carries a hash over everything it signed up to there, so nothing can be added under it afterwards; its statements over rows; the keys of sealed partitions. It then judges again every write accepted since `--since` against its own record of the access it issued, and blanks what does not pass: writes by devices it never enrolled, writes under a role it never gave, and anything signed by a "server" key that is not one of its own | A device that hears the replacement drops the old key. Its own writes go on. Other devices set its writes aside until its fresh access reaches them, from the server or carried by a neighbour |

For "stolen" the server keeps a record of every access record it issues: device, user, roles,
time. That is new. It can judge again only as far back as history is kept (30 days); the
command says so when `--since` is older. The server also checks, always, that a record saying
"this is the server" is one of its own, and refuses and reports one that is not.

Experiment 17, devices that have heard a notice: after a day 66% from the server alone and 77%
when devices also carry it; after 7 days 88% and 95%; after 30 days 96% either way. About 3%
never hear, because they never come back.

**Losing the 24 words** matters on the day the secret is stolen or lost. Then no record exists
that a device will believe. Each device has to sign in again and accept a new set of keys from
the server it signs in to. That is trusting the server's address and the sign-in a second time,
as at first enrolment; it is never silent: the client reads `status: "keys-changed"` and the
app has to call `client.auth.acceptKeys()`. A device that never comes online cannot.

**With no server in reach.** A replacement reaches a device through any neighbour that has it,
before the door. In a group whose key lives on an owner's phone (5.9), the words `access.create` shows once are
the recovery key, and a second owner is a second signing key. The record of issued access
is kept in a partition only the owners hold, so the other owner has it when one phone is
stolen.

**What it does not do.** A stolen key is good for whatever was done with it before the
replacement reached each device, and for a device that never hears. A thief who also has the
24 words has the mesh. A staging server started with production's secret is a second
production: 15.2's check stops a copied database, the deployment id stops a server with a
secret of its own, and nothing stops a copied secret. A browser that clears its storage forgets
the keys it recorded and trusts the server it signs in to again.

### 15.4 Files (H20)

**Today** (`facts-files.md`). A file is bytes named by their SHA-256, outside the event log
(D18).

| Fact | Where |
| --- | --- |
| `put` takes one whole buffer and sends it in one frame, so 8 MiB is the limit | `client/src/blobs.ts:30-33`, `relay/src/limits.ts:37-42` |
| `put` returning `Ok` does not mean anyone else has the bytes. An open test says "a blob put before the relay is up is acknowledged and never uploaded" | `relay/src/blob-channel.ts:14-17`, `chaos/src/__tests__/switches.test.ts:77` |
| Only the relay link carries files. Two devices with no server cannot exchange one | `relay/src/transport.ts:79` |
| A device keeps files in memory unless told otherwise, so they are gone after a restart | `client/src/narrowing.ts:215` |
| No name, type or size is kept | `storage/src/blob.ts:288` |
| A reference is any 64 hexadecimal characters anywhere in a row, which is also how a device id is spelled | `storage/src/blob.ts:66-93`, `kernel/src/peer-id.ts:18` |
| No hook, no status, no delete, nothing from a browser tab | `adapters/browser/src/client.ts:26-33` |
| A partition has a file only when someone who held the bytes put them into it. A row that names the hash allows nothing (D44) | `relay/src/ingest.ts:186-257`, `storage/src/blob-homes.ts:20-24` |
| Each partition can have a byte budget | `relay/src/retention.ts:77-89` |

**The API.**

```ts
// src/db/schema.ts: a file is a plain column
export const notes = pgTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
  photo: jsonb().$type<FileRef>(),
});

// src/sync.ts: the table says which columns hold files
notes: {
  table: notes,
  partition: organization,
  files: { photo: { maxBytes: 20 * MB, accept: ["image/*"] } },
  allow,
},
add: mutation.partition(organization)
  .input(z.object({ id: z.string(), body: z.string(), photo: fileRef().optional() }))
  .handler(…),
```

```ts
// a screen: take a file, write the row
const photo = (await client.files.put(file)).unwrap(); // File, Blob, stream, bytes, or a path on a phone
await api.notes.add({ id, body, photo });

// show it
const { url, status, progress } = useFile(note.photo);
return <img src={url} />;
```

| Call | Returns | Meaning |
| --- | --- | --- |
| `client.files.put(source)` | `Result<FileRef, FileError>` | Copies the bytes into the device's file store, hashing as it goes. Refuses at once over `limits.file` (100 MB unless set). Sends nothing yet |
| `client.files.fits(source, notes.photo)` | `Result<void, FileError>` | Whether that column would take it, before copying anything |
| `FileRef` | `{ hash, size, type, name? }` | Plain data, written into the row and signed with it. `fileRef()` is its schema for `.input` |
| `useFile(ref)` | `{ url, status, progress, error }` | `status` is `here`, `fetching`, `not-fetched`, `slow-link` (in reach, waiting for a faster connection), `unavailable` (nobody in reach has it) or `removed` |
| `client.files.get(ref)` | `Result<StoredFile, FileError>` | `blob()`, `stream()`, `arrayBuffer()`, `text()`: the shape files-sdk returns |
| `client.files.keep(ref)`, `release(ref)` | | Keep this one on the device whatever the budget says |
| A write's status (5.7) | `files: { total, onServer }` | How many of the files that write names the server has. `accepted({ within })` and `heldBy(device)` wait for the bytes too when the write names files |
| `server.files.get(ref)`, `put`, `remove`, `approve` | | The same on the server; `files` is also handed to `.server()` handlers and `server.watch` |

**The rules.**

- **`put` takes no partition**: the client does not assemble ids. When a write names a file in
  a declared column, the device sends the bytes under that write's partition.
- **A partition has a file only when someone who holds the bytes sends them into it.** A row
  that names a hash gives nothing. If the server already has those bytes under another
  partition, the sender proves it holds them, by a hash over a fresh number and the bytes, and
  need not send them again. Between two devices the same holds: a device hands over a file for
  a partition only if it received or put the file in that partition. This is D44 as built. The
  first version said "a file belongs to the partition of the row that names it", which is the
  rule D44 threw out: a member of one organization who had seen a hash from another could have
  named it and fetched it.
- **Who may fetch it:** a device whose access covers that partition. For a table whose
  visibility the server decides (H7), only the devices that were sent the row.
- **`maxBytes` and `accept` check what the row claims.** The size is enforced, because a
  receiver compares the length with the claim and the hash covers the bytes. The type is only a
  claim. So files are served to browsers as attachments with content sniffing off, and
  `GET <base>/files/{partition}/{hash}` checks access like any call.
- **`review: true` on a column** holds a file back: other devices do not fetch it until the
  server has called `files.approve(ref)`, from a `server.watch` that scanned or checked it.
- **A file is kept while a live row names it** in a declared column. When the last one stops,
  the server removes the bytes after 30 days. A device keeps its copy for seven days after
  that, so an undo or a correction that puts the reference back finds it, and one member
  overwriting a column cannot empty every colleague's offline copy at once.
- **A file this device made and nobody else has** is not dropped while a live row names it, and
  `client.status` counts those. When no row names it any longer and the write that removed the
  reference is accepted, it is released.
- **Each organization can have a byte budget** (`limits.files.perOrganization`), refused at the
  send with a sentence, as the engine does today.

**How it travels.**

| Part | Design |
| --- | --- |
| Chunks | 256 KiB at a time, on the server connection and between two devices, continuing where it stopped. Experiment 20: whole files, 71% are sent within 30 minutes on a mobile connection and 29% are over 8 MiB and cannot be sent at all; in chunks, all but the largest arrive |
| Checking | The whole file's hash is checked on arrival. A transfer continues only from the device it started with; if the hash fails, that device is not asked again and the file is fetched from another from the start |
| Until someone has it | The device offers a file it made on every connection until the server or another device has it. That closes the open test above |
| On a device | Files on disk, not rows in SQLite: the browser's private file system, the app's files directory on a phone. A tab writes there directly and tells the worker. A private window has no such store: there files are fetched only when asked for, and `client.status` warns until a file made there has left the device |
| When a device fetches | With the row, newest first, inside a budget (`limits.files.onDevice`, 2 GB unless set); a column can say `fetch: "on-demand"` |
| Between phones | Over whatever link there is to the other phone. A file a person waits for comes over any link, also over Bluetooth, slowly; one nobody waits for reads `slow-link` over 1 MB, until there is a faster one. The repo's phone links today are Bluetooth, the local network, AWDL and Wi-Fi Aware; there is no Wi-Fi Direct, and the first version was wrong to name it. How large a file Bluetooth alone carries is for the phone trial (step 10) to set |
| On the server | `fileStore: s3({ … })` or any files-sdk adapter, keyed `<partition>/<hash>`. With none, the database, in 256 KiB rows. `bunx syncmesh files move` copies from one to the other |
| Straight to the bucket | When the adapter can sign URLs, uploads go to the bucket in parts and a file not on the device plays from it |
| A sealed partition | The bytes are sealed under the partition's key before they leave the device. They travel and are stored under a name derived from that key and the hash, so the server never sees the hash of the plain file. `FileRef.hash` is always of the plain bytes, and sits inside the sealed row |
| Callers without the client | `POST <base>/files/{partition}` returns a `FileRef` |

Experiment 19, a person opening a photo with no connection:

| When a device fetches | Opens that find no bytes | On the median device |
| --- | --- | --- |
| When something asks for it | 83% (72% to 94%) | 0.5 GB |
| With its row, no limit | 4% (1% to 8%) | 3.9 GB; 28 GB on the 95th percentile device |
| With its row, newest first, within 2 GB | 31% (11% to 46%) | at most 2 GB |

Fetching on demand, which is what the engine does today, fails an offline app four times in
five. Fetching with the row and no limit fills phones: 70% of devices pass 2 GB. The default is
the third row. It still misses a third of opens in apps with many large files, which is what
the budget option and `keep` are for.

**With no server in reach.** A phone takes a photo and writes the row. A phone beside it gets
the row and then the photo, over the fastest link the two have. Neither needs the server.

**What it does not do.** A chunk is not checked alone, so a device that sends wrong bytes costs
one wasted transfer before it is found. It does not resize or transcode; a `server.watch` with
`files` does.

### 15.5 Erasure (H21)

**Today** (`facts-log-erasure-restore.md`, sections 3, 4, 10 to 13).

| Fact | Where |
| --- | --- |
| A delete is a marker. The row's earlier events stay in every log, and the kept row still holds its last values beside the delete mark | `kernel/src/apply.ts:42-124` |
| Every way a row comes in (an event, rows as they stand, a repair) is a merge that keeps the values of both sides | `kernel/src/apply.ts:79-103`, `engine/src/snapshot.ts:192`, `engine/src/digest.ts:166-176` |
| The kept row is a fixed four-part value; a fifth part is refused | `wire/src/record-codec.ts:64` |
| The signature covers the whole event, so a log cannot keep the envelope and drop the content | `wire/src/envelope.ts:82-107` |
| No frame tells a device to drop anything. A device drops data only when its own access narrows, and never its own writes | `client/src/narrowing.ts:89-101`, `engine/src/purge.ts:167-190` |
| D45: "hygiene on an honest device, not a security boundary" | `plan/decisions/D45.md:29-32` |
| The server makes and holds the key of every sealed partition | `wire/src/partition-keys.ts:15-26` |
| The Rust device never removes an event | `crates/syncmesh-client/src/engine.rs:367` |

**The API.**

```ts
await server.erase({ partition: organization.withId("acme") });   // and every partition within it
await server.erase({ rows: { table: patients, where: eq(patients.id, patientId) } });
await server.erase({ user: userId });
```

```ts
// src/sync.ts
// rows that belong with another row go where it goes
scans: { table: scans, partition: clinic, follows: { table: patients, column: scans.patientId }, allow },

// which rows and columns of each table are a user's, said once
notes:    { …, userData: ({ row, subject, eq }) => ({ where: eq(row.authorId, subject.id) }) },                     // these rows go
comments: { …, userData: ({ row, subject, eq }) => ({ where: eq(row.authorId, subject.id), clear: { authorName: "Former member" } }) }, // the row stays
```

- **`follows`** declares that a row belongs with another: a scan with its patient, a block with
  its page. Erasing, deleting or moving the one takes the others, on every device, as part of
  that one change. A row that arrives later for a parent that is gone goes the same way. It is
  what section 14 lacked when it said "a procedure that deletes both", and 15.7 uses it too.
- **`server.erase({ user })`** erases the user's personal partition; runs every table's `userData`
  entry over the server's kept rows, deleted rows and rows held aside included, so it does not
  depend on knowing where the user was and does not miss a note the user deleted, whose values
  are still in every kept row; blanks every event the user's devices signed that is still in history, and
  every event the server wrote for them; and then removes its record of the access it issued
  them. With the better-auth
  adapter, deleting a user there calls it.
- `syncmesh generate` warns about a table whose rules compare a column with `user.id` and which
  has no `userData` entry.
- **`server.export({ user })`** returns the rows those same entries name, for a request to see
  one's data.

```ts
const erasure = (await server.erase({ user: userId })).unwrap();
erasure.id;         // server.erasures.get(id) returns the same later
erasure.takesEffect; // 2026-12-26T…: seven days from now
erasure.rows;       // 214
erasure.events;     // 1,902
erasure.files;      // 37
erasure.devices;    // { heard: 9, notYet: [{ device, lastSeen }, …], ended: 2 }
await server.erasures.rescind(erasure.id); // until it takes effect
```

**Erasure is in two steps, because it is the one act that cannot be corrected.**

1. **At once: hidden.** Every node that hears the erasure treats the rows as gone. They are in
   no query, sent to no device, and not exported through `server.watch`, which delivers an
   `erased` change carrying the key.
2. **After seven days (`after`, which may be zero): destroyed**, as below. Until then
   `rescind` undoes it. An erasure of the wrong organization, or one signed with a stolen key,
   can be taken back in that time; after it nothing brings the data back. The server also
   refuses and reports an erasure signed by a "server" key that is not its own (15.3).

**Destroying rows.**

1. The server finds every event that touched the rows, in every partition a row has been in
   (15.7), and every other row those events touched.
2. It writes one signed erasure in the rows' partition: the rows, the ids of the events to
   blank, and the other rows those events touched as they now stand (15.0). An erasure of many
   rows is several such writes.
3. Every node that takes it in:
   - removes from its log every event it holds that touches an erased row, listed or not, its
     own included, and records the blanks;
   - sets the row's kept record to **erased**: its key, the time, and the id of the signed
     erasure; no values. A node sets this state only when it holds that erasure with the key
     holder's signature, because kept rows are not signed and a peer could otherwise hand over
     rows marked erased. Erased is a new state in the record that every merge keeps: an event, rows as they stand, a repair or an
     undo that carries values for that key changes nothing;
   - drops the row's document log and its files;
   - does not apply or keep an event that arrives later and touches an erased row. Its
     author's position waits there until the key holder blanks it; work goes on meanwhile;
   - refuses, with the reason `erased`, its own unsent writes that touch an erased row, and
     removes their values from the list of refused writes.
4. On the server the same goes for the stores beside the log: waiting and refused writes, the
   record of which calls have run, the queue of captured outside writes.

**Destroying a whole partition.** One signed notice, `{ partition, at }`, that is exchanged
before the door (15.0). A device that takes it removes everything of that partition, its own
writes included, and never accepts that partition's id again.

`server.erase({ partition })` replaces the `server.partitions.remove` named in section 14:
there is one call for "this organization is gone".

**What is left afterwards.** Said in the result, so it can be shown to whoever asked.

| What | Why it stays |
| --- | --- |
| The erased rows' keys and the time, on every node, for good | So nothing can bring the row back. A key should be a random id, not an email address |
| The ids of the blanked events, for 30 days: a device key and a number | So positions pass them. The device key names nobody once the record of issued access is gone |
| The provider's backups, for as long as the provider keeps them | Not syncmesh's to delete. After a restore, erasures are applied before any device is served (15.2) |
| Copies on devices that have not come back | Experiment 17: 50% of devices have heard within the hour, 66% within a day (77% carried), 88% within a week (95%), 96% within a month. About 3% never do. A device whose access has ended is sent the erasure before anything else when it next meets any device |
| A device that was modified to keep what it was sent | Nothing reaches into it. D45 says the same |
| The history inside a document column that stays | `clear` on a document column replaces it with its current content and no history |
| Whatever the app copied elsewhere | `server.watch` says `erased`; the rest is the app's |

Erasures are also written to the file store, when files are in a bucket, so they survive a
restore of the database.

| Option | For | Against |
| --- | --- | --- |
| (a) Delete rows and leave the log, as today | Nothing to build | The values stay in every log and every kept row |
| (b) Encrypt each row under its own key and throw the key away | Nothing has to be removed | The server could not read, fold, watch or correct any table |
| (c) Trim the whole partition's history and keep only rows | Uses trimming as built | Erasing one row throws away every author's history, and the rows keep the values anyway |
| (d) **Remove the events, leave blanks, carry the rows that stay, and make "erased" a state no merge undoes** | Removes only what has to go | A new record format in TypeScript and Rust, so new fingerprints, a new version of the signed statement over rows, new conformance vectors. The Rust device has to learn to remove an event |

**Pick: (d).** The first version had (d) without the erased state. The first reviewer showed
that the row would come back through the engine's own merge the first time a device that was
away exchanged rows with one that had erased.

**Sealed partitions.** The server holds their keys and by default never opens one. To erase
single rows there it has to open that partition's events for the length of the erasure; the
call has to say so (`openSealed: true`). Without it, only the whole partition can be erased.

**With no server in reach.** Only the key holder can erase: the server, or an owner's phone in
a group that has no server (`client.erase`, the same call). The erasure then travels device to
device like any write in the partition, and a whole-partition notice before the door. A group
that shares one key (5.9) has no key holder, and nobody in it can erase, move or refuse for
good; 15.15 says what each form can do.

**What it does not do.** It does not reach a device that never returns. Keeping a
record while refusing to use it is a different duty: restriction, in 15.14.

### 15.6 Rows that already exist, and bulk import (H23)

**Today** (`facts-server-writes-rooms.md`, sections 2, 4 and 5).

| Fact | Where |
| --- | --- |
| Rows that were in a table before syncmesh are never sent to a device: there is no event for them | `engine/src/boot.ts:158-181` |
| A later write to such a row through syncmesh deletes it from Postgres, because the kept record has no key | `storage/src/projection.ts:110-116` |
| The schema reader refuses serial and 64-bit keys and unbounded `numeric`; a row has one text key, so a composite key cannot be held | `schema/src/from-drizzle.ts:118-121` |
| A write by another service straight into a synced table is refused, unless the table is marked, in which case it is captured into events the server signs | `storage/src/guard.ts:14-48`, `storage/src/dialect-guard.ts:218-248` |
| One event may carry many rows, at most one change per row, and there is no size limit but the 8 MiB frame | `storage/src/capture.ts:124-128` |
| The only exemption from the members' rules is for a row named by a correction in the same event | `engine/src/authority.ts:168-191` |

**The design.**

**1. A table devices only read.**

```ts
invoices: { table: invoices, partition: organization, writes: "server", allow: ({ user }) => ({ read: user.role("member") }) },
lines:    { table: lines, partition: organization.through(invoices, lines.invoiceId), writes: "server", allow: … },
```

Section 14's table of what a synced table may carry is about what devices can write with no
connection. A table that says `writes: "server"` is written by one writer, so the database's
own constraints hold before an event exists. It may keep its unique indexes, its checks, its
defaults and its foreign keys. Devices hold it and read it offline.

- The app's existing code keeps writing it with plain SQL. Each write is captured into an event
  the server signs, within about a second. This is the engine's existing staged capture, and
  for a `writes: "server"` table it is on without being asked for. The first version left it
  off, which would have refused the app's own writes at the first start.
- A table with no organization column of its own says which row it belongs to
  (`organization.through(invoices, lines.invoiceId)`). The server works out the partition when
  it writes the event.
- It needs E5's type work first: serial and 64-bit keys, `numeric`, and a key of several
  columns joined into one. Until that is built an ordinary invoices table cannot be read by the
  schema at all, and "no change to its tables" is not true.
- Cascades stay refused until a test shows the capture sees them.

**2. Rows that already exist are adopted at start, in the background.** There is no call to
forget.

- For each synced table the server walks the rows that have no kept record, in key order, and
  writes them as inserts: up to 1,000 rows or 1 MiB per event, one event per partition.
- A write the server makes as itself, naming no user (E2), is not judged by the members'
  `allow` rules. That is a rule the engine does not have today and adoption needs.
- It writes the event and the kept rows and leaves the app's table alone.
- Its place is kept in the database, so a restart continues. `server.status` reads
  `adopting notes: 41%`. A device that connects meanwhile reads `catching-up` for that table
  and not `up-to-date`.
- A write through syncmesh to a row not yet adopted adopts it first, in the same transaction.
- A row whose partition column is empty is left alone, counted as unplaced, and a write to it
  is refused with a sentence. A row that fails a `check` rule is adopted and listed.

```
$ bunx syncmesh adopt --dry-run
notes        48,210 rows   3 organizations   ready
invoices    912,004 rows   41 organizations  2 rows have no organization_id
invoices    key is bigserial: needs writes: "server"
lines       has no organization column: needs partition: organization.through(…)
payments    key is (invoice_id, attempt): two columns
audit       has a trigger that writes to notes: not captured
```

**3. Bulk import.**

```ts
const imported = await server.import(products, rows, { job: "catalogue-2026-12" });
// Result<{ rows, events, partitions }, ImportError>: the error names the row and says why
```

- `rows` is an array or an async iterable.
- Each row is checked against the schema's `check` rules. A key that exists becomes an update
  of the columns that differ.
- Events of up to 1,000 rows, each batch its own transaction, taking its turn after other
  organizations' writes (15.1).
- `job` names the import, so it continues after a failure. It is partly applied until it ends;
  the result says how far it got.
- A script calls it through `connectServer({ url, token })` (15.3).

**4. A limit on one write.** A device write over 1,000 rows or 1 MiB is refused before it is
written, with a sentence that says to split it (`limits.write`). Deleting a page with 3,000
blocks is one change, because the blocks follow the page (15.5).

Experiment 18, the time to adopt a table (median table 200,000 rows):

| Path | Median app | Apps that take over 10 minutes |
| --- | --- | --- |
| One event per row, the ordinary write path | 9.5 minutes | 49% |
| 1,000 rows per event, the ordinary write path | 2.4 minutes | 26% |
| 1,000 rows per event, writing only the event and the kept rows | 12 seconds | 4% |

The first two rates are the repo's PGlite figures. The third is my estimate and is not
measured. A table of 80 million rows is hours on any of them, which is why adoption runs in the
background, continues after a restart, and needs 15.1's state on demand.

| Option | For | Against |
| --- | --- | --- |
| (a) A call the app must remember | Nothing happens unasked | Forgetting it is the data-loss case in the table above |
| (b) **At start, in the background, with a dry run to look first** | Cannot be forgotten | The first start of a large app does work nobody asked for by name |
| (c) Install the rows as state, with no events | Fastest | A device that is already syncing never receives them |

**Pick: (b), as events.**

**Moving a table to device writes later** is a release that removes `writes: "server"`, after a
migration that gives it a key a device can make and takes off what section 14's table refuses.
The dry run lists what is in the way.

**What it does not do.** A table where an empty organization column means "shared by all" is
not handled: those rows are unplaced.

### 15.7 Moving a row to another partition (H8)

**Today** (`facts-server-writes-rooms.md`, sections 6 to 8). A row is keyed by table and key
across all partitions, and keeps the partition of its first write for good: it is one field of
the kept row with no stamp, and the first value seen wins (`kernel/src/apply.ts:88`). A deleted
row keeps it too. A write to it under another partition is refused as `WrongPartition` by every
device that holds the row and accepted by one that does not, and the server does not correct
that verdict. One event has one partition.

| Option | For | Against |
| --- | --- | --- |
| (a) Delete, and insert under a new id | Needs no engine change | Everything that pointed at the row points at nothing. Experiment 21: 4,600 such rows per 1,000 moves (450 to 7,800). A member cannot insert rows that carry other people's names |
| (b) Let any device with the right write the removal and the arrival | Works with no server | A device that holds only the destination cannot check that what arrived is what left |
| (c) **The key holder moves it, under the same id; a device asks** | The row keeps its id, its values, its stamps and its authors. What arrives is vouched for | The move itself waits for the key holder |

**Pick: (c).**

**The API.**

```ts
// src/sync.ts
pages: {
  table: pages, partition: workspace,
  allow: ({ user, to }) => ({
    read: user.role("member"), write: user.role("member"),
    move: and(user.role("admin"), user.role(to, "admin")),   // `to` is where it is going
  }),
},
blocks: { table: blocks, partition: workspace, follows: { table: pages, column: blocks.pageId }, allow },

move: mutation.partition(workspace)
  .input(z.object({ id: z.string(), to: z.string() }))
  .handler(({ input, move }) => move(pages, input.id, { to: { workspaceId: input.to } })),
```

```ts
const moved = await api.pages.move({ id: page.id, to: workspaceId });
```

What goes along is what the schema says follows the row. The client does not choose it. A
table with no `move` rule cannot be moved.

**How it works.**

1. A device that calls `move` writes a request: an ordinary signed write in the source
   partition that names the destination's id, judged by the `move` rule on every device.
   Nothing is blocked. The call returns a write like any other, and it reads `waiting`, with the
   reason `move-pending`, until the key holder has acted.
2. The key holder checks that the row is still in the source and that the `move` rule passes
   for that user.
3. In one database transaction it writes two events it signs, each naming the user (E2). In the
   source, the row and its followers leave. In the destination, they arrive whole, with their
   values, stamps and authors, and their partition columns changed. The leave also carries a
   copy only the server can open, so a server restored from a backup can make the arrival again
   if only the leave comes back.
4. **Where a row is becomes a stamped part of the kept row**, with "left" as a value. A later
   placement wins over an earlier one, so a row that goes from A to B and back to A ends in A
   on every device. This is the second change to the record format; 15.5's erased state is the
   first, and they are one new format.
5. A device that holds only the source sees the row go. One that holds only the destination
   sees it arrive. One that holds both sees both, in either order.
6. **A late edit.** A device that was offline edits the row in the source after it has gone, or
   adds a block to the page. The server answers it in the destination, where the row now is: it
   applies the edit there with its original stamps if its author may write there; if not, it
   writes a correction there, so every device that holds the destination ends with the same
   values whether or not it saw the edit, and the author is shown the refusal with what they
   typed. An edit to a document column cannot be carried over this way and is refused.
   Experiment 21: 36 late edits per 1,000 moves (3 to 236); of those, 13 are refused when edits
   follow the row (1 to 93).
7. **Two key holders.** In a group with two owners, both offline, one moves the row to B and
   the other to C. The later placement wins. Whichever owner first sees both writes the leave
   in the partition that lost, so a device that holds only that one does not keep the row.
8. Files the rows name are sent into the destination by the server, which holds them.
9. Erasing a row removes its events in every partition it has been in (15.5).

**With no server in reach.** The request is written and travels device to device. The row
moves when the request reaches a key holder, and until then it is where it was, for everybody.

**What it does not do.** It does not move a row to a partition of another kind. It does not
move a workspace to another organization. It does not move rows of a sealed partition, which
the server does not open.

### 15.8 Partitions inside partitions: the full cost (H26)

**Today** (`facts-keys-partitions.md`, sections 9 to 16). A partition is the text `kind:id`
with no structure beyond the kind. Access lists exact partitions and coverage is exact text
equality (`engine/src/validate.ts:293-309`). An access record carries one role for everything
it lists. A device has one set of positions and one text saying which partitions they are true
for; widening that text makes the positions stale, and the repair is to ask again from nothing
(`engine/src/interest.ts:214-248`, `transport/src/repage.ts:55-62`). Removals, grace periods
and published rules are rows in the partition they govern, sent only to devices whose access
names that exact partition (`engine/src/authority.ts:73-76`, `transport/src/read-gate.ts:80-90`).
The tree D07 decided was never built and was later undone.

H26 said "about twenty places match a partition by exact text". The count is 80: 60 in
TypeScript and 20 in Rust.

**The design: a nested partition is still one exact text, and nesting lives in access.**

- A workspace's key is `workspace:acme/design`. An id of a partition that nests or is nested
  may not contain a slash, and the check that a `workspace` key has two parts and an
  `organization` key one is made where a write is judged, in both languages, because only the
  schema knows which kinds nest.
- Everywhere a partition is a map key, a column, a filter or part of a signed value, it stays
  that text, compared exactly.
- **Access gains a second kind of entry**: "every `workspace` within `organization:acme`, as
  `admin`", beside the exact entries, and a role per entry (E3). When access is issued the
  server turns `inherit` into these entries, once.
- **What a device holds is a list of exact partitions**: the ones the person has opened (H12),
  with `client.keep(partition)` and `release`.
- **Holding a partition means holding the governing rows of every partition it is within**: the
  removals, grace periods and published rules of the organization travel to every device that
  holds one of its workspaces, whether or not it holds the organization's own rows. Without
  this a person given one workspace would never hear that someone was removed from the
  organization.
- **Opening one more partition fetches that partition only.** A device keeps its positions per
  partition it holds, so adding a workspace takes that workspace's rows as they stand (15.1)
  and leaves the rest alone. As built, opening the sixth workspace would fetch all six again.

The 80 places, sorted by what happens to each. The first reviewer opened 27 of them, moved
three to another class and found two understated; the counts below include those corrections, and 53 places are still sorted from their
description and not read.

| What happens | TypeScript | Rust | Which |
| --- | --- | --- | --- |
| Nothing: the key is compared as text | 29 | 12 | row filters, signed values, presence, file homes |
| Changes anyway, because the partition becomes the app's column (E4) | 4 | 0 | the hidden column, reads, row-level security, the capture triggers |
| The form of a key, and which kinds nest | 3 | 2 | the grammar; the check where a write is judged |
| The access format | 1 | 1 | entries with a role each, and "every … within …" |
| "Does this access cover this partition" | 9 | 2 | one shared function replaces `list.includes(partition)`. Two of these need more: an access with a "within" entry has no list to fall back on, and the text two devices compare to agree on what was sent is built from that list |
| Looking up the tree | 5 | 3 | a removal, a grace period and a linked account in an organization hold in its workspaces |
| Code that lists what an access record names | 8 | 0 | the door between two devices, renewal, re-issue, the purge when access narrows, the relay's seat, wrapping keys |
| The store on a device | 1 | 0 | a workspace lives in its organization's store, so leaving the organization is still deleting one file |
| **Changes for nesting** | **27** | **8** | |

Three more places do not change in code and cost more: one signed statement over rows per
partition means six for an organization with five workspaces, and the two that decide when to
ask again from nothing are what the per-partition positions replace.

**The rest of the cost.**

| Cost | Design |
| --- | --- |
| A role given directly and a role inherited | Both apply. With ranked roles that is the higher; with unranked roles it is every ability of either |
| Which workspaces exist | A table in the organization's partition lists them, synced to its members. If the names are private it is a table whose visibility the server decides (H7) |
| An admin makes a workspace offline | The id is made on the device and the admin's "every workspace within" entry already covers it, on every device. A second admin beside them sees it in the list and takes its rows on opening it |
| A member who is not an admin makes one offline | The listing row is written if the rule allows it. Their writes inside it stay on their own device and are set aside by others until the key holder issues access for it. The first person they add needs the same |
| Reading across | A table in `workspace` has `organizationId` and `workspaceId` as ordinary columns (E4), so a query at the organization filters on one column. It sees the workspaces this device holds, and the result says when that is not all of them |
| Removing someone from the organization | Holds in every workspace within it, by the governing rows above |
| Erasing the organization | Takes every partition within it (15.5) |
| Access is larger | A record with several entries and roles is no longer "about 100 signed bytes", as the rules document has it; it is exchanged before the door, so it has a size limit |
| Conformance | New vectors: the access format, the cover function, the key check, in TypeScript and Rust |

**Sealed workspaces.** A key exists per exact partition and only the key holder makes them
today (`wire/src/partition-keys.ts:57-85`). An "every workspace within" entry carries the keys
of the workspaces that exist when it is issued. For one made offline, its maker makes the key
and hands it, wrapped to that device, to any device whose access covers the workspace and that
asks; and gives it to the key holder, wrapped to the key holder, when one is in reach. The
first version kept it with the maker alone until then, by choice; the maker's phone has all it
needs to share it with a colleague whose access covers the workspace.

What a sealed partition cannot do, in one place, because the server does not open it: single
rows erased without `openSealed` (15.5), a move (15.7), adoption and import (15.6),
`server.watch`, corrections, `review` of files, and `accepted` meaning more than "stored": the
server keeps a sealed write without judging it.

| Option | For | Against |
| --- | --- | --- |
| (a) Structure in every comparison: prefix matching wherever a partition is read | "Within" is visible everywhere | All 80 places change |
| (b) **Exact text everywhere; nesting in access, in one cover function, and in what travels with a held partition** | 35 places change, 4 more change anyway, 41 do not | Positions per held partition are a change to every device's store |
| (c) List every workspace in every admin's access | No new access format | An admin sees a new workspace only after re-issue, and nobody can make one offline |

**Pick: (b).**

### 15.9 What the third run measured

Experiments 14 to 23, appended to `plan/tool/api-scenarios.ts` so that 1 to 13 are unchanged
(checked: the first thirteen tables print the same). Each row is the median world with the 5th
to 95th percentile, over 300 redraws of every assumption.

| # | Question | Result | Used in |
| --- | --- | --- | --- |
| 14 | Restores that leave two events under one id | One key numbered from the log: 91% (29% to 99%). With checks at start: 12% (3% to 26%) | 15.0 |
| 15 | What a new key at every start costs | 427 server keys per organization after two years (49 to 1,370); 17 KB at every meeting. This is why the pick is a new key only after an unclean stop | 15.0 |
| 16 | Accepted writes that come back after a restore | Devices keep nothing: 0%. One day: 91% (56% to 99%). Seven days: 99% | 15.2 |
| 17 | Devices that have heard a notice | 1 day: 66%, or 77% carried. 7 days: 88%, 95%. 30 days: 96%. About 3% never | 15.3, 15.5 |
| 18 | Adopting a table | One row per event: 49% of apps over 10 minutes. Bulk: 4% | 15.6 |
| 19 | A file opened offline that is not there | On demand: 83%. With the row: 4%, and 70% of devices over 2 GB. Within 2 GB: 31% | 15.4 |
| 20 | Files sent within 30 minutes on a mobile connection | Whole: 71%, and 29% cannot be sent. In chunks: all but the largest | 15.4 |
| 21 | Per 1,000 moves | 36 late edits; 13 of them refused when edits follow the row. Under a new id: 4,600 rows pointing at nothing | 15.7 |
| 22 | Old builds after a new access format | For everyone at once: 16% of device-days blind (7% to 24%) | 15.0, one protocol version |
| 23 | A new device's first sync | Replay: 180 s, 78% over a minute. Rows: 15 s, 18% over a minute | 15.1 |

These are models with my ranges. Experiments 18 and 23 each use one rate that is my estimate.
Experiment 14 depends most on how often a server writes; 19 on how large an app's files are.
No experiment was run on the corrected designs for recovery (listen first) or the seven-day
delay on erasure; those were chosen from the reviewers' scenarios, not from a model.

**Defaults that nothing here justifies.** They are placeholders for the build to set by
measurement: 256 KiB a chunk; 100 MB a file; 2 GB of files on a device; 30 days of history; 30
days before unnamed bytes are removed; 10,000 events or 64 MiB waiting
per organization; 200 MB carried for partitions a device has not opened; 1,000 rows or 1 MiB a write; a million added to key sequences after a
restore; one minute for a seal to count as fresh; 24 hours before a recovering organization is
released. Some depend on each other: `retention.recoverable` must not exceed `retention.history`,
and unnamed files must be kept at least as long as `retention.recoverable`. The server checks those
at start.

### 15.10 Decisions for you

| # | Decision | Pick | Reverses or touches |
| --- | --- | --- | --- |
| D-26 | Old builds beside new ones | One protocol version for everything in this document; an older device is told to update | D-11's correction; experiment 4 |
| D-27 | The server's key | Derived from the secret; a new one after any stop that was not clean | One fixed `authority` key in every device's config |
| D-28 | What two devices exchange before the door decides | Signed records and notices only, size-limited | The admission door as built. The rules document's "carried" renewal depends on it |
| D-29 | A restore | Declared by the operator; each organization listens first and is released by a rule | Nothing built |
| D-30 | How long a device keeps a signed event the server accepted | Seven days, `retention.recoverable` | Nothing built: devices never drop events today |
| D-31 | Who can replace the signing key | Only the recovery key, printed once as 24 words; scripts get a token, never the secret | D-10; H6 and D-18's `connectServer({ url, secret })` |
| D-32 | What a file reference is | A typed value in a declared column; bytes are sent into the write's partition by someone who holds them; overwriting the column lets the old file go | D30's addendum. D44 is kept |
| D-33 | When a device fetches a file | With its row, newest first, within a budget | Today's on demand |
| D-34 | What erasure does | Hidden at once, destroyed after seven days, and a state no merge undoes | The append-only log; D45; the record format |
| D-35 | Rows that belong with another row | `follows`, declared in the schema; it decides what a delete, an erasure and a move take along | Section 14: no foreign key between two synced tables |
| D-36 | Rows that already exist | Adopted at start, in the background, as events; `writes: "server"` tables keep the app's own SQL writes | H23's `server.adopt(table)` |
| D-37 | A move | The key holder moves it under the same id; a device asks; late edits are answered where the row now is | "A row's partition is fixed by its first write"; the record format |
| D-38 | Nested partitions underneath | Exact text everywhere; nesting in access; governing rows travel with what is within; positions per held partition | Every device's store |
| D-39 | The one-copy server | Refused writes become blanks; three kinds of waiting write, in the database; rows served to a new device; 30 days of history | D43; D42 |
| D-40 | Keeping a record and not using it | `server.restrict`: the rows go out of use on every device at once, devices hand the server what it lacks before removing anything, the server holds the rows aside, and a lift brings them back (15.14) | The record format, a fourth state |
| D-41 | A group that shares one key | It has no key holder, so it cannot erase, restrict, move, refuse for good or trim; it can become an owner's group. The recovery words are shown once, when a group is made, and adding an owner needs them (15.15) | 5.9's `access.backup` and `addOwner` |
| D-42 | Names | `waiting` for a write the server has not judged; `fileStore`; `userData` with `subject`; `sqlWrites`; `retention.recoverable`; `client.keep`; `resolve` (15.16). Seven words still have two meanings and are listed there | D-13's `held` |
| D-43 | The decisions marked **New** in 15.17 | 54 smaller ones, made while answering the reviewers' findings one by one. The larger: a device carries writes of partitions it has not opened, up to a budget; before the door a device sends tags, not its access record; a deployment id in every access record; a `preview` in a file reference; a personal partition's id carries a count; `check` does not judge adopted rows, against the rules document | Five more were withdrawn after review and their findings are open again; six were replaced by a different answer |

Three things in this section add to a decision section 14 already left with you: whether the
engine has provisional data. Section 12 says "a correction is a new write with a reason, never
a rollback". A write that reads `accepted` and then `not-reached` after a restore, a write
`waiting` and judged again, and a move request that changes nothing until acted on are each a
write whose standing changes later. Section 12 should say what is true: a device's own write is
applied on that device at once and stays unless a signed correction, blank or erasure from the
key holder takes it out.

Section 12's "one write is one event in one partition" stays true of a device's write. An act
of the key holder (a move, an erasure, an import, adoption) may be several events, and a device
may see part of one before the rest.

The rules document's table "What needs the key holder, and nothing else does" has two rows. It
needs these as well: a move, an erasure, refusing a write for good, and access to a workspace
that someone who is not an admin made.

### 15.11 What must change underneath, added

Sizes are my estimates from the fact sheets and the reviews, not measured. The first version
called several of these Medium; the first reviewer showed why they are not.

| # | Change | Needed by | Size | Touches the wire |
| --- | --- | --- | --- | --- |
| E18 | Records before the door | 15.0 | Medium | Yes: a corridor, in TypeScript and Rust |
| E19 | "The server" read from records: one function at about 17 places; keys derived from the secret; the seal | 15.0 | Medium | Yes: a mark in access |
| E20 | Blanks: kept, handed over, counted as held, removing an event a device holds, with the rows carried | 15.0, 15.1, 15.5 | Medium | Yes |
| E21 | A signed answer per event; waiting and refused writes in the database, with budgets | 15.1 | Medium | Yes: the acknowledgement gains a verdict |
| E22 | The server folds against the rows a batch touches; how far each author's run goes, across rooms | 15.1 | Large | No |
| E23 | Rows as they stand over the server connection; a partition column on kept rows; a signed statement per partition; trimming | 15.1 | Large | Yes: frames the relay link lacks |
| E24 | Declared restore; recovery per organization; a device proving a loss | 15.2 | Medium | Yes: one frame |
| E25 | Believed keys on a device, changed by signed records; a record of issued access; signing everything again after a theft; tokens | 15.3 | Large | Yes: key records; a signer field in access; the Rust peer |
| E26 | Files: declared columns, chunks on every link, proof of holding, a file store per device, a files-sdk store on the server, status in the write | 15.4 | Large | Yes |
| E27 | **A new format for the kept row**: an erased state no merge undoes, and a stamped placement. New fingerprints, a new version of the signed statement over rows, new vectors, the Rust kernel | 15.5, 15.7 | Large | Yes |
| E28 | Erasure: the record, the two steps, partition retirement, removing an event in the Rust device | 15.5 | Large | Yes |
| E29 | `follows`: followers go with a delete, an erasure and a move, on every device | 15.5, 15.6, 15.7 | Medium | No new frames; a new rule in the fold |
| E30 | Adoption; `writes: "server"` with capture on; `partition.through`; `server.import`; a limit on one write; the server's own writes exempt from `allow` | 15.6 | Medium, after E5's types | No |
| E31 | A move: the request, two kinds of change, answering late edits in the destination | 15.7 | Medium, after E2 and E27 | Yes |
| E32 | E16 as designed in 15.8: the cover function, the second access entry, governing rows that travel, positions per held partition | 15.8 | Large | Yes: the access format; what a device says it holds |
| E33 | Restriction: a restricted state in the kept row, a holding table on the server, the lift | 15.14 | Medium, after E27 and E28 | Yes: one notice |
| E34 | A device carries writes of partitions it has not opened: a second store of events it cannot judge, with its own positions and budget | 15.17 (D4) | Large | Yes: what a device says it carries |

### 15.12 The build sequence, added

These follow step 13 of section 13, in the order their dependencies allow. Step 5 there becomes
the trial of 15.1, and E16 in step 6 becomes E32.

| # | Step | Changes | Done when |
| --- | --- | --- | --- |
| 5 | One copy on the server, by the trial | E20, E21, E22, E23 | trials T1 to T6 of 15.1 pass |
| 14 | Records before the door | E18 | a phone away for longer than the lifetime takes its renewal from a neighbour, with no server; so does a crew cut off together |
| 15 | The server's key | E19 | a restore drill and a failover drill: the database goes back while devices are ahead, and every device ends with the same rows |
| 16 | Restore | E24 | the same drill, declared: a numbering watcher hands out no number twice; a member removed after the backup is not served; an undeclared one is found by the first device |
| 17 | Replacing the key | E25 | a planned replacement across a rolling deploy; a stolen one reaching a phone that never meets the server; a forged "server" refused |
| 18 | Files | E26 | a 200 MB file over a connection that drops; a photo between two phones with the network off; a file from a browser tab; a hash from another organization fetches nothing |
| 19 | The new kept row | E27 | every merge path keeps an erased row erased, by property test, in TypeScript and Rust |
| 20 | Followers | E29 | a page with 3,000 blocks deleted in one change; a block that arrives after it is gone |
| 21 | Adoption and import | E30 | `apps/notes` started on a database that already has a million notes; an existing table with a serial key read by devices while plain SQL writes it; the rate in 15.6 measured |
| 22 | Erasure | E28 | a row erased while one device is away: gone from every log, not brought back by that device, rows written in the same events intact; a rescind inside the seven days |
| 23 | A move | E31 | every order of arrival ends in the same rows, by property test, with one and with two key holders; a late edit answered in the destination |
| 24 | Nested partitions | E32 | step 6's workspace app; a device holding one workspace hears a removal from the organization; opening a sixth workspace fetches one |

### 15.13 What the review of this section found

Two readers were given the first version of this section and told to break it.

| Reviewer | What it did | Found | Where |
| --- | --- | --- | --- |
| Against the source | Opened the code behind every mechanism; checked ten "today" statements; opened 27 of the 80 partition places | 2 that block a design, 19 that change a decision, 20 gaps | `review-designs-feasibility.md` |
| By scenario | Wrote six applications, five operator runs and five attacker or awkward-user runs against the text | 2 fatal, 15 that change a decision, 78 gaps, 29 on wording and names | `review-designs-scenarios.md` |

Neither ran anything. The first cites file and line and says which statements it read and which
it inferred. I have not re-opened the code behind each of its findings.

**The four that broke a design as written.**

| # | What was wrong | Corrected in |
| --- | --- | --- |
| 1 | An erased row came back through the engine's own merge: every way a row comes in keeps both sides' values, and a row with a delete mark and no values is also what "the delete arrived before the insert" looks like | 15.5: erased is a state in the record that no merge undoes, which is a new record format |
| 2 | Nothing carried by a neighbour could reach a device that had been away longer than the access lifetime, because records are exchanged only after a door that refuses such a device. Every "with no server in reach" claim about notices rested on it | 15.0: records before the door |
| 3 | Naming a hash in a row filed the file under that row's partition, which is the rule D44 threw out | 15.4: bytes are sent into a partition by someone who holds them |
| 4 | The server cannot know it was restored, so waiting five seconds for a device to prove it left a numbering watcher free to hand out numbers already used, in any organization whose phones were closed | 15.2: a restore is declared, and each organization listens first |

**What else changed.**

| First version | Why it did not hold | Now |
| --- | --- | --- |
| A new server key at every start, called additive | The author set grows for ever and cannot be dropped on devices. A database that goes back under a running process reused numbers anyway. One fixed key is compared at about 17 places | A new key only after an unclean stop; numbers from memory; one function for "is this the server" (15.0) |
| Old builds kept syncing through second formats | Each one was a divergence or a second record per device | One protocol version (15.0) |
| A signing key could name its own successor | So can a thief | Only the recovery key replaces it (15.3) |
| One secret, also passed to scripts | A leak was remote control, and a rolling deploy could not replace a key held in one variable | Tokens for scripts; two keys during the overlap (15.3) |
| After a theft the old key and everything it signed were dropped | That included the record of every past server key, so the server's own history could not be judged | The server signs them again under the new key (15.3) |
| An erasure took effect at once and a restored server applied whatever came back | An erasure of the wrong organization, or with a stolen key, could not be undone | Hidden at once, destroyed after seven days, rescindable; a forged "server" refused (15.5) |
| Erasing a user removed their access records | Their other writes then had no author to be judged by, and devices disagreed by order of arrival | Every event they signed that is still in history is blanked, with the rows carried (15.5) |
| An erasure listed the events the server knew | An edit carried on a colleague's tablet stayed | A device removes every event it holds that touches an erased row (15.5) |
| "The server cannot read a sealed partition" | It makes and holds every key | It can, and has to be told to (15.5) |
| `writes: "server"` tables "sync on the first day with no change" | The schema refuses serial keys and `numeric` today, the guard refuses the app's own SQL, and child tables have no organization column | E5's types first; capture on; `partition.through` (15.6) |
| A "refused for good" write became a blank | An edit that arrived before its row's insert would have been blanked for ever | A third kind of waiting write (15.1) |
| A position and a query per room | An author's numbers run across rooms, so a room alone cannot say a run is whole | How far each author's whole run goes, kept across rooms (15.1) |
| A move was "two kinds of change" | Where a row is has no stamp and sits inside every fingerprint; a late edit refused in the source left devices that hold both partitions with different values; two owners could leave a row in two places | A stamped placement in the new record format; late edits answered in the destination; the leave written where a move lost (15.7) |
| `with: [blocks]` on a move | It named no relation, and a block added after the move was left behind | `follows` (15.5) |
| "What a device holds stays a list", so 31 places change nothing | Opening one more workspace fetched everything again; a device holding one workspace never heard a removal from the organization; two places were in the wrong class | Positions per held partition; governing rows travel; 27 and 8 places change (15.8) |
| A sealed workspace made offline stayed with its maker | By choice, and against the product's first rule | The maker hands the key to devices whose access covers it (15.8) |
| `backup: { maxAge }` | Read as "delete backups older than", and the text promised it did | `retention.recoverable`; backups are the provider's (15.2, 15.5) |
| Wi-Fi Direct; 256 KiB over Bluetooth | The repo has no Wi-Fi Direct, and 256 KiB rules out every camera photo | The links the repo has; the limit left to the phone trial (15.4) |

**Still open after this.** Said plainly, as before.

| What | State |
| --- | --- |
| The smaller findings | Each is answered in 15.17. 54 of the answers are decisions made there, marked **New**; 5 were withdrawn and their findings are open again (B8, C4, D9, O13, T10), and 6 were replaced by a different answer (A3, B6, F4, F7, O16, and 11) |
| Names | One pass is done (15.16). Seven words still have two meanings and are listed at its end. K9 is not done |
| Document columns | Handled where named (15.17, M8). A document whose history holds an erased person's text, in a row that stays, is cleared only if the `userData` entry names the column |
| Listen first | It trades an outage in each recovering organization for not acting on yesterday's truth. That trade is yours, and no experiment priced it |
| The engine work | E27 (the record format), E22 (folding on demand), E23 (rows as they stand), E32 (positions per partition) and E18 (the door) each change something every device and the Rust peer rely on. Each has a test that can fail in 15.12, and none has been tried |
| The other document | Records before the door is needed by `plan/api-redesign-rules.md` section 11 as well: a renewal carried by a neighbour to a device away longer than the lifetime does not work on the engine as built |
| The third review | A third reader went through 15.14 to 15.17 after they were written and found 5 that break a design, 14 that change a decision, 36 gaps and 15 on wording (`review-designs-third.md`). The 5 and the 14 are corrected in the text above: restriction no longer removes anything a device holds before the server has it; the erased and restricted states name the signed notice; `creator` is withdrawn; `userData` runs over kept rows; the server's keys no longer come from a counter a restore turns back. Of its 36 gaps, the ones about restriction and owners are folded into 15.14 and 15.15; about 20 others are not answered, and the corrected text has not been reviewed again |
| An owner's phone | 15.15's middle column is what the designs imply for a phone. It has no build step and no trial |
| Erasing part of a large event | B8: erasing one row that arrived in a 1,000-row adoption or import event carries the other 999 to every device. Not solved |
| A workspace a non-admin makes offline | D9: nothing tells the key holder to issue access for it when workspaces are the sign-in library's teams |
| An undeclared restore | 15.2 finds it only when a device proves it. What the server did before that is not prevented |

### 15.14 Restriction: keeping a record and not using it

Erasure is one duty. A second one is to keep data and stop using it: a clinic that must retain
notes for ten years after the patient has asked for them not to be used, a legal hold, an
account that is suspended and not yet deleted. 15.5 said this was not designed.

| Option | For | Against |
| --- | --- | --- |
| (a) A `restricted` column and a `read` rule | Nothing to build | A read rule over a row hides it from queries and leaves it on every device (H7) |
| (b) Seal the rows and withhold the key | Nothing leaves the log | The server cannot read, fold or watch a sealed kind, and it has to be chosen for the whole table in advance |
| (c) **The rows leave every device and the app's tables, and the server keeps them aside until the restriction is lifted** | The data is used by nobody and is still there | A fourth state for a kept row. Lifting sends the rows out again |

**Pick: (c).**

```ts
const restriction = (await server.restrict(
  { rows: { table: patients, where: eq(patients.id, patientId) } },   // or { user } or { partition }
  { reason: "retention: clinical records", until: tenYearsOn, then: "erase" },
)).unwrap();

await server.restrictions.read(restriction.id, { reason: "court order 2031/44" }); // the rows, and a log line
await server.restrictions.lift(restriction.id);
```

**Restriction never destroys work.** The first version of this section had devices remove the
rows "as they do in an erasure". The third reviewer showed what that does: a nurse's unsent edit,
or a crew's unsynced day in a suspended organization, would be destroyed by an act that is
supposed to be reversible, and a legal hold would destroy what it exists to keep. So:

- **On a device**, a restricted row is put out of use at once: in no query, on no screen, sent
  to no other device. Everything the device holds for it stays, locked: the events, its own
  unsent writes, the files.
- The device **hands the key holder whatever the key holder lacks**: its unsent writes and any
  event the server never saw. The key holder files them with the held rows and signs for them.
  Only then does the device remove its copy.
- **On the server** the rows, their kept records, their events and their files move out of the
  app's tables, the log and the file store into a holding table. Queries, `.http` routes,
  `.server()` handlers, file fetches and `server.watch` do not see them. `server.watch` delivers
  a `restricted` change with the key.
- **A row that other rows point at by a foreign key** cannot leave the app's table without
  breaking them. `restrict` refuses and names the constraint; `follows` (15.5) is how rows are
  said to go together.
- **A write stamped while a row was restricted** is refused with the reason `restricted`,
  whenever it arrives. A write stamped before, and handed over as above, is judged at the lift.
- **`lift`** moves everything back and judges the handed-over writes then. Devices take the
  rows again as rows as they stand, and `server.watch` delivers them as inserts.
- **An erasure of a restricted row wins over a lift**, whichever is stamped later: once
  destroyed it is not brought back.
- **`until` and `then`** make a restriction end by itself: lifted, or erased.
- **`{ user }`** uses the table entries of 15.5, now named `userData` (15.16). They are run over
  the kept rows, deleted ones included (15.5). For an entry with `clear`, the row stays, the
  column is emptied on every device, and the server holds the old value to put back.
- **`{ partition }`** marks the partition and every partition within it. Devices put it out of
  use, hand over what the server lacks, and then stop syncing it. Every call into it is refused.
  This is also what suspends an organization. The rows stay in the app's tables, so SQL the app
  runs itself still sees them.
- **In a kept row, "restricted" names the signed restriction**, as "erased" names the signed
  erasure (15.5). A device sets either state only when it holds that notice with the key
  holder's signature. Kept rows are not signed (`wire/src/checkpoint.ts:15`), so without this
  any peer could hand over rows marked erased and nothing would undo it.
- After a restore, restrictions made since the backup come back the way erasures do, and are
  applied before any device is served (15.2).

**With no server in reach.** Only a key holder can restrict or lift. On an owner's phone the
held rows are in the partition only the owners hold, so the second owner has them too; with one
owner they are on one phone, and losing it loses them.

**What it does not do.** A device that never comes back keeps its copy. A restricted partition's
rows stay visible to the app's own SQL.

### 15.15 A group that shares one key, and what each form can do

Section 5.9 offers three ways to run. 15.5 and 15.7 kept saying "the key holder", and a group
that shares one key has none.

| | A shared key | An owner's phone | A server |
| --- | --- | --- | --- |
| Who the key holder is | Nobody | The owners' phones | The server |
| Write, read, sync, files, presence | Yes | Yes | Yes |
| Rules judged on every device | Yes | Yes | Yes |
| Roles | One for everybody | Yes | Yes |
| Removing one device | Change the key for everyone | Yes | Yes |
| A write refused for good, and taken back out everywhere | No. Two devices that disagree stay disagreeing | When an owner's phone sees it. Two owners who refuse opposite writes: the later stamp wins | Yes |
| Erase, restrict | No. A delete leaves the values in every log | On an owner's phone. Another device asks by calling `client.erase`, which writes a request the owner's phone acts on | Yes |
| Move a row to another partition | No | When both partitions have the same owner; a request to move between two owners' groups is refused by the owner's phone that receives it | Yes |
| Trim history | No. The log grows | The owner's phone trims and signs the rows as they stand | Yes |
| A new device | Replays every event | Rows as they stand, from an owner | Rows as they stand |
| Replace a stolen key | Change the key for everyone | With the words | 15.3 |
| Adopt existing rows, import | Not applicable | Not applicable | Yes |

The owner's-phone column is what the designs of 15.0 to 15.14 imply for a phone. None of it has
a build step of its own yet; 15.12's steps are written for a server.

Why nobody can erase in a shared-key group: every device holds the same key, so "the key holder
signed it" would be true of an erasure made by any of them, and an erasure cannot be undone.

What this changes in 5.9:

- The shared-key form says what it cannot do.
- `createClient` with a shared key and a rule that reads the row writes a warning: two devices
  can judge such a write differently by the order things arrive in, and nothing corrects it.
- **The words are shown once, when a group is made** (`access.create` returns them).
  `access.backup` goes: a call that can print the recovery key at any time means the recovery
  key is on the phone.
- **Adding an owner needs the words**: `access.addOwner(group, userId, { words })`. A second
  owner is a second signing key, and 15.3 lets only the recovery key change the set of signing
  keys. Otherwise a thief holding one owner's phone could add an owner of their own.
- **`access.restore(words)`** on a new phone makes a new signing key and replaces the lost
  one, so the new phone never numbers its writes where the old one left off.
  `access.replaceKey(group, { words, stolen, since })` is 15.3's stolen case. With one owner
  there is no record of issued access left to judge by, and a record the stolen key signed
  proves nothing; the owner confirms each member in person again.
- **A shared-key group can become an owner's group.** `client.access.own(group)` on one device
  writes a claim under the shared key, which every device in the group receives, and shows the
  words once. Nobody is bound by it: each device moves over by accepting an invite. If two
  devices claim, every device shows both and the people choose. A device that never accepts
  keeps the shared key, stops syncing with the rest, and reads `group-moved` in its status. The
  owner signs the rows as they stand at once, because the history holds writes by devices that
  hold no access from the owner.

### 15.16 Names, in one pass

Every name section 15 puts in front of an app developer or an operator, checked against section
4's rule (one word per thing, one thing per word) and against the words section 4 retired.

**Renamed.**

| Was | Now | Why |
| --- | --- | --- |
| `WriteStatus.server: "held"` | `"waiting"`, with `reason` | `heldBy` already means "has a copy" |
| Server option `files` | `fileStore` | `files` was a table setting, a server option, a client option, two namespaces, a handler field and a count |
| Table entry `erase`, with `user` | `userData`, with `subject` | It says which rows and columns are a person's; `erase`, `restrict` and `export` read it. Inside it the person is `subject`, because `user` means the caller everywhere else (D-14) |
| `backup: { maxAge }`, then `retention.restore` | `retention.recoverable` | How long a write the server accepted can still be got back from devices. It deletes no backup |
| `useFile` status `not-here` | `not-fetched` | It sat beside `unavailable` |
| `client.hold(partition)` | `client.keep(partition)` | Section 4 retired "hold" |
| `server.partitions.remove` | `server.erase({ partition })` | Two calls for "this organization is gone" |
| `access.backup(owned)` | the words `access.create` returns | 15.15 |
| `outsideWrites: "capture"` | `sqlWrites: "sync"` or `"refuse"` | What happens to a write other code makes with plain SQL. `"sync"` is the default for a `writes: "server"` table, `"refuse"` for a table devices write |
| `import(…, { id })` | `{ job }` | `id` read as a row's id |
| `erasure.devices: { told, waiting }` | `{ heard, notYet, ended }` | `ended` is devices whose access has run out |
| "root key" | "signing key" | Two words for one key |
| "taking in" | "adopt" | The command was `adopt` |
| `bunx syncmesh settle` | `bunx syncmesh resolve` | `settled` already means "the server agrees" in 5.6 and 5.11 |

**Kept, with the meaning fixed.**

| Name | Means | Note |
| --- | --- | --- |
| `writes: "server"` | Who may write the table | Beside `visibility: "server"`, which is who decides what each device is sent |
| `follows: { table, column }` | This row goes where that row goes | |
| `allow.move`, and `to` in a rule | Who may move a row, and where it is going | Not a required operation: a table with none cannot be moved |
| `organization.withId(id)`, `workspace.withId({ organizationId, workspaceId })` | One partition, by its ids | |
| `partition: organization.through(table, column)` | The partition of the row this one points at | Server-written tables only |
| `limits` | Every size limit, on the server and on the client: `limits.file`, `limits.write`, `limits.files.onDevice`, `limits.files.perOrganization`, `limits.carry` | 5.5 gains `limits` as a client option. Sizes are bytes; `MB`, `GB`, `FileRef` and `fileRef()` are exported from `syncmesh`, which 5.1 has to list |
| `retention.history` | How long the server keeps events | |
| `review: true`, `files.approve(ref)` | A file column that waits for the server's say | `useFile` reads `awaiting-review` meanwhile |
| `openSealed: true` | The server may open a sealed partition for this one erasure | For `rows` and for `user` |
| `duringRecovery: "serve"` | This procedure answers while its organization recovers | |
| `connectServer({ url, token })`, `SYNCMESH_TOKEN` | A script's way in | |
| `SYNCMESH_SECRET`, `secret: signer({ sign, publicKey, unwrap })` | The signing key, or a key service | Section 1's count of environment variables becomes one in production |

**Every other call and option section 15 adds**, so that none is missed: `server.erase`,
`server.erasures.get`, `rescind`; `server.restrict`, `server.restrictions.read`, `lift`;
`server.export`; `server.import` with `job`, `onError`, `pace`; `server.devices.list`, `forget`;
`server.files.remove` with `block`; `client.erase`, `client.restrict`, `client.moves.pending`,
`client.files.fits`, `client.auth.acceptKeys`, `client.access.own`, `addOwner`, `restore`,
`replaceKey`; on a file column `maxBytes`, `accept`, `fetch`, `review`, and `preview` in a
`FileRef`; on an erasure `after`; on a restriction `until`, `then`, `reason`.

**The tags of a write's status**, in one list for 5.7. With `waiting`: `access`,
`unknown-table`, `row-not-arrived`, `move-pending`, `clock-ahead`. With `refused` or
`corrected`: the rule that refused it, `erased`, `restricted`, `moved`, `replaced`, `fork`,
`lost`, `conflict`. While an organization recovers after a restore a write reads `not-reached`,
not `waiting`: the server is not sending answers.

**What a handler is handed**: `{ input, db, user, device, files, move, callId }`, and
`database` for a `.server()` body. 5.3 lists four of these and has to list all.

**`client.status`**, the whole list: `opening`, `signed-out`, `offline`, `catching-up`,
`up-to-date`, `blocked`, `update-needed` (H29), `keys-changed` (15.3), `fork` (a second device
is writing under this device's key), `group-moved` (15.15), with a sentence each, and beside it
a storage line (H25) and the count of files only this device has (15.4).

**The commands.**

| Command | Does | Reaches |
| --- | --- | --- |
| `bunx syncmesh generate` | syncmesh's own tables as a Drizzle schema file | no server |
| `bunx syncmesh secret` | Makes `SYNCMESH_SECRET` and prints the words | nothing |
| `bunx syncmesh secret rotate`, `--stolen --since`, `--dry-run` | Writes one record of the replacement and prints the new value. The running server does the rest: signing access again, judging again. `status` shows how far it is | the database |
| `bunx syncmesh secret reset` | The case with no words: new keys that every device has to accept | the database, with the server stopped |
| `bunx syncmesh token` | A token for a script | the database |
| `bunx syncmesh status`, `--json` | Recovery, adoption, a key replacement, budgets | the running server |
| `bunx syncmesh adopt --dry-run`, `--check` | What adoption would do; rows that appeared later with no kept row | the database |
| `bunx syncmesh restored --backup-time`, `--release` | Declares a restore; releases an organization | the database before start; the running server after |
| `bunx syncmesh resolve` | Resolves a mismatch a restore left | the running server |
| `bunx syncmesh pause`, `resume` | Puts an organization, or all, into listening first by hand | the running server |
| `bunx syncmesh detach` | Makes a copy of a database its own | the database, with the server stopped |
| `bunx syncmesh files move` | Copies files from the database to a bucket or back | the running server |

A command that reaches the running server calls the process that owns sync through
`connectServer`, with a token, and never becomes that process.

**Words that stay in this document and the engine**: blank, notice, kept row, trim floor, mesh
id. "Key holder" is this document's word for "the server, or an owner's phone"; a sentence the
app shows says which. 15.3 still says "grant" and "enrolment", which section 4 retired for
"access" and for nothing; the app never sees them there.

**Not resolved by this pass.** These each give one word two meanings, and I have not picked
replacements:

| Word | The meanings |
| --- | --- |
| `since`, `until` | A time in `restrict`, `rotate --since`, `replaceKey`. A version number in `.http({ since, until })` (5.3) |
| recover | `client.recovery` (what is stuck on a device); an organization recovering after a restore; the recovery key; `retention.recoverable` |
| owner | A role in `ranked("owner", …)`; an owner's phone; the process that owns sync (5.4) |
| `keep`, `release` | `client.keep(partition)` starts syncing it; `client.files.keep(ref)` exempts a file from the budget. `release` is also `restored --release`, and "a release" of the app |
| `server` | The app's backend; a value of `writes` and of `visibility` |
| `files` | The namespace, and the table setting |
| "group" | 15.15's `access.own(group)`; 5.9's calls take a partition |

### 15.17 The smaller findings, each answered

The two reviews of this section's first version made 165 findings. 15.13 lists the ones that
changed a design. This table answers the others, by their id in the review file. "15.x" means
the text there says it. A row that starts **New** is a decision made here and nowhere else. A
third reviewer then went through these rows; **Withdrawn** means that review showed the answer
did not hold, and the finding is open again.

**From the scenarios review: files (A), the clinic (B), the existing app (C).**

| # | Answer |
| --- | --- |
| A1 | 15.4: the links the repo has, and `slow-link`. **New:** a `FileRef` may carry `preview`, a second file of at most 64 KiB that the app makes and that is fetched with the row over any link |
| A2 | 15.4: `fits`, and `limits.file`. **New:** `put` returns when the bytes are hashed, and takes `onProgress` and a signal to cancel. It always copies; `{ move: true }` moves the file into the store, so the app's own path is gone and the bytes cannot change behind the hash. `FileError` tags: `TooLarge`, `NoSpace`, `Unreadable`, `Cancelled` from `put`; `TypeNotAccepted` from `fits` |
| A3 | 15.4: one source per transfer. **New:** when bytes do not match, the receiver tells the sender which file failed, the sender checks its own copy and stops offering it. Devices of the same user are not asked for files again until they reconnect; the server is never banned. A list of chunk hashes in the reference is the way to find a bad sender after 256 KiB; not taken, because it makes every reference larger |
| A4 | **New:** the budget counts fetched files only. A device's own unsent files are outside it, and `client.status` gives the bytes of both |
| A5 | 15.4: the write's status counts its files, and the waits include the bytes |
| A6 | 15.4: a device keeps a let-go file. The numbers disagreed across the section; the rule is one: until the write that let it go is accepted and past the undo depth, and no device clock is read |
| A7 | 15.4: released once no row names it and the write that removed the reference is accepted |
| A8 | 15.4: in a private window files are fetched only when asked for, and the status warns |
| A9 | **New:** a device that holds a file in a partition sends it when a live row names it and the server lacks it, whoever made it |
| A10 | 15.16. **New:** a `jsonb` column is allowed in a synced table; section 14's table has to say so |
| B1 | 15.5: `openSealed` |
| B2 | 15.5: a device removes by key, not by list; values leave the refused list. Not closed: `write.changes` of earlier writes in `client.writes` still hold the rows as written, and a device's queued procedure inputs are not in 15.5's list |
| B3 | 15.5: a row that follows an erased row and arrives later goes too. A row not declared to follow anything is not caught |
| B4 | 15.5: followers make one patient one erasure. **New:** `rows` also takes a list of tables, as one erasure with one id |
| B5 | **New:** erasing a user sends a notice naming their device keys, to the devices of the partitions those keys ever wrote in, which the server knows from its log. Those nodes drop the user's access records and treat any later event from those keys as erased. The notice is kept for good and belongs in 15.5's table of what is left. It relies on each user having their own device key, which H24's "one store per user per device" gives |
| B6 | **New:** each table's `userData` entry is run over the kept rows on the server, deleted rows and rows held aside included, and the result is grouped by partition. Running it over the app's table, as this row first said, misses deleted rows, whose values are still in every kept row |
| B7 | 15.5: `clear` gives the value per column. **New:** the value has to pass the table's `check` and the column's `NOT NULL`; `clear: { authorName: null }` in 15.5's sample is wrong for a column that is `notNull` and should read `"Former member"`. A stale device that writes a whole row back does not bring the old value: only columns that changed are in an event (`storage/src/capture.ts:227-236`) |
| B8 | **Withdrawn.** Moving the trim floor instead of carrying rows makes every device that is not fully current fetch the whole partition again, and a user erasure would do it in every partition they wrote in. Open: erasing rows that arrived in a 1,000-row event carries the other 999. Smaller adoption and import events bound it; the build has to price it |
| B9 | 15.5: `server.erasures.get(id)`. 15.16: `heard`, `notYet`, `ended`; 15.5's sample has to show `ended` |
| B10 | **New:** the change is `{ kind: "erased", table, key, columns? }`. A whole partition is one `{ kind: "partition-erased", partition }` to every watcher. A rescind or a lift delivers the rows as inserts. A document's updates and snapshots go with its row |
| B11 | **New:** a personal partition's id carries a count the server keeps, so a person who is erased and comes back under the same user id gets a new personal partition, not a retired one |
| C1 | 15.6: `through`, E5's types, capture on. **New:** a server-written table may have a plain foreign key to another server-written table. Not to one devices write: a device deleting the row it points at would fail the server's fold, which is H3 |
| C2 | 15.6, 15.16: `sqlWrites` |
| C3 | **New:** adoption and synced SQL writes record what the database already holds, carry a mark saying so, and are not judged by `check`. This contradicts the rules document, which says `check` binds every writer; that document has to make the exception or refuse it. The dry run counts the rows that fail each `check` |
| C4 | **Withdrawn.** `whenEmpty: everyone` would put one table in two kinds of partition, and plain SQL could move a row between them. Open: rows with an empty partition column stay unplaced |
| C5 | **New:** two releases. The first adds the write rules while the table still says `writes: "server"`. The second removes it, once builds older than the first are below the lowest version the server lets write (H29's `update-needed`). If the key cannot be made on a device it is a new table and a copy |
| C6 | **New:** import is "the file wins": a key that exists is overwritten, so running a file again also overwrites edits made since. `onError: "skip"` lists bad rows and goes on; the result and the error both say how many rows went in. Rows missing from the file are not removed. `pace` sets the share of the writer it may take |

**Workspaces and moves (D), no server (E), one server for many (F).**

| # | Answer |
| --- | --- |
| D1 | 15.5, 15.7: `follows` |
| D2 | **New:** a move request is a row in a reserved table that every device in the partition holds. `client.moves.pending(table)` is a live read of them. A second request for the same row replaces the first, which then reads `refused` with the reason `replaced`. A large move arrives in parts; the row shows when its own part is in and its followers as theirs arrive, and it stays in `pending` until the last |
| D3 | 15.6: deleting a page is one change; its blocks follow |
| D4 | 15.8: the example is corrected. **New:** a device also carries writes of partitions its access covers and it has not opened, up to `limits.carry`, and passes them on. This is a second store of events the carrier cannot judge, with its own positions; it says on the wire that it carries them; it drops the newest first, per author, with a share per author; it signs for nothing; and it scans what it carries for erased and restricted rows. Sized in E34 |
| D5 | 15.8: the maker hands the key to devices whose access covers the workspace |
| D6 | **New:** the server has one more key, for unwrapping, derived from the secret and the same across starts. 15.3's table of keys has to list it. After a theft the thief can open every key that was wrapped to it, so a stolen replacement also starts a new key for every sealed partition |
| D7 | 15.8: the list of what a sealed partition cannot do |
| D8 | 15.8: both apply. Giving a role below the inherited one changes nothing, and nothing in syncmesh is asked when the sign-in library gives a role, so it cannot be refused there; `server.status` lists such memberships |
| D9 | **Withdrawn.** A `creator` rule would read a row a device may not hold, and a kept row does not record who inserted it. 15.8 stands as written: a workspace a non-admin makes offline is theirs alone until the key holder issues access. Open: who tells the key holder to, when workspaces are the sign-in library's teams |
| D10 | **New:** the keys of sealed partitions travel in a record of their own beside the access record they belong to. Any device may carry it; only the device it is wrapped to can open it |
| D11 | **New:** the original event becomes a blank with the reason `moved`. The author's write reads `corrected` with that reason and says where it was applied; its `partition` stays as written |
| E1 | 15.7: the leave is written where a move lost |
| E2, E3, E4, E6 | 15.15 |
| E5 | 15.15: with one owner, each member is confirmed in person again |
| E7 | 15.16. **New:** in an owner's group the `server` field of a write's status holds the owner's answer; 5.7 says the field is absent with no server and has to say this |
| F1 | 15.16: `waiting`, and the tags. **New:** `onCorrected` also fires when a write is blanked, erased or moved. In a sealed partition `accepted` means stored. 5.7's sentence "it changes afterwards in one way only" has to go |
| F2 | 15.1: over the budget the oldest is answered "send again later"; the budget is shared out per device |
| F3 | 15.1: organizations take turns and bulk work goes last |
| F4 | **New:** before the door a device sends only its device key, a signature, and a salted tag per partition, so two devices learn whether they share one and nothing else. The full record goes after the door. This corrects 15.0, which had the whole record go first: that would hand a stranger the user's id, name and every organization. What a phone advertises is a hint that saves a connection, not a control: the repo's advertisement has four bytes for it and anyone can send them |
| F5 | **New:** the process on the newest schema version takes over sync when both are running. A deploy is a clean stop with a seal, so the key carries over (15.0) |
| F6 | 15.0: one protocol version; the server's record is renewed while it runs |
| F7 | **New:** a device that finds its own numbers already taken, which the engine detects today (`engine/src/own-position.ts:44-56`), tells the server. The server answers those writes `refused` with the tag `fork`, and the device's status reads `fork`. Comparing two copies of one id, which this row first proposed, almost never happens: a device is sent only what is above its position |
| F8 | **New:** over WebSockets one connection per organization, as today. The HTTP-stream carrier (E13) carries every organization on one stream |

**The operator (O).**

| # | Answer |
| --- | --- |
| O1, O2 | 15.2: declared, and listening first. An undeclared restore is not covered by either |
| O3 | 15.2: `resolve`. **New:** access that came back for a user the sign-in tables no longer have is listed as a mismatch |
| O4 | **New:** each organization's line also says how many writes are known to be missing, whether watchers run, and how many rows name a file the server lacks |
| O5 | **New:** when an organization is released, every write proved lost and not returned is blanked with the reason `lost`. A proof for a blanked write proves nothing, so the same proof cannot start recovery again |
| O6 | 15.2: the call id. **New:** every `.server()` call's id and outcome is written to the log output |
| O7, O8, O9 | 15.3, 15.5 |
| O10 | **New:** `rotate --stolen --dry-run` gives the counts first. A missing record of issued access is rebuilt only from what the stolen key did not sign: the sign-in tables' memberships. A record the stolen key signed proves nothing about itself, whatever date it carries |
| O11 | 15.0 and 15.3, both corrected after the third review |
| O12 | 15.16: `secret reset`. **New:** `acceptKeys` needs a fresh sign-in. Writes made before are judged under the new access. The phone that has not accepted reads `keys-changed` |
| O13 | **Withdrawn.** Waiting for fresh access before dropping a stolen key keeps a key believed after it is known to be stolen. 15.3 stands: dropped at once. Whether a cut-off crew keeps applying each other's writes meanwhile is the rules document's R-8, which is yours |
| O14 | **New:** `status` after a replacement: how many devices have heard, which processes still run the old secret, how many writes were judged again and how many removed |
| O15 | 15.3: two keys in the variable |
| O16 | **New:** the secret holds a deployment id, signed into every access record and into the server's own record, and a device accepts neither from another deployment. This is D-10 as it was corrected in section 7. `secret` and `detach` each make a new one. Binding to a URL, which this row first proposed, did not hold: access records would still pass, and a change of domain would strand every device. A staging server given production's whole secret is still a second production |
| O17 | 15.16: `detach`. **New:** it makes a new mesh id and deployment id, drops events, devices, keys and access, keeps rows and adopts them again, applies erasures still in their seven days, keeps restrictions, and starts watchers at "now". File keys begin with the mesh id, which 15.4 has to say |
| O18 | **New:** a device's local copy is kept per mesh id |
| O19 | **New:** adoption walks one partition at a time, which needs an index on the partition column; the dry run says when there is none and estimates bytes and time |
| O20 | 15.6: a device reads `catching-up` for a table still being adopted |
| O21 | 15.6. **New:** the dry run also reports ids containing a slash and rows too large for one event. Triggers are installed with a lock timeout. Existing attachments are brought in by a server option, `adoptFiles`, that says how to read each one; adoption hashes them |
| O22 | 15.16: how each command connects |

**The attacker and the awkward user (T), consistency (K), still missing (M).**

| # | Answer |
| --- | --- |
| T1 | 15.4 |
| T2 | 15.4: a quota per organization. **New:** among files fetched from others, no one author's may take more than a quarter of a device's budget |
| T3 | 15.4. **New:** a file uploaded over HTTP that no row names within an hour is removed |
| T4, T5 | 15.5, 15.7 |
| T6 | **New:** `server.files.remove(ref, { block: true })` remembers the hash. An erasure blocks the hash of a file it removed only when no live row in that partition still names it |
| T7 | **New:** a signed link to the bucket lasts five minutes |
| T8 | 15.2: the server's signed statement. **New:** "seven days ago" is by the server's own clock of when it took each write in; one statement may move a device's floor forward by at most a day; and it is the only thing that lets a device drop an event. The engine's own compaction, which reads the device's clock (`engine/src/compaction.ts:171-208`), is not used on devices |
| T9 | **New:** a placement is stamped by the key holder when it acts. `--since` is compared with when the server took a write in. A device destroys erased rows when it holds the key holder's second notice saying so, not when its own clock says seven days have passed |
| T10 | **Withdrawn.** Binding a new rule only to writes made under a newer schema version lets any author skip it, because an event states its own version. A new or narrower `check` binds every write from the moment the server has it; a build that has not learned it has its writes refused and corrected. `syncmesh generate` warns when a rule is narrowed. **New:** the file store's layout has a version and a lock |
| T11 | A browser that clears its storage trusts on first use again. 15.3's limits have to say so |
| K1 to K25 | 15.10, 15.13, 15.16. K9 is not done: the text still uses "let go", "dropped", "released" and "removed" for a file leaving |
| M1, M2 | 15.4 |
| M3 | 15.5: export. 15.14: restriction |
| M4 | 15.0: the answer is signed and can be carried |
| M5 | **New:** `server.devices.list({ user?, organization? })` with when each was last seen, and `forget(device)` |
| M6 | 15.16: `pause` and `resume` |
| M7 | 15.8 |
| M8 | **New:** document columns: erased with their row; `clear` leaves current content and no history; a late edit to a moved row is refused; a move takes a snapshot; a restore brings updates back like any event. Adopting an existing rich-text column needs the document adapter on the server and is not designed |
| M9 | 15.4: `files move`. **New:** `fileStore` may be a function of the partition |
| M10 | **New:** `syncmesh/testing` gains `restoreTo(time)`, `rotateSecret()` and `userDataCoverage(schema)` |
| M11 | 15.15. Not covered: carrying a group's rows into a new group when the owner is lost with no words |
| M12 | **New:** `server.status` has a field for each: recovery, adoption, a key replacement, writes waiting against the budget, blanks kept, bytes of files per organization |
| M13 | 15.0: a blank for a refused write goes with history |

**From the review against the source**, the findings 15.13 does not already name.

| # | Answer |
| --- | --- |
| 4, 5 | 15.0: the server's record names no partitions and is renewed; one function reads it |
| 6, 7 | **New:** a server key's record is kept as long as any position names that key. With a new key only after an unclean stop there are few |
| 8 | 15.0, 15.15 |
| 9 | 15.0: one protocol version |
| 11 | **New:** a blank that reaches a device which applied the event removes the values that event wrote, which the device can tell because every value carries the stamp of the write that set it. Leaving those values out of the fingerprint, which this row first proposed, would hide a real difference: any later write makes the row live again with every old value |
| 13, 14, 15 | 15.1 |
| 16 | 15.2 step 6, for a declared restore only |
| 17, 18, 20 | 15.2 |
| 19 | 15.2's table. **New:** the queue of outside SQL writes records when each was committed, and `syncmesh restored` writes a marker into it, so writes queued before the backup are stamped with the backup's time and writes made after the restore with their own |
| 23, 24 | 15.3, 15.5 |
| 25, 26, 27 | 15.4 |
| 30, 31 | 15.5 |
| 33, 34 | 15.6 |
| 38 | 15.7 |
| 41 | 15.8: the corrected counts |
| 42 | Not needed with one protocol version |
