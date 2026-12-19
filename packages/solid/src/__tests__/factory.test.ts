import type { AuthStatus, MeshStatus, PeerGraph } from "@syncmesh/client";
import type { PeerId } from "@syncmesh/kernel";
import type { LinkEvent, Route, Transport } from "@syncmesh/transport";

import { Temporal } from "@syncmesh/temporal";
import { describe, expect, test } from "bun:test";
import { type JSX, createComputed } from "solid-js";

import type { Reading } from "../status.js";

import { syncmeshSolid } from "../factory.js";
import { createLinkEvents } from "../links.js";
import { createPeers } from "../peers.js";
import { createRoutes } from "../routes.js";
import { createSession } from "../session.js";
import { createStatus } from "../status.js";
import { mount } from "./mount.js";

/**
 * The factory and the diagnostic primitives, over a client made of the six functions each one
 * reads. Nothing here opens an engine: what is under test is the seam — a promised client drawn as
 * `whileOpening` and then as the tree, `api` a property under the provider and a sentence above
 * it, each primitive moving when its feed speaks and holding when nothing changed.
 */

/** One listener set, and a `fire` for the test to speak through it. */
const feed = () => {
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    fire: () => {
      for (const listener of listeners) listener();
    },
  };
};

// SAFETY: a fixture id; nothing here verifies it
const peer = (name: string) => name as PeerId;
const T0 = Temporal.Instant.from("2026-09-21T09:00:00Z");

/** A client with every diagnostic surface, each one a knob the test turns. */
const fakeClient = () => {
  const status = feed();
  const auth = feed();
  const routes = feed();
  const links = new Set<(event: LinkEvent) => void>();
  let health: MeshStatus["health"] = "local-ready";
  let reaches = new Set<PeerId>();
  let principal: AuthStatus["principal"] = null;
  let known: readonly Route[] = [];
  let graph: PeerGraph = { edges: [], self: peer("me"), silent: ["relay"] };

  const ble: Transport = {
    kind: "ble",
    name: "nearby",
    reaches: () => reaches,
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    whenReady: () => Promise.resolve(),
  };

  const client = {
    $auth: {
      status: (): AuthStatus => ({ expiresAt: null, principal }),
      subscribe: auth.subscribe,
    },
    $peers: { graph: () => graph },
    $routes: { all: () => known, onChange: routes.subscribe },
    $status: {
      get: (): MeshStatus => ({
        health,
        sources: new Map([["nearby", { condition: "ok" as const, kind: "ble" as const }]]),
      }),
      subscribe: status.subscribe,
    },
    $transports: {
      forced: () => [],
      list: () => [ble],
      onLinkEvent: (listener: (event: LinkEvent) => void) => {
        links.add(listener);
        return () => void links.delete(listener);
      },
    },
  };

  return {
    client,
    setHealth: (next: MeshStatus["health"]) => {
      health = next;
      status.fire();
    },
    prove: (who: PeerId) => {
      reaches = new Set([...reaches, who]);
      graph = { ...graph, edges: [{ over: ["nearby"], peer: who }] };
      const event: LinkEvent = { at: T0, kind: "proven", peer: who, transport: "nearby" };
      for (const listener of links) listener(event);
    },
    signIn: (account: string) => {
      principal = { account, claims: {}, role: "member" };
      auth.fire();
    },
    learn: (route: Route) => {
      known = [...known, route];
      routes.fire();
    },
    nudge: () => status.fire(),
  };
};

type Fake = ReturnType<typeof fakeClient>["client"];

/** What <Provider> draws, without a DOM: <Show> hands back a memo, which is what JSX would insert. */
const draw = (node: JSX.Element | (() => JSX.Element)): JSX.Element =>
  node instanceof Function ? draw(node()) : node;

