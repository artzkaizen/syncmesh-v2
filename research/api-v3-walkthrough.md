# The v3 surface, end to end: one app across every tier

Companion to `api-v3-surface.md`. Every API from §14's inventory appears here in a working
shape — full imports, every file of a small real app: a shop catalog where staff edit products
offline, room names must be globally unique, and the office corrects prices that fall below a
private supplier floor. Each tier is one file; the pipelines are traced at the end.

## 0. There is no relay tier

Two processes exist in this whole app: the phones and **one server**. The server is the relay
— "always-on peer that holds everything and exchanges with everyone" is just a description of
`createServer`. And extra carriers come free, because **every peer carries**: when phone A has
no internet but phone B is in BLE range, B stores A's signed events, issues the custody
receipt A's `remoteCopies` counts, and hands them to the server whenever B next connects.
A → B → server, and nobody deployed or configured anything called a relay. (A dedicated
dumb-carrier box, if an epic ever needs one, is a server started with less — deferred.)

## 1. `db/schema.ts` — the app's Drizzle, unchanged

```ts
import { integer, pgTable, text, uuid } from "drizzle-orm/pg-core";

export const products = pgTable("products", {
  id: uuid().primaryKey(),
  shopId: uuid().notNull(),
  name: text().notNull(),
  priceCents: integer().notNull(),
  createdBy: text().notNull(),
});

export const rooms = pgTable("rooms", {
  id: uuid().primaryKey(),
  shopId: uuid().notNull(),
  name: text().notNull().unique(),   // the global invariant the mesh cannot hold — §9 of the surface doc
});

// offline intent toward the server is DATA, not a queued RPC: a client-writable request row
export const nameRequests = pgTable("name_requests", {
  id: uuid().primaryKey(),
  shopId: uuid().notNull(),
  name: text().notNull(),
  status: text().notNull(),          // "pending" | "reserved" | "taken"
  roomId: uuid(),
});

// db/private.ts — server-only; never enters the manifest
export const supplierCosts = pgTable("supplier_costs", {
  productId: uuid().primaryKey(),
  minimumPriceCents: integer().notNull(),
});
```

## 2. `sync/schema.ts` — what sync needs, and only that

```ts
import { drizzleTable, syncSchema } from "@syncmesh/schema";

import { products, rooms } from "../db/schema";

export const schema = syncSchema({
  partitions: { shop: {} },
  roles: { shop: ["owner", "editor", "viewer"] },
  tables: {
    products: drizzleTable(products, {
      partition: "shop",
      id: { generate: "client" },
      immutable: ["id", "createdBy"],
      merge: { name: "lww", priceCents: "lww" },
      allow: ({ role }) => ({
        read: role("viewer"),
        insert: role("editor"),
        update: role("editor"),
        delete: role("owner"),
      }),
    }),
    // rooms fold too — everyone sees reserved names — but only the authority may create them,
    // because uniqueness is a global invariant: writes are gated (§0), reads replicate.
    rooms: drizzleTable(rooms, {
      partition: "shop",
      id: { generate: "client" },
      immutable: ["id", "shopId", "name"],
      allow: ({ role, authority }) => ({
        read: role("viewer"),
        insert: authority(),      // only events signed by trust.authority fold
        update: authority(),
        delete: authority(),
      }),
    }),
    // devices write the ask; only the server writes the answer
    nameRequests: drizzleTable(nameRequests, {
      partition: "shop",
      id: { generate: "client" },
      immutable: ["id", "shopId", "name"],
      merge: { status: "lww", roomId: "lww" },
      allow: ({ role, authority }) => ({
        read: role("viewer"),
        insert: role("editor"),
        update: authority(),
        delete: role("owner"),
      }),
    }),
  },
});
// Nothing is generated: this value derives schema.tables, schema.rows, schema.inputs and
// schema.manifest at construction; an unsupported column type fails right here, at boot.
```

## 3. `shared/procedures.ts` — ships in every bundle

