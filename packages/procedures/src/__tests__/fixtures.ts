import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueGrant } from "@syncmesh/wire";
import { count, eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import type { Caller, HttpFace, LogEntry, ServerHandlers } from "../index.js";

import { createServer, everyone, partition, ranked, sqlite, syncSchema } from "../index.js";

/** True when `A` and `B` are the same type, not merely mutually assignable. */
export type Equal<A, B> =
  (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;

/** Compiles only when the argument type is `true`; the assertion is the type check itself. */
export const assertType = <_T extends true>() => undefined;

export const rooms = sqliteTable("rooms", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  name: text().notNull(),
  bookedBy: text().notNull(),
  bookedByName: text().notNull(),
});
export const notices = sqliteTable("notices", { id: text().primaryKey(), line: text().notNull() });

/**
 * The server's own node holds the top role, because an event it writes for a caller is its own
 * until an event can name the user it was written for (E2).
 */
export const organization = partition("organization", {
  roles: ranked("server", "owner", "admin", "member"),
});

export const schema = syncSchema({
  user: z.object({ name: z.string() }),
  tables: {
    rooms: {
      table: rooms,
      partition: organization,
      allow: ({ user, row, and, or, eq: is, changesOnly }) => ({
        read: user.role("member"),
        insert: or(
          user.role("server"),
          and(user.role("member"), is(row.bookedBy, user.id), is(row.bookedByName, user.name)),
        ),
        update: or(user.role("server"), and(is(row.bookedBy, user.id), changesOnly(row.name))),
        delete: user.role("admin"),
      }),
    },
    notices: { table: notices, partition: everyone },
  },
});

const { query, mutation } = schema;

const room = z.object({ id: z.string(), name: z.string().trim().min(1) });

export const procedures = {
  rooms: {
    list: query
      .partition(organization)
      .http({ method: "GET", path: "/organizations/{organizationId}/rooms" })
      .handler(({ db }) => db.select().from(rooms).orderBy(rooms.id)),
    add: mutation
      .partition(organization)
      .input(room)
      .output(z.object({ id: z.string() }))
      .http({ method: "POST", path: "/organizations/{organizationId}/rooms" })
      .handler(async ({ db, input, user }) => {
        await db
          .insert(rooms)
          .values({ id: input.id, name: input.name, bookedBy: user.id, bookedByName: user.name });
        return { id: input.id };
      }),
    remove: mutation
      .partition(organization)
      .input(z.object({ id: z.string() }))
      .handler(async ({ db, input }) => {
        await db.delete(rooms).where(eq(rooms.id, input.id));
      }),
    // only the server can say a name is free: it sees every room, whoever may read which
    reserve: mutation
      .partition(organization)
      .input(room)
      .output(z.object({ id: z.string(), visible: z.number(), all: z.number() }))
      .errors({ NameTaken: { message: "That name is already reserved" } })
      .server(),
  },
  notices: {
    latest: query.output(z.array(z.object({ id: z.string(), line: z.string() }))).server(),
    count: query
      .output(z.object({ notices: z.number() }))
      .public()
      .server(),
  },
};

export const handlers = {
  rooms: {
    reserve: async ({ input, db, database, user, errors }) => {
      const taken = await database.select().from(rooms).where(eq(rooms.name, input.name));
      if (taken.length > 0) throw errors.NameTaken();
      const [visible] = await db.select({ n: count() }).from(rooms);
      const [all] = await database.select({ n: count() }).from(rooms);
      await database
        .insert(rooms)
        .values({ id: input.id, name: input.name, bookedBy: user.id, bookedByName: user.name });
      return { id: input.id, visible: visible?.n ?? 0, all: all?.n ?? 0 };
    },
  },
  notices: {
    latest: async ({ database }) => database.select().from(notices),
    count: async ({ database, user }) => {
      const [held] = await database.select({ n: count() }).from(notices);
      return { notices: user === undefined ? 0 : (held?.n ?? 0) };
    },
  },
} satisfies ServerHandlers<typeof procedures>;

export const issuer = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 50 + i)).unwrap();
export const serverKey = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 90 + i)).unwrap();
export const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);

export const ACME = "acme";
export const GLOBEX = "globex";

/** Somebody the host's sign-in vouches for: a role in one organization, and their name. */
export const member = (name: string, role = "member", organizationId = ACME) =>
  ({
    account: name.toLowerCase(),
    role,
    claims: { name },
    partitions: [`organization:${organizationId}`],
  }) satisfies Caller;

export interface StartOptions {
  readonly http?: HttpFace;
  readonly log?: (entry: LogEntry) => void;
  /** Who a request to `server.handler` is from; absent, the `x-user` header names a member. */
  readonly authenticate?: (request: Request) => Caller | undefined;
}

/** Who a test request is from: `x-user: Ada` is the member Ada, and no header is nobody. */
export const byHeader = (request: Request): Caller | undefined => {
  const name = request.headers.get("x-user");
  return name === null ? undefined : member(name, request.headers.get("x-role") ?? "member");
};

/** The server: its own node holds the top role in the two organizations the tests use. */
export const startServer = async (options: StartOptions = {}) => {
  const built = {
    schema,
    procedures,
    handlers,
    identity: serverKey,
    now: () => T0,
    storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
    // its own key is the one that writes the tables every device holds
    trust: { issuer: issuer.peerId, authority: serverKey.peerId },
    authenticate: options.authenticate ?? byHeader,
  };
  if (options.http !== undefined) Object.assign(built, { http: options.http });
  if (options.log !== undefined) Object.assign(built, { log: options.log });
  const server = await createServer(built);
  server.mesh.grants
    .register(
      issueGrant(issuer, {
        account: "acct_server",
        device: serverKey.peerId,
        role: "server",
        // SAFETY: test fixture partitions in the documented kind:id form
        partitions: [`organization:${ACME}`, `organization:${GLOBEX}`] as never,
        validFor: Temporal.Duration.from({ hours: 1 }),
        now: T0,
      }),
    )
    .unwrap();
  return server;
};

/** A request as a caller without the client sends it. */
export const request = (
  method: string,
  path: string,
  sent: { readonly as?: string; readonly role?: string; readonly body?: object } = {},
) => {
  const headers = new Headers({ "content-type": "application/json" });
  if (sent.as !== undefined) headers.set("x-user", sent.as);
  if (sent.role !== undefined) headers.set("x-role", sent.role);
  const init = { method, headers };
  if (sent.body !== undefined) Object.assign(init, { body: JSON.stringify(sent.body) });
  return new Request(`http://server.test${path}`, init);
};
