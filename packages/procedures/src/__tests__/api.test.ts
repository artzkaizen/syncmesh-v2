import { sqlite } from "@syncmesh/client";
import { createMesh } from "@syncmesh/client/internal";
import { Result } from "@syncmesh/result";
import { ranked, partition, syncSchema, t } from "@syncmesh/schema";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueGrant } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import type { AuthorityLink } from "../api.js";

import { meshApi } from "../api.js";
import { ServerUnreachable, InputInvalid, NothingWritten } from "../errors.js";
import { inOrg, words } from "./words.js";

const { mutation, query } = words;

const book = sqliteTable("book", {
  id: text().primaryKey(),
  title: text().notNull(),
  shelf: text(),
});

const org = partition("org", { roles: ranked("owner", "member", "viewer") });
const schema = syncSchema({
  tables: {
    book: {
      columns: { id: t.text().primaryKey(), title: t.text(), shelf: t.text().nullable() },
      partition: org,
      allow: ({ role }) => ({ $default: role("member"), read: role("viewer") }),
    },
  },
});

const issuer = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 7 + i)).unwrap();
const device = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 70 + i)).unwrap();
const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);
const ORG = "acme";
const ACME = `org:${ORG}`;

/** The one surface an app touches: a read that has not run, and a write that is one event. */
const books = {
  list: query
    .partition(inOrg)
    // `orgId` is not decoration: scope is input, never construction (ch. 3), and this is where
    // the binding reads which replica the call is about
    .input(z.object({ shelf: z.string().optional() }))
    .handler(({ input, db }) =>
      input.shelf === undefined
        ? db.select().from(book)
        : db.select().from(book).where(eq(book.shelf, input.shelf)),
    ),

  create: mutation
    .partition(inOrg)
    .input(z.object({ id: z.string(), title: z.string().min(1) }))
    .handler(async ({ input, db }) => {
      await db.insert(book).values({ id: input.id, title: input.title });
      return { id: input.id };
    }),

  /** Idempotent by construction: the second tap stages nothing, which is the point (§2.7). */
  ensure: mutation
    .partition(inOrg)
    .input(z.object({ id: z.string(), title: z.string().min(1) }))
    .handler(async ({ input, db }) => {
      await db.insert(book).values({ id: input.id, title: input.title }).onConflictDoNothing();
      return { id: input.id };
    }),
};

/**
 * The server's half, as the app sees it: a path and two schemas. No handler, because a handler
 * here would be a handler in the app's bundle.
 */
const billing = {
  charge: mutation
    .input(z.object({ bookId: z.string(), cents: z.number().int().positive() }))
    .output(z.object({ receiptId: z.string() }))
    .server(),
};

const open = async (role: string | undefined) => {
  const mesh = (
    await createMesh({
      schema,
      identity: device,
      now: () => T0,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
      trust: { issuer: issuer.peerId },
    })
  ).unwrap();
  if (role !== undefined) {
    mesh.grants
      .register(
        issueGrant(issuer, {
          account: "acct_reader",
          device: device.peerId,
          role,
          // SAFETY: a test fixture instance in the documented kind:id form
          partitions: [ACME] as never,
          validFor: Temporal.Duration.from({ hours: 1 }),
          now: T0,
        }),
      )
      .unwrap();
  }
  return { mesh, api: meshApi({ ...mesh, self: device.peerId }, { books }) };
};

/** A mesh whose authority calls go to `link` instead of over HTTP. */
const withAuthority = async (link?: AuthorityLink) => {
  const { mesh } = await open("member");
  const options = link === undefined ? {} : { link };
  return { mesh, api: meshApi({ ...mesh, self: device.peerId }, { books, billing }, options) };
};