```ts
import { mutation, query } from "@syncmesh/procedures";
import { and, asc, eq, like } from "drizzle-orm";
import { z } from "zod";

import { columns, syncOf } from "@syncmesh/client";

import { schema } from "../sync/schema";

const { inputs, tables } = schema;

export const productProcedures = {
  list: query
    .route({ method: "GET", path: "/products", tags: ["Products"] })
    .input(z.object({ shopId: z.string(), search: z.string().optional() }))
    .handler(({ input, db }) =>
      db
        .select({
          ...columns(tables.products),
          sync: syncOf(tables.products),             // row facts are columns — surface doc §5
        })
        .from(tables.products)
        .where(
          and(
            eq(tables.products.shopId, input.shopId),
            input.search === undefined
              ? undefined
              : like(tables.products.name, `%${input.search}%`),
          ),
        )
        .orderBy(asc(tables.products.name), asc(tables.products.id)),
    ),

  create: mutation
    .route({ method: "POST", path: "/products", tags: ["Products"] })
    .input(inputs.products.pick({ shopId: true, name: true, priceCents: true }))
    .handler(({ input, db, ids, principal }) =>
      db
        .insert(tables.products)
        .values({ id: ids.next(), ...input, createdBy: principal.accountId })
        .returning(),
    ),

  update: mutation
    .route({ method: "PATCH", path: "/products/{id}", tags: ["Products"] })
    .input(
      z.object({
        id: z.string(),
        patch: inputs.products.pick({ name: true, priceCents: true }).partial(),
      }),
    )
    .handler(({ input, db }) =>
      db
        .update(tables.products)
        .set(input.patch)
        .where(eq(tables.products.id, input.id))
        .returning(),
    ),
};

export const roomProcedures = {
  // a call this device cannot run: uniqueness needs the one total view. Online-only, honestly.
  reserveName: mutation
    .route({ method: "POST", path: "/room-names", tags: ["Rooms"] })
    .input(z.object({ shopId: z.string(), name: z.string().min(1) }))
    .output(z.object({ roomId: z.string() }))
    .errors({ NAME_TAKEN: { message: "That name is already reserved" } })
    .authority(),   // the terminal where the body would be: the authority has it

  // the offline path: the same intent, written as a row — events are already the queue
  request: mutation
    .input(inputs.nameRequests.pick({ shopId: true, name: true }))
    .handler(({ input, db, ids }) =>
      db
        .insert(tables.nameRequests)
        .values({ id: ids.next(), ...input, status: "pending" })
        .returning(),
    ),

  requests: query
    .input(z.object({ shopId: z.string() }))
    .handler(({ input, db }) =>
      db.select().from(tables.nameRequests).where(eq(tables.nameRequests.shopId, input.shopId)),
    ),
};

export const router = { products: productProcedures, rooms: roomProcedures };
```

## 4. `client/runtime.ts` — the only wiring file the app has

```ts
import { createClient, sqlite } from "@syncmesh/client";
import { ble, webSocket } from "@syncmesh/transports";

import { schema } from "../sync/schema";
import { router } from "../shared/procedures";
import { sessionProvider } from "./session";      // the app's sign-in: tokens, account, refresh
import { AUTHORITY_ID, ISSUER_ID, SERVER_URL } from "./config"; // shipped, identical on every peer

export const client = await createClient({
  schema,
  procedures: router,
  storage: sqlite(),
  auth: sessionProvider,
  trust: { issuer: ISSUER_ID, authority: AUTHORITY_ID },
  transports: [
    ble({ id: "nearby" }),
    webSocket({ id: "internet", bootstrap: [SERVER_URL] }),
  ],
});
```

## 5. `app/ProductsScreen.tsx` — every read/write pattern in one screen

```tsx
import { useCan, useOperation, useQuery } from "@syncmesh/react";
import { useState } from "react";

import { schema } from "../sync/schema";
import { client } from "../client/runtime";

const { tables } = schema;

export function ProductsScreen({ shopId }: { shopId: string | undefined }) {
  // conditional query: no shop selected yet → disabled, not crashed
  const { data, status, isReady, isEnabled, coverage, error } = useQuery(
    shopId ? client.products.list({ shopId }) : undefined,
  );
  const mayCreate = useCan(client.$can.insert(tables.products));

  if (!isEnabled) return <PickAShop />;
  if (status === "error") return <Failed error={error} />;
  if (!isReady) return <Spinner />;
  if (data.length === 0)
    // isReady ≠ caught up: local store answered instantly; has the server?
    return coverage.kind === "caught-up" ? <NoProducts /> : <StillSyncing />;

  return (
    <>
      {data.map((product) => (
        <Row key={product.id} product={product}>
          {/* the sync fact came in as a column the handler selected — no per-row hooks */}
          <SyncBadge state={product.sync} />
        </Row>
      ))}
      {mayCreate && <NewProduct shopId={shopId} />}
    </>
  );
}

function NewProduct({ shopId }: { shopId: string }) {
  const [name, setName] = useState("");

  const create = () => {
    // a write is a statement — the list above updates via its own subscription,
    // and the row's `sync` column walks local → delivered → remote as acks land
    client.products.create({ shopId, name, priceCents: 4900 });
    setName("");
  };

  return <ProductForm name={name} onName={setName} onSubmit={create} />;
}

// the rare gated flow: create-then-navigate must know the commit happened
export async function createAndOpen(shopId: string, name: string) {
  const saved = await client.products.create({ shopId, name, priceCents: 4900 }).committed;
  if (saved.isErr()) return toast(saved.error.message); // draft kept, no saved indicator
  navigate(`/products/${saved.value.data[0].id}`);
}

// a detail view that outlives the promise: the operation record, restart-proof
export function WritePanel({ operationId }: { operationId: OperationId }) {
  const op = useOperation(client.$operations.get(operationId));
  return (
    <>
      <Copies met={op.replication.targetMet} receipts={op.replication.receipts.length} />
      {op.correction && <Overruled reason={op.correction.reason} />}
      {op.blockers.map((issue) => (
        <Blocked key={issue.kind} issue={issue} />
      ))}
    </>
  );
}
```

