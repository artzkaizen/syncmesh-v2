import "./dom.js";
import type { Write } from "@syncmesh/procedures/device";

import { createPlaintextVault } from "@syncmesh/client";
import { partition, ranked, sqlite, syncSchema } from "@syncmesh/procedures";
import { openClient } from "@syncmesh/procedures/device";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueGrant } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Suspense, act, createElement, useState } from "react";
import { z } from "zod";

import {
  SyncProvider,
  useCan,
  useDevices,
  usePresence,
  useQuery,
  useStatus,
  useSuspenseQuery,
  useWrite,
} from "../device/index.js";
import { mount } from "./mount.js";

const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
});
const organization = partition("organization", { roles: ranked("admin", "member") });
const schema = syncSchema({
  tables: {
    notes: {
      table: notes,
      partition: organization,
      allow: ({ user }) => ({
        read: user.role("member"),
        insert: user.role("member"),
        update: user.role("member"),
        delete: user.role("admin"),
      }),
    },
  },
});
const { query, mutation } = schema;
const procedures = {
  notes: {
    list: query.partition(organization).handler(({ db }) => db.select().from(notes)),
    add: mutation
      .partition(organization)
      .input(z.object({ id: z.string(), body: z.string().min(1) }))
      .handler(async ({ db, input }) => {
        await db.insert(notes).values({ id: input.id, body: input.body });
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

const issuer = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 50 + i)).unwrap();
const T0 = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000);

/** A signed-in device working in `acme`, with access to `globex` too. */
const device = async (server?: typeof issuer.peerId) => {
  const wiring = { vault: createPlaintextVault(), trust: { issuer: issuer.peerId } };
  if (server !== undefined) Object.assign(wiring, { server });
  const client = openClient(
    {
      schema,
      procedures,
      storage: sqlite({ driver: bunSqliteDriver(":memory:") }),
      clock: () => T0,
      log: () => undefined,
    },
    wiring,
  );
  const mesh = await client["~mesh"].opened;
  const grant = mesh.grants
    .register(
      issueGrant(issuer, {
        account: "ada",
        device: mesh.engine.peerId,
        role: "member",
        // SAFETY: test fixture partitions in the documented kind:id form
        partitions: ["organization:acme", "organization:globex"] as never,
        validFor: Temporal.Duration.from({ hours: 1 }),
        now: T0,
      }),
    )
    .unwrap();
  mesh.auth.update({ principal: grant, expiresAt: grant.expiresAt });
  client.active.set({ organizationId: "acme" });
  return client;
};

describe("hooks over a device's client, with no provider", () => {
  test("useQuery is live, follows the active partition, and skips with no call", async () => {
    const client = await device();
    const { api } = client;
    const seen: string[] = [];
    function List({ skip }: { readonly skip?: boolean }) {
      const read = useQuery(skip === true ? undefined : api.notes.list());
      seen.push(
        `${read.isPending ? "pending" : read.answered}:${read.data.map((n) => n.id).join()}`,
      );
      return null;
    }
    const { settle, root } = await mount(createElement(List));
    expect(seen.at(-1)).toMatch(/^(local|settled):$/);
    await act(async () => void (await api.notes.add({ id: "a1", body: "in acme" })).unwrap());
    await settle();
    expect(seen.at(-1)).toMatch(/:a1$/);
    // the person switches: the same call now means the other organization
    await act(async () => client.active.set({ organizationId: "globex" }));
    await settle();
    expect(seen.at(-1)).toMatch(/^(local|settled):$/);
    await act(async () => root.render(createElement(List, { skip: true })));
    await settle();
    expect(seen.at(-1)).toBe("pending:");
    await act(async () => root.unmount());
    await client.close();
  });

  test("useSuspenseQuery suspends until the device's copy answers", async () => {
    const client = await device();
    const { api } = client;
    (await api.notes.add({ id: "s1", body: "kept" })).unwrap();
    function List() {
      const { data, answered } = useSuspenseQuery(api.notes.list());
      return createElement("ul", { "data-answered": answered }, data.map((n) => n.id).join());
    }
    const tree = createElement(Suspense, { fallback: "waiting" }, createElement(List));
    const { container, settle, root } = await mount(tree);
    await settle();
    expect(container.textContent).toBe("s1");
    await act(async () => root.unmount());
    await client.close();
  });

  test("useCan asks the rules, and useWrite reads the status of the write it is handed", async () => {
    const client = await device();
    const { api } = client;
    (await api.notes.add({ id: "c1", body: "kept" })).unwrap();
    let add = async (): Promise<void> => undefined;
    const drawn: string[] = [];
    function Screen() {
      const mayAdd = useCan(api.notes.add.can({ id: "c2", body: "new" }));
      const mayRemove = useCan(api.notes.remove.can({ id: "c1" }));
      const [write, setWrite] = useState<Write<{ id: string }>>();
      const status = useWrite(write);
      add = async () => setWrite((await api.notes.add({ id: "c2", body: "new" })).unwrap());
      drawn.push(`${mayAdd}/${mayRemove}/${status?.server ?? "no write"}`);
      return null;
    }
    const { settle, root } = await mount(createElement(Screen));
    await settle();
    // a member may add and may not delete
    expect(drawn.at(-1)).toBe("true/false/no write");
    await act(() => add());
    await settle();
    expect(drawn.at(-1)).toBe("true/false/not-reached");
    await act(async () => root.unmount());
    await client.close();
  });

  test("useStatus, useDevices, usePresence and the optional SyncProvider", async () => {
    // a device that has a server to be signed in to
    const client = await device(issuer.peerId);
    const drawn: string[] = [];
    function Bar() {
      const status = useStatus(client);
      const devices = useDevices(client);
      const here = usePresence(undefined);
      drawn.push(`${status.state}/${devices.length}/${here.length}`);
      return createElement("p", null, status.message);
    }
    const gated = createElement(
      SyncProvider,
      { client, fallback: "opening", signedOut: "signed out" },
      createElement(Bar),
    );
    const { container, settle, root } = await mount(gated);
    await settle();
    expect(drawn.at(-1)).toBe("offline/0/0");
    expect(container.textContent).toContain("Reads and writes go on");
    // the session ends: the gate draws what it was given for nobody
    await act(() => client.auth.signOut());
    await settle();
    expect(client.auth.user).toBeUndefined();
    expect(container.textContent).toBe("signed out");
    await act(async () => root.unmount());
    await client.close();
  });
});
