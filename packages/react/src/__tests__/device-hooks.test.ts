import "./dom.js";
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
import { Component, Suspense, act, createElement, useState, type ReactNode } from "react";
import { z } from "zod";

import {
  SyncProvider,
  useCan,
  useDevices,
  useDocument,
  useFile,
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
/** Whether `notes.whenReady` answers: a test turns a read that failed into one that does not. */
const ready = { yes: true };
const procedures = {
  notes: {
    list: query.partition(organization).handler(({ db }) => db.select().from(notes)),
    whenReady: query
      .partition(organization)
      .errors({ NotReady: { message: "The notes are not ready" } })
      .handler(({ db, errors }) => {
        if (!ready.yes) throw errors.NotReady();
        return db.select().from(notes);
      }),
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

  test("useSuspenseQuery asks again when an error boundary retries: a first failure is not kept", async () => {
    const client = await device();
    const { api } = client;
    (await api.notes.add({ id: "s1", body: "kept" })).unwrap();
    // the read fails, as a value, when the screen first draws
    ready.yes = false;
    const first = await api.notes.whenReady();
    expect(first.isErr() && first.error._tag).toBe("NotReady");

    let retry = (): void => undefined;
    class Boundary extends Component<
      { readonly children: ReactNode },
      { readonly failed: boolean }
    > {
      override state = { failed: false };
      static getDerivedStateFromError() {
        return { failed: true };
      }
      override render() {
        retry = () => this.setState({ failed: false });
        return this.state.failed ? "failed" : this.props.children;
      }
    }
    function List() {
      const { data } = useSuspenseQuery(api.notes.whenReady());
      return createElement("ul", null, data.map((n) => n.id).join());
    }
    const tree = createElement(
      Boundary,
      null,
      createElement(Suspense, { fallback: "waiting" }, createElement(List)),
    );
    const { container, settle, root } = await mount(tree);
    await settle();
    expect(container.textContent).toBe("failed");

    // what failed is put right, and they press the boundary's retry: the same read is asked
    // again, not answered from the failure it kept
    ready.yes = true;
    await act(async () => retry());
    await settle();
    expect(container.textContent).toBe("s1");
    // and one that fails again says so again, having asked
    ready.yes = false;
    await act(async () => root.render(null));
    await act(async () => root.render(tree));
    await settle();
    expect(container.textContent).toBe("failed");
    ready.yes = true;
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
  test("useFile draws a file from its reference: through the page's one client, or the provider's", async () => {
    const client = await device();
    const mesh = await client["~mesh"].opened;
    // the bytes are on this device already, as they are once a file was put or fetched here
    const bytes = new TextEncoder().encode("a photo");
    const hash = blobHash(bytes);
    (await mesh.blobs.put(bytes)).mapError(() => undefined);
    const drawn: string[] = [];
    function Photo({ named }: { readonly named: typeof hash | undefined }) {
      const file = useFile(named === undefined ? undefined : { hash: named });
      drawn.push(`${file.status}:${file.progress}:${file.url === undefined ? "" : "url"}`);
      return createElement("a", { href: file.url }, file.error?.message ?? file.status);
    }
    // one client on the page: no provider is needed to know which
    const { container, settle, root } = await mount(createElement(Photo, { named: hash }));
    await settle();
    expect(drawn[0]).toBe("not-fetched:0:");
    expect(drawn).toContain("fetching:0:");
    expect(drawn.at(-1)).toBe("here:1:url");
    // an object URL over the bytes; `packages/syncmesh`'s browser test reads them back through it
    expect(container.querySelector("a")?.getAttribute("href")).toStartWith("blob:");
    // no reference draws nothing, and a hash nobody in reach has is said, with why
    await act(async () => root.render(createElement(Photo, { named: undefined })));
    await settle();
    expect(drawn.at(-1)).toBe("not-fetched:0:");
    await act(async () =>
      root.render(createElement(Photo, { named: blobHash(new Uint8Array([7])) })),
    );
    await settle();
    expect(drawn.at(-1)).toBe("unavailable:0:");
    expect(container.textContent).toContain("no transport here can fetch");

    // a second client on the page: a reference alone no longer says which, and the hook says so
    const other = await device();
    await act(async () => root.render(createElement(Photo, { named: hash })));
    await settle();
    expect(container.textContent).toContain("under <SyncProvider client={client}>");
    await act(async () =>
      root.render(createElement(SyncProvider, { client }, createElement(Photo, { named: hash }))),
    );
    await settle();
    expect(drawn.at(-1)).toBe("here:1:url");
    await act(async () => root.unmount());
    await other.close();
    await client.close();
  });

  test("usePresence reads a topic the client hands out at once; useDocument says why none opens", async () => {
    const client = await device();
    const drawn: string[] = [];
    function Here() {
      const here = usePresence(client.presence.typing());
      const page = useDocument(client.documents.ref({ table: "notes", key: "n1", column: "body" }));
      drawn.push(`${here.map((peer) => peer.value.on).join()}/${page.status}`);
      return createElement("p", null, page.status === "failed" ? page.error.message : "");
    }
    const { container, settle, root } = await mount(createElement(Here));
    await act(async () => client.presence.typing().set({ on: true }));
    await settle();
    expect(drawn.at(-1)).toBe("true/failed");
    expect(container.textContent).toContain("opens no document");
    // the same topic in another organization is another topic
    expect(client.presence.typing({ organizationId: "globex" }).peers()).toEqual([]);
    await act(async () => client.presence.typing().clear());
    await settle();
    expect(drawn.at(-1)).toBe("/failed");
    await act(async () => root.unmount());
    await client.close();
  });
});