describe("api.books.* is the whole surface", () => {
  test("a query is inert until something runs it, and two identical asks share one key", async () => {
    const { mesh, api } = await open("member");
    const a = api.books.list({ orgId: ORG, shelf: "sci-fi" });
    const b = api.books.list({ orgId: ORG, shelf: "sci-fi" });
    const other = api.books.list({ orgId: ORG });

    // the public surface is `then`, alone; the rest rides the adapter key (book ch. 9)
    expect(Object.keys(a).sort()).toEqual(["then", "~mesh"]);
    expect(a["~mesh"].path).toBe("books.list");
    expect(a["~mesh"].key).toBe(b["~mesh"].key);
    expect(a["~mesh"].key).not.toBe(other["~mesh"].key);
    // nothing ran: the row a later create writes is not in any of them yet
    expect(await mesh.engine.eventsSince(new Map()).then((r) => r.unwrap().length)).toBe(0);
    await mesh.stop();
  });

  test("a mutation returns the event it became, and the query then sees the row", async () => {
    const { mesh, api } = await open("member");
    const created = await api.books.create({ orgId: ORG, id: "b1", title: "Dune" }).committed;

    expect(created.isOk()).toBe(true);
    const { eventId, data } = created.unwrap();
    expect(String(eventId)).toMatch(/^[0-9a-f]{64}-\d+$/);
    expect(data).toEqual({ id: "b1" });

    const rows = await api.books.list({ orgId: ORG })["~mesh"].run();
    expect(rows).toEqual([{ id: "b1", title: "Dune", shelf: null }]);
    await mesh.stop();
  });

  test("awaiting a read is a Result carrying the rows and their coverage", async () => {
    const { mesh, api } = await open("member");
    (await api.books.create({ orgId: ORG, id: "b1", title: "Dune" }).committed).unwrap();

    const answer = (await api.books.list({ orgId: ORG })).unwrap();
    expect(answer.data).toEqual([{ id: "b1", title: "Dune", shelf: null }]);
    // no transport is configured, so nothing beyond this device has spoken
    expect(answer.coverage.kind).toBe("local-only");
    await mesh.stop();
  });

  test("a read runs when it is awaited, never when it is built", async () => {
    const { mesh } = await open("member");
    let runs = 0;
    const counted = meshApi(
      { ...mesh, self: device.peerId },
      {
        books: {
          list: query.partition(inOrg).handler(({ db }) => {
            runs += 1;
            return db.select().from(book);
          }),
        },
      },
    );
    const call = counted.books.list({ orgId: ORG });
    expect(runs).toBe(0);
    await call;
    expect(runs).toBe(1);
    await call;
    expect(runs).toBe(2); // a descriptor is a question, not a cache: each await asks again
    await mesh.stop();
  });

  test("input the schema refuses is the awaited Err, not a throw", async () => {
    const { mesh, api } = await open("member");
    // SAFETY: the point of the test — an input `Api` would refuse at the type level, sent anyway
    const refused = await api.books.list({ orgId: ORG, shelf: 7 as never });
    expect(refused.isErr()).toBe(true);
    expect(refused.isErr() && refused.error).toBeInstanceOf(InputInvalid);
    await mesh.stop();
  });

  test("input the schema refuses is an Err, and writes nothing", async () => {
    const { mesh, api } = await open("member");
    const refused = await api.books.create({ orgId: ORG, id: "b2", title: "" }).committed;

    expect(refused.isErr()).toBe(true);
    expect(await mesh.engine.eventsSince(new Map()).then((r) => r.unwrap().length)).toBe(0);
    await mesh.stop();
  });

  test("a write the caller's rules deny is an Err, not a throw", async () => {
    const { mesh, api } = await open("viewer");
    const denied = await api.books.create({ orgId: ORG, id: "b3", title: "Dune" }).committed;

    expect(denied.isErr()).toBe(true);
    expect(await mesh.engine.eventsSince(new Map()).then((r) => r.unwrap().length)).toBe(0);
    await mesh.stop();
  });
});

