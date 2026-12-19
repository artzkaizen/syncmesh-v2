import { expect, test } from "bun:test";
import { alias, pgSchema, pgTable, text } from "drizzle-orm/pg-core";

import {
  type Row,
  syncSchema,
  t,
  drizzleTable,
  shippedSchema,
  parseShippedSchema,
  formatShippedSchema,
  portableSchema,
  checkEvolution,
  databaseName,
} from "../index.js";
const messages = { columns: { id: t.text().primaryKey(), body: t.text() } };
const support = pgSchema("support").table("messages", {
  id: text().primaryKey(),
  body: text().notNull(),
});
const chat = pgSchema("chat").table("messages", {
  id: text().primaryKey(),
  body: text().notNull(),
});
test("module maps and imported Drizzle tables agree on identity and serialized metadata", async () => {
  const native = syncSchema({ schemas: { support: { messages }, chat: { messages } } });
  const imported = syncSchema({
    tables: { supportMessages: drizzleTable(support), chatMessages: drizzleTable(chat) },
  });
  expect(native.support.messages.columns.body.def.kind).toBe("text");
  expect(imported.chat.messages.columns.body.def.kind).toBe("text");
  expect(imported.support.messages).toBe(imported.tables.supportMessages);
  expect(String(native.chat.messages.name)).toBe("chat__messages");
  expect(databaseName(imported.support.messages)).toBe("support.messages");
  expect(shippedSchema(native)).toEqual(shippedSchema(imported));
  expect(parseShippedSchema(formatShippedSchema(shippedSchema(imported))).unwrap()).toEqual(
    shippedSchema(native),
  );
  expect(portableSchema(imported)).toEqual(portableSchema(native));
  const fixture = new URL("../../../../conformance/application-tables.json", import.meta.url);
  expect(portableSchema(native).tables).toEqual(await Bun.file(fixture).json());
});
test("default, legacy and public names are stable, collisions and moves fail", () => {
  const old = syncSchema({ tables: { messages } });
  const explicit = syncSchema({ schemas: { public: { messages } } });
  expect(shippedSchema(explicit)).toEqual(shippedSchema(old));
  expect(String(explicit.public.messages.name)).toBe("messages");
  const legacy = syncSchema({ tables: { support__messages: messages } });
  const next = syncSchema({ schemas: { support: { messages } }, schemaVersion: 2 });
  expect(checkEvolution(shippedSchema(legacy), next).isErr()).toBe(true);
  expect(() =>
    syncSchema({ tables: { support__messages: messages }, schemas: { support: { messages } } }),
  ).toThrow(/collision/);
  expect(() => syncSchema({ schemas: { chat: { messages: drizzleTable(support) } } })).toThrow(
    /support.messages/,
  );
  for (const bad of ["syncmesh", "entries", "pg_temp", "a__b", "a_", "a".repeat(55), "a.b"])
    expect(() => syncSchema({ schemas: { [bad]: { messages } } })).toThrow();
});

test("typed groups retain only the original columns, including imported entries", () => {
  const identity = { users: { columns: { id: t.text().primaryKey(), active: t.boolean() } } };
  const schema = syncSchema({
    tables: { supportInbox: drizzleTable(support) },
    schemas: { identity, chat: { messages: drizzleTable(chat) } },
  });
  const active: Row<typeof schema.identity.users> = { id: "1", active: true };
  const ticket: Row<typeof schema.support.messages> = { id: "1", body: "help" };
  expect(active.active).toBe(true);
  expect(ticket.body).toBe("help");
  // @ts-expect-error messages has no identity-only column
  expect(schema.support.messages.columns.active).toBeUndefined();
  // @ts-expect-error typed nested entries cannot be read from another schema
  expect(schema.identity.messages).toBeUndefined();
  const saved = formatShippedSchema(shippedSchema(schema));
  expect(parseShippedSchema(saved.replace("support.messages", "chat.messages")).isErr()).toBe(true);
});

test("qualified definitions reject ambiguous source components and enforce the identifier budget", () => {
  expect(() => drizzleTable(alias(chat, "other"))).toThrow(/alias/);
  const largest = "s".repeat(44);
  expect(
    databaseName(syncSchema({ schemas: { [largest]: { messages } } })[largest]!.messages),
  ).toBe(largest + ".messages");
  expect(() => syncSchema({ schemas: { [largest + "s"]: { messages } } })).toThrow(/54-byte/);
  expect(() => drizzleTable(pgTable("support.messages", { id: text().primaryKey() }))).toThrow(
    /separate/,
  );
  expect(() => syncSchema({ schemas: { support: { mail: drizzleTable(support) } } })).toThrow(
    /support.messages/,
  );
  expect(() =>
    syncSchema({ tables: { first: drizzleTable(support), second: drizzleTable(support) } }),
  ).toThrow(/collision/);
  expect(() =>
    syncSchema({ schemas: { support: { messages } }, dropped: ["support__messages"] }),
  ).toThrow(/dropped/);
});
