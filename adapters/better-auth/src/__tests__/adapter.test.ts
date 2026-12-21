import type { ServerAccess } from "@syncmesh/procedures";

import { createLogger } from "@syncmesh/engine";
import { partition, ranked } from "@syncmesh/schema";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { organization as organizations } from "better-auth/plugins";
import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { betterAuthAdapter, syncmeshClient } from "../adapter-entry.js";

const BASE = "http://localhost:3000";
const organization = partition("organization", { roles: ranked("owner", "admin", "member") });

/** Plain better-auth with organizations, over its in-memory database: nothing from syncmesh in it. */
const start = () =>
  betterAuth({
    baseURL: BASE,
    secret: "s".repeat(32),
    database: memoryAdapter({
      user: [],
      session: [],
      account: [],
      verification: [],
      organization: [],
      member: [],
      invitation: [],
    }),
    emailAndPassword: { enabled: true },
    plugins: [organizations()],
  });

const idOf = z.object({ id: z.string() });
const joined = z.object({ member: z.object({ id: z.string(), userId: z.string() }) });

/** One signed-up person, talking to the auth handler as a browser would: one cookie. */
const person = async (auth: ReturnType<typeof start>, name: string) => {
  let cookie = "";
  const call = async (method: string, path: string, body?: Readonly<Record<string, string>>) => {
    const init = { method, headers: { cookie, origin: BASE, "content-type": "application/json" } };
    if (body !== undefined) Object.assign(init, { body: JSON.stringify(body) });
    const answered = await auth.handler(new Request(`${BASE}/api/auth${path}`, init));
    const set = answered.headers.getSetCookie().map((line) => line.split(";")[0]);
    if (set.length > 0) cookie = set.join("; ");
    const text = await answered.text();
    // oxlint-disable-next-line anti-slop/no-unknown-returns -- a response body, parsed by whoever reads it
    const parsed: unknown = text === "" ? null : JSON.parse(text);
    return { status: answered.status, body: parsed };
  };
  const email = `${name.toLowerCase()}@example.com`;
  await call("POST", "/sign-up/email", { name, email, password: "correct horse battery" });
  const session = z.object({ user: idOf }).parse((await call("GET", "/get-session")).body);
  return {
    id: session.user.id,
    email,
    call,
    request: () => new Request(`${BASE}/sync/access`, { headers: { cookie } }),
  };
};

/** `server.access`, as a record of who it was asked to re-issue for. */
const recording = () => {
  const refreshed: string[] = [];
  const access: ServerAccess = {
    refresh: (userId) => Promise.resolve(void refreshed.push(userId)),
    revoke: () => Promise.resolve(),
  };
  return { access, refreshed, take: () => refreshed.splice(0).sort((a, b) => a.localeCompare(b)) };
};

describe("betterAuthAdapter: better-auth as a server's one `auth` option", () => {
  test("a session is the user, a membership is a membership, the active organization is where a tab starts", async () => {
    const auth = start();
    const adapter = betterAuthAdapter(auth, { organization });
    const ada = await person(auth, "Ada");
    const created = await ada.call("POST", "/organization/create", { name: "Acme", slug: "acme" });
    const organizationId = idOf.parse(created.body).id;

    const user = await adapter.user(ada.request());
    expect(user).toEqual({ id: ada.id, name: "Ada", email: "ada@example.com" });
    expect(await adapter.memberships({ id: ada.id })).toEqual([
      // the organization's creator is its owner in better-auth, and so in the schema's rules
      { partition: "organization", id: organizationId, role: "owner" },
    ]);
    expect(await adapter.active?.({ id: ada.id }, ada.request())).toEqual({ organizationId });
    // nobody signed in is nobody
    expect(await adapter.user(new Request(`${BASE}/sync/access`))).toBeUndefined();
  });

  test("it hears a member added, re-roled, removed or leaving, and an organization deleted", async () => {
    const auth = start();
    const adapter = betterAuthAdapter(auth, { organization });
    const heard = recording();
    const stop = await adapter["~auth"].listen?.(heard.access, { log: createLogger() });

    const ada = await person(auth, "Ada");
    const ben = await person(auth, "Ben");
    const cy = await person(auth, "Cy");
    const created = await ada.call("POST", "/organization/create", { name: "Acme", slug: "acme" });
    const organizationId = idOf.parse(created.body).id;
    // whoever makes an organization belongs to it from then on
    expect(heard.take()).toEqual([ada.id]);

    const invite = async (who: Awaited<ReturnType<typeof person>>, role: string) => {
      const invited = await ada.call("POST", "/organization/invite-member", {
        organizationId,
        email: who.email,
        role,
      });
      heard.take();
      const accepted = await who.call("POST", "/organization/accept-invitation", {
        invitationId: idOf.parse(invited.body).id,
      });
      return joined.parse(accepted.body).member.id;
    };
    const bens = await invite(ben, "admin");
    expect(heard.take()).toContain(ben.id);
    await invite(cy, "member");
    heard.take();

    const lowered = await ada.call("POST", "/organization/update-member-role", {
      organizationId,
      memberId: bens,
      role: "member",
    });
    expect(lowered.status).toBe(200);
    expect(heard.take()).toContain(ben.id);
    expect(await adapter.memberships({ id: ben.id })).toEqual([
      { partition: "organization", id: organizationId, role: "member" },
    ]);

    const removed = await ada.call("POST", "/organization/remove-member", {
      organizationId,
      memberIdOrEmail: ben.email,
    });
    expect(removed.status).toBe(200);
    expect(heard.take()).toContain(ben.id);
    expect(await adapter.memberships({ id: ben.id })).toEqual([]);

    // leaving is the one change better-auth's own organization hooks never report
    expect((await cy.call("POST", "/organization/leave", { organizationId })).status).toBe(200);
    expect(heard.take()).toContain(cy.id);

    // a request that changed nothing re-issues nothing
    const refused = await ben.call("POST", "/organization/remove-member", {
      organizationId,
      memberIdOrEmail: ada.email,
    });
    expect(refused.status).not.toBe(200);
    expect(heard.take()).not.toContain(ada.id);

    // an organization deleted: everybody who was in it
    await invite(ben, "member");
    heard.take();
    const deleted = await ada.call("POST", "/organization/delete", { organizationId });
    expect(deleted.status).toBe(200);
    expect(heard.take()).toEqual([ada.id, ben.id].sort((a, b) => a.localeCompare(b)));

    // and once stopped it hears nothing more
    stop?.();
    await ada.call("POST", "/organization/create", { name: "Again", slug: "again" });
    expect(heard.take()).toEqual([]);
  });
});