describe("a call the device cannot run", () => {
  test("goes to the link, named by its path, with its input already validated", async () => {
    let calledPath = "";
    let calledInput: unknown = undefined;
    const { mesh, api } = await withAuthority(async (path, input) => {
      calledPath = path;
      calledInput = input;
      return Result.ok({ receiptId: "r1" });
    });

    const charged = await api.billing.charge({ bookId: "b1", cents: 500 });
    expect(charged.unwrap()).toEqual({ receiptId: "r1" });
    expect(calledPath).toBe("billing.charge");
    expect(calledInput).toEqual({ bookId: "b1", cents: 500 });
    await mesh.stop();
  });

  test("input the schema refuses never reaches the link", async () => {
    let called = false;
    const { mesh, api } = await withAuthority(async () => {
      called = true;
      return Result.ok({ receiptId: "never" });
    });

    const refused = await api.billing.charge({ bookId: "b1", cents: -1 });
    expect(refused.isErr()).toBe(true);
    expect(called).toBe(false);
    await mesh.stop();
  });

  test("with no link configured it fails as itself, rather than silently doing nothing", async () => {
    const { mesh, api } = await withAuthority();
    const nowhere = await api.billing.charge({ bookId: "b1", cents: 500 });

    expect(nowhere.isErr()).toBe(true);
    // the failure names the call, so "nothing happened" is never the diagnosis
    expect(nowhere.isErr() && nowhere.error.message).toContain("billing.charge");
    await mesh.stop();
  });

  test("the link's own failure is the caller's Err, not a throw", async () => {
    const { mesh, api } = await withAuthority(async () =>
      Result.err(new Error("the card was declined")),
    );
    const declined = await api.billing.charge({ bookId: "b1", cents: 500 });

    expect(declined.isErr()).toBe(true);
    await mesh.stop();
  });
});

/**
 * What this layer mints, it tags (§2.7). The wire half was already right — `wireError` sends
 * `{ _tag, message, ...fields }` and the client revives the declared class — but the failures
 * born on this side were bare `Error`s carrying prose.
 *
 * Asserted with `instanceof` rather than by reading `_tag`: `CallError` is `Error` at the top
 * on purpose (a handler may throw a class this package never heard of), so narrowing to the
 * class is what a caller actually does.
 */
describe("coverage on a read is a stable snapshot", () => {
  /**
   * `useSyncExternalStore` compares snapshots by reference. A mesh reached over a port
   * (`adapters/browser`) carries no `coverage`, and the first cut answered that with a fresh
   * `{ kind: "local-only" }` per call — "Maximum update depth exceeded" in the browser, and green
   * in every test, because every test mesh has coverage.
   */
  test("a mesh with no coverage answers with the same object every time", async () => {
    const { mesh } = await open("member");
    const { coverage: _dropped, ...bare } = mesh;
    const api = meshApi({ ...bare, self: device.peerId }, { books });
    const call = api.books.list({ orgId: ORG });
    expect(call["~mesh"].coverage()).toBe(call["~mesh"].coverage());
    expect(call["~mesh"].coverage().kind).toBe("local-only");
    void _dropped;
  });
});

describe("the failures this layer mints carry a tag", () => {
  const failure = <T>(result: { isErr: () => boolean; error?: Error } & T): Error | undefined =>
    result.isErr() ? result.error : undefined;

  test("NothingWritten: an idempotent mutation can finally report 'already done'", async () => {
    const { api } = await open("member");
    const first = await api.books.ensure({ orgId: ORG, id: "b1", title: "Dune" }).committed;
    expect(first.isOk()).toBe(true);

    // the second tap stages nothing — which used to come back as Err("wrote nothing"), making
    // idempotence unexpressible: a caller could not tell *already done* from *failed*
    const again = await api.books.ensure({ orgId: ORG, id: "b1", title: "Dune" }).committed;
    const error = failure(again);
    expect(error).toBeInstanceOf(NothingWritten);
    if (error instanceof NothingWritten) expect(error.path).toBe("books.ensure");
  });

  test("InputInvalid: a rejected input is a tag, not a TypeError carrying prose", async () => {
    const { api } = await open("member");
    const refused = await api.books.create({ orgId: ORG, id: "b2", title: "" }).committed;
    expect(failure(refused)).toBeInstanceOf(InputInvalid);
  });

  test("ServerUnreachable: a gate with no link fails now, typed, naming the path", async () => {
    const { api } = await withAuthority();
    const answered = await api.billing.charge({ bookId: "b1", cents: 500 });
    const error = failure(answered);
    expect(error).toBeInstanceOf(ServerUnreachable);
    if (error instanceof ServerUnreachable) expect(error.path).toBe("billing.charge");
  });
});
