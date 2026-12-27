import type { Write } from "@syncmesh/procedures/device";

import { createPlaintextVault } from "@syncmesh/client";
import { partition, ranked, sqlite, syncSchema } from "@syncmesh/procedures";
import { openClient } from "@syncmesh/procedures/device";
import { bunSqliteDriver } from "@syncmesh/sqlite-bun";
import { blobHash } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueGrant } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { children, createComponent, createSignal } from "solid-js";
import { z } from "zod";

import {
  SyncProvider,
  createCan,
  createDevices,
  createDocument,
  createFile,
  createPresence,
  createQuery,
  createStatus,
  createWrite,
} from "../index.js";
import { mount } from "./mount.js";

const notes = sqliteTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  body: text().notNull(),
});
const organization = partition("organization", { roles: ranked("admin", "member") });
const schema = syncSchema({
  // the declaration of plan/api-redesign.md 5.8: a Standard Schema for the value
  presence: { typing: { partition: organization, value: z.object({ on: z.boolean() }) } },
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

describe("primitives over a device's client, with no provider", () => {
  test("createQuery is live, follows the active partition, and skips with no call", async () => {
    const client = await device();
    const { api } = client;
    const [skip, setSkip] = createSignal(false);
    const { value, settle, dispose } = await mount(() =>
      createQuery(() => (skip() ? undefined : api.notes.list())),
    );
    const shown = () => `${value.answered}:${value.data.map((note) => note.id).join()}`;
    expect(shown()).toMatch(/^(local|settled):$/);
    (await api.notes.add({ id: "a1", body: "in acme" })).unwrap();
    await settle();
    expect(shown()).toMatch(/:a1$/);
    // the person switches: the same call now means the other organization
    client.active.set({ organizationId: "globex" });
    await settle();
    expect(shown()).toMatch(/^(local|settled):$/);
    client.active.set({ organizationId: "acme" });
    await settle();
    expect(shown()).toMatch(/:a1$/);
    setSkip(true);
    await settle();
    expect(shown()).toBe("none:");
    dispose();
    await client.close();
  });

  test("createCan asks the rules, and createWrite reads the status of the write it is handed", async () => {
    const client = await device();
    const { api } = client;
    (await api.notes.add({ id: "c1", body: "kept" })).unwrap();
    const [write, setWrite] = createSignal<Write<unknown>>();
    const { value, settle, dispose } = await mount(() => ({
      add: createCan(() => api.notes.add.can({ id: "c2", body: "new" })),
      remove: createCan(() => api.notes.remove.can({ id: "c1" })),
      status: createWrite(write),
    }));
    await settle();
    expect(value.add()).toBe(true);
    // only an admin may delete
    expect(value.remove()).toBe(false);
    expect(value.status()).toBeUndefined();
    const made = (await api.notes.add({ id: "c2", body: "new" })).unwrap();
    setWrite(() => made);
    expect(value.status()).toMatchObject({ server: "not-reached" });
    dispose();
    await client.close();
  });

  test("createStatus, createDevices, createPresence and the optional SyncProvider", async () => {
    // a device that has a server to be signed in to
    const client = await device(issuer.peerId);
    const { value, settle, dispose } = await mount(() => ({
      status: createStatus(client),
      devices: createDevices(client),
      nobody: createPresence(() => undefined),
      here: createPresence(() => client.presence.typing()),
      gate: children(() =>
        createComponent(SyncProvider, {
          client,
          fallback: "opening",
          signedOut: "signed out",
          children: "the app",
        }),
      ),
    }));
    expect(value.status().state).toBe("offline");
    expect(value.devices()).toEqual([]);
    expect(value.nobody()).toEqual([]);
    expect(value.gate()).toBe("the app");
    client.presence.typing().set({ on: true });
    await settle();
    expect(value.here().map((peer) => peer.value.on)).toEqual([true]);
    // the session ends: the gate draws what it was given for nobody
    await client.auth.signOut();
    await settle();
    expect(value.gate()).toBe("signed out");
    dispose();
    await client.close();
  });

  test("createFile draws a file from its reference, and createDocument says why none opens", async () => {
    const client = await device();
    // the bytes are on this device already, as they are once a file was put or fetched here
    const { hash } = (await client.files.put(new TextEncoder().encode("a photo"))).unwrap();
    const [named, setNamed] = createSignal<string | undefined>(hash);
    const { value, settle, dispose } = await mount(() => ({
      photo: createFile(() => {
        const at = named();
        return at === undefined ? undefined : { hash: at };
      }),
      page: createDocument(() =>
        client.documents.ref({ table: "notes", key: "n1", column: "body" }),
      ),
    }));
    await settle();
    expect(value.photo).toMatchObject({ status: "here", progress: 1 });
    expect(value.photo.url).toStartWith("blob:");
    setNamed(undefined);
    await settle();
    expect([value.photo.status, value.photo.url]).toEqual(["not-fetched", undefined]);
    setNamed(blobHash(new Uint8Array([7])));
    await settle();
    expect(value.photo.status).toBe("not-fetched");
    const page = value.page();
    expect(page.status === "failed" && page.error.message).toContain("opens no document");
    dispose();
    await client.close();
  });
});