describe("syncmeshSolid", () => {
  test("a promised client is drawn as whileOpening, then as the tree, and api is there underneath", async () => {
    const { client } = fakeClient();
    let resolve: (value: Fake) => void = () => undefined;
    const mesh = syncmeshSolid(
      new Promise<Fake>((done) => {
        resolve = done;
      }),
    );
    const seen: string[] = [];
    const { value: out, settle } = await mount(() =>
      mesh.Provider({
        whileOpening: "opening",
        get children() {
          seen.push(mesh.api === client ? "client" : "other");
          return "tree";
        },
      }),
    );
    expect(draw(out)).toBe("opening");
    expect(seen).toEqual([]);
    // above the provider, before the answer: a sentence, not undefined
    expect(() => mesh.api).toThrow("has not opened yet");

    resolve(client);
    await settle();
    expect(draw(out)).toBe("tree");
    expect(seen).toEqual(["client"]);
    expect(mesh.api).toBe(client);
    expect(mesh.opened().kind).toBe("ready");
  });

  test("a client that is a value is there on the first frame, and whileOpening never draws", async () => {
    const { client } = fakeClient();
    const mesh = syncmeshSolid(client);
    expect(mesh.api).toBe(client);
    const { value: out } = await mount(() =>
      mesh.Provider({ whileOpening: "opening", children: "tree" }),
    );
    expect(draw(out)).toBe("tree");
  });

  test("a refused open is drawn with its reason, the tree is withheld, and api says why", async () => {
    const mesh = syncmeshSolid(Promise.reject<Fake>(new Error("no database here")));
    const seen: string[] = [];
    const { value: out, settle } = await mount(() =>
      mesh.Provider({
        whenUnavailable: (error) => error.message,
        get children() {
          seen.push("drawn");
          return "tree";
        },
      }),
    );
    await settle();
    expect(draw(out)).toBe("no database here");
    expect(seen).toEqual([]);
    expect(() => mesh.api).toThrow("no database here");
  });

  test("the bound primitives read the client the factory holds", async () => {
    const fake = fakeClient();
    const mesh = syncmeshSolid(fake.client);
    const { value: status } = await mount(() => mesh.createStatus());
    expect(status().sources.get("nearby")?.reaches).toBe(0);
    fake.prove(peer("4a825aca"));
    expect(status().sources.get("nearby")?.reaches).toBe(1);
  });
});

describe("the diagnostic primitives", () => {
  test("createStatus holds its reading until something moved, and counts what a medium reaches", async () => {
    const fake = fakeClient();
    const readings: Reading[] = [];
    await mount(() => {
      const status = createStatus(fake.client);
      createComputed(() => readings.push(status()));
    });
    expect(readings.at(-1)?.sources.get("nearby")).toEqual({
      condition: "ok",
      forced: false,
      kind: "ble",
      reaches: 0,
    });
    const before = readings.length;

    // the feed spoke and nothing changed: the same object, and nothing downstream runs
    fake.nudge();
    expect(readings.length).toBe(before);

    fake.prove(peer("4a825aca"));
    expect(readings.at(-1)?.sources.get("nearby")?.reaches).toBe(1);

    fake.setHealth("offline");
    expect(readings.at(-1)?.health).toBe("offline");
  });

  test("createPeers gains an edge when a link is proven, and names the media it cannot count", async () => {
    const fake = fakeClient();
    const { value: graph } = await mount(() => createPeers(fake.client));
    expect(graph()).toEqual({ edges: [], self: peer("me"), silent: ["relay"] });
    fake.prove(peer("4a825aca"));
    expect(graph().edges).toEqual([{ over: ["nearby"], peer: peer("4a825aca") }]);
  });

  test("createLinkEvents keeps the story newest first, and no more of it than asked", async () => {
    const fake = fakeClient();
    const { value: events } = await mount(() => createLinkEvents(fake.client, 2));
    for (const who of ["a", "b", "c"]) fake.prove(peer(who));
    expect(events().map((event) => event.peer)).toEqual([peer("c"), peer("b")]);
  });

  test("createSession moves on sign-in and holds when the answer is the same", async () => {
    const fake = fakeClient();
    const sessions: AuthStatus[] = [];
    await mount(() => {
      const session = createSession(fake.client);
      createComputed(() => sessions.push(session()));
    });
    expect(sessions.at(-1)?.principal).toBeNull();
    fake.signIn("acct_bo");
    expect(sessions.at(-1)?.principal?.account).toBe("acct_bo");
    const before = sessions.length;
    fake.signIn("acct_bo");
    expect(sessions.length).toBe(before);
  });

  test("createRoutes learns a way to the authority", async () => {
    const fake = fakeClient();
    const { value: routes } = await mount(() => createRoutes(fake.client));
    expect(routes()).toEqual([]);
    fake.learn({ expiresAt: T0, hops: 2, to: "authority", via: peer("4a825aca") });
    expect(
      routes().map((route) => `${route.to} via ${route.via} in ${String(route.hops)}`),
    ).toEqual(["authority via 4a825aca in 2"]);
  });

  test("disposing the owner unsubscribes every feed", async () => {
    const fake = fakeClient();
    let listening = 0;
    const counted = {
      ...fake.client,
      $status: {
        ...fake.client.$status,
        subscribe: (listener: () => void) => {
          listening += 1;
          const off = fake.client.$status.subscribe(listener);
          return () => {
            listening -= 1;
            off();
          };
        },
      },
    };
    const { dispose } = await mount(() => {
      createStatus(counted);
      createPeers(counted);
    });
    expect(listening).toBe(2);
    dispose();
    expect(listening).toBe(0);
  });
});