describe("syncmeshClient: better-auth's client plugin", () => {
  /** A syncmesh client as the plugin steers it, and a record of what it was asked. */
  const following = () => {
    let active: Readonly<Record<string, string | undefined>> = {};
    const listeners = new Set<() => void>();
    let refreshes = 0;
    return {
      client: {
        auth: { refresh: () => Promise.resolve(void (refreshes += 1)) },
        active: {
          get: () => active,
          subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => void listeners.delete(listener);
          },
        },
      },
      refreshes: () => refreshes,
      set: (next: typeof active) => {
        active = next;
        for (const listener of listeners) listener();
      },
    };
  };
  const succeeded = (method: string, url: string) => ({
    data: null,
    response: new Response(null),
    request: { method, url, headers: new Headers(), body: undefined, signal: undefined },
  });

  test("whatever the auth client changes on the server, the client asks who it is again", async () => {
    const { client, refreshes } = following();
    const plugin = syncmeshClient(client);
    const onSuccess = plugin.fetchPlugins[0]?.hooks.onSuccess;
    // SAFETY: the plugin reads the method and the url of what succeeded, and nothing else
    const done = (method: string, url: string) => onSuccess?.(succeeded(method, url) as never);
    done("GET", `${BASE}/api/auth/get-session`);
    expect(refreshes()).toBe(0);
    done("POST", `${BASE}/api/auth/sign-in/email`);
    done("POST", `${BASE}/api/auth/sign-out`);
    done("POST", `${BASE}/api/auth/organization/create`);
    expect(refreshes()).toBe(3);
  });

  test("a switch made with `client.active.set` is told to better-auth, when a request gets through", async () => {
    const { client, set, refreshes } = following();
    const plugin = syncmeshClient(client);
    const sent: (string | undefined)[] = [];
    let online = false;
    // SAFETY: the plugin posts one body to one path and reads `error` off the answer
    const $fetch = ((_path: string, init: { body: { organizationId?: string } }) => {
      sent.push(init.body.organizationId);
      return online
        ? Promise.resolve({ data: {}, error: null })
        : Promise.reject(new Error("offline"));
    }) as never;
    plugin.getActions($fetch);

    // offline: the switch has happened on this tab, and the session is not told yet
    set({ organizationId: "globex" });
    await Promise.resolve();
    expect(sent).toEqual(["globex"]);

    // the next request that succeeds is when it can be
    online = true;
    const onSuccess = plugin.fetchPlugins[0]?.hooks.onSuccess;
    // SAFETY: as above
    onSuccess?.(succeeded("POST", `${BASE}/api/auth/sign-in/email`) as never);
    await Promise.resolve();
    expect(sent).toEqual(["globex", "globex"]);
    // told once: the request that told it does not make the client ask again, or tell again
    // SAFETY: as above
    onSuccess?.(succeeded("POST", `${BASE}/api/auth/organization/set-active`) as never);
    await Promise.resolve();
    expect(sent).toEqual(["globex", "globex"]);
    expect(refreshes()).toBe(1);
  });
});