## 6. `app/rooms.tsx` — the `.authority()` call, both weathers

```tsx
import { client } from "../client/runtime";

export async function reserveRoom(shopId: string, name: string) {
  const asked = await client.rooms.reserveName({ shopId, name });
  if (asked.isOk()) return navigate(`/rooms/${asked.value.roomId}`);   // instant, online
  if (asked.error.kind !== "unreachable") return toast(asked.error.message); // NAME_TAKEN, typed

  // offline: the same intent becomes a ROW — it travels like any event, even via phone B,
  // and the server's answer folds back as data (§9's watch writes status + roomId)
  client.rooms.request({ shopId, name });
  navigate("/rooms/pending");
}

// the pending screen is an ordinary query over the request rows — no special machinery
export function PendingNames({ shopId }: { shopId: string }) {
  const { data, isReady } = useQuery(client.rooms.requests({ shopId }));
  if (!isReady) return <Spinner />;
  return data.map((r) => <RequestRow key={r.id} name={r.name} status={r.status} />);
}
```

## 7. `app/collection.ts` — the TanStack DB face of the same query

```ts
import { createCollection, useLiveQuery } from "@tanstack/react-db";
import { syncmeshCollection } from "@syncmesh/tanstack-db";

import { client } from "../client/runtime";

export const productsFor = (shopId: string) =>
  createCollection(
    // new shopId ⇒ new descriptor key ⇒ new collection: dynamic scope for free
    syncmeshCollection(client.products.list({ shopId }), {
      onInsert: ({ transaction }) =>
        client.products.create(rowOf(transaction)).committed, // non-optimistic passthrough
    }),
  );

export function useProducts(shopId: string) {
  return useLiveQuery(productsFor(shopId)); // TanStack's own hook, unwrapped and unwrapped only
}
```

## 8. `app/AdmitDevice.tsx` — grants: how a phone joins at all

```tsx
import { useQuery } from "@syncmesh/react";

import { client } from "../client/runtime";

// on the NEW phone: ask on every available link, then wait for the door to open
export function JoinShop({ invite }: { invite: string }) {
  client.$grants.request(invite);
  const health = useStatus(client.$status); // "local-ready" → writes work; folded by no one yet
  return <Waiting health={health} />;
}

// on the OWNER's phone (it holds the issuer key): the other side of the door
export function ApproveDevice({ ask }: { ask: GrantRequest }) {
  const approve = () =>
    client.$grants.issue({ device: ask.device, partitions: [ask.partition], role: "editor" });
  return <Approve who={ask} onApprove={approve} />;
}
```

## 9. `server/rooms.server.ts` — the bodies, fenced by the file name

```ts
// the *.server.ts suffix is bundler-enforced: a client import fails resolution
import type { AuthorityHandlers } from "@syncmesh/server";
import { watch } from "@syncmesh/server";
import { eq, lt } from "drizzle-orm";

import { supplierCosts } from "../db/private";
import { schema } from "../sync/schema";
import { router } from "../shared/procedures";

const { tables } = schema;

// the router's .authority() leaves, mirrored — a missing or drifted body is a compile error here
export const handlers = {
  rooms: {
    reserveName: async ({ input, db, ids, errors }) => {
      const inserted = await db
        .insert(tables.rooms)
        .values({ id: ids.next(), shopId: input.shopId, name: input.name })
        .onConflictDoNothing()
        .returning();
      const room = inserted[0];
      if (room === undefined) throw errors.NAME_TAKEN();
      return { roomId: room.id }; // the accepted row also folds outward — every phone sees it
    },
  },
} satisfies AuthorityHandlers<typeof router>;

// the watchdog: detection is a subscription over STATE, enforcement is a correction.
// Keyed by data, not by procedure — a violation can be born in a merge with no call to blame.
export const priceFloor = watch(
  ({ db }) =>
    db
      .select({ id: tables.products.id, floor: supplierCosts.minimumPriceCents })
      .from(tables.products)
      .innerJoin(supplierCosts, eq(supplierCosts.productId, tables.products.id))
      .where(lt(tables.products.priceCents, supplierCosts.minimumPriceCents)),
  async ({ rows, api }) => {
    for (const hit of rows)
      api.products.update(
        { id: hit.id, patch: { priceCents: hit.floor } },
        { reason: "That price is below the allowed minimum" },
      );
  },
);

// the request rows' answerer: the same watch primitive — detect pending intent, write back
export const answerNameRequests = watch(
  ({ db }) =>
    db.select().from(tables.nameRequests).where(eq(tables.nameRequests.status, "pending")),
  async ({ rows, api }) => {
    for (const ask of rows) {
      const reserved = await tryReserve(api, ask);  // insert room; the unique constraint decides
      api.nameRequests.answer({
        id: ask.id,
        patch: reserved.isOk()
          ? { status: "reserved", roomId: reserved.value.roomId }
          : { status: "taken" },
      }); // an authority write — folds back to every phone, including the one in the dead zone
    }
  },
);
```

## 10. `server/runtime.ts` — the authority

```ts
import { createServer, postgres } from "@syncmesh/server";
import { webSocketListener } from "@syncmesh/transports";

import { schema } from "../sync/schema";
import { router } from "../shared/procedures";
import { answerNameRequests, handlers, priceFloor } from "./rooms.server";
import { verifyCapability } from "./sessions";

export const server = await createServer({
  schema,
  procedures: router,
  handlers,                       // typed mirror of the router's .authority() leaves — checked above
  watchdogs: [priceFloor, answerNameRequests],
  storage: postgres(pool),                        // rls: reads are the caller's view by construction
  auth: (request) => verifyCapability(request),   // the HTTP door only → a principal
  transports: [webSocketListener()],              // the mesh door: handshake + grants, no auth()
});

export default server.fetch;                      // thin clients: same procedures over one POST
export const openapi = server.openapi({ title: "Catalog API", version: "1.0.0" });
```

## 11. The pipelines, traced

**A product is created offline (Tuesday, no signal).**
`client.products.create(...)` → input parsed synchronously → handler runs in one SQLite
transaction → event `(phoneA, 58)` + outbox + operation record commit together → the list's
subscription re-runs, the row appears with `sync: "local"`. Nothing was awaited.

**Phone A meets phone B over BLE (Wednesday — still no internet).**
Link authenticates → cursors exchanged → B lacks `(phoneA, 58)` → A streams it → B verifies
the envelope and A's grant, folds it into its own SQLite (its list updates too), stores the
signed bytes, and issues a custody receipt → on A, the row's `sync` flips to `"delivered"`
and `op.replication.receipts` counts B. B is now a carrier without being configured as
anything.

**B reaches the server (Thursday).**
The same exchange, one hop later: the server lacks `(phoneA, 58)`, B has it → server verifies
signature, grants, `allow`, immutables → folds the cells into Postgres through the schema's
mapping — no handler runs (§9 of the surface doc, fold not replay) → acks propagate on each
peer's next exchange → the row reads `"remote"` on phone A, whose author was offline for the
entire journey.

**The price was below the floor.**
The fold changed `products` → the watchdog's detection query re-runs → one hit → the server
writes the correction with its reason → that event folds outward like any other → every
phone's row updates to the corrected price like any remote write, and on the **author's**
device the Tuesday operation record shows `correction: { by, reason }` — which is where the
"changed by the office" notice renders (`WritePanel`, §5). Nobody was rejected; the log kept
the original intent.

**A room name is reserved from a dead zone.**
First, the case that is *not* a dead zone: if phone B is in BLE range **and currently has
internet**, B is a live bridge — `reserveName` simply succeeds, forwarded A → B → server and
answered server → B → A in seconds, sealed end to end so B carries envelopes it can neither
read nor fake. A true dead zone is when no such path exists:
`client.rooms.reserveName(...)` fails now, typed as unreachable — a server call does not
pretend. The app writes the intent instead: `client.rooms.request(...)` → an ordinary event,
`sync: "local"` → carried A → B → server like every event → the server's
`answerNameRequests` watch sees `status: "pending"`, tries the insert (the unique constraint
decides), and writes the answer as an authority update → the answer folds back along any
path → the pending screen's plain `useQuery` shows `"reserved"` on Thursday, though the phone
never met the server. No queued RPC, no second delivery system — the event pipeline did all
of it.

**A new phone joins.**
`$grants.request(invite)` on every link → the owner's phone answers `$grants.issue(...)` → the
grant folds → every peer now admits phoneB's events → phoneB is cursor zero, so its first
exchange streams history (or checkpoint + tail) → `coverage` climbs to `"caught-up"` and the
empty states stop hedging.

## 12. Shutdown, honestly

```ts
import { Temporal } from "@syncmesh/temporal";

const drained = await client.$flush();   // names any job that did not make it out
await client.$close({ within: Temporal.Duration.from({ seconds: 5 }) });
```

Not required for durability — every acknowledged write already committed — just polite to the
last batch in the outbox.
