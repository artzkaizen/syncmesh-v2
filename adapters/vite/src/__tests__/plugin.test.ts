import type { Plugin, ViteDevServer } from "vite";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "vite";

import { syncmesh } from "../index.js";

/**
 * The plugin against a real dev server and a real upstream: what it writes in front of a module
 * that makes the client, the worker file it emits, and what it forwards in development.
 */
let scratch = "";
let upstream: ReturnType<typeof Bun.serve> | undefined;
let dev: ViteDevServer | undefined;
let devUrl = "";

const CLIENT = [
  `import { createClient } from "syncmesh";`,
  `export const client = createClient({ schema, procedures, url: "/sync" });`,
  "",
].join("\n");

/** The plugin's own `transform`, called as the bundler calls it. */
const transformed = (plugin: Plugin, code: string, id: string): string | undefined => {
  const hook = plugin.transform;
  if (hook === undefined || "handler" in hook) throw new Error("the plugin has no transform hook");
  // SAFETY: the hook reads nothing off the plugin context it is called on
  const result = hook.call(undefined as never, code, id);
  return result instanceof Object && "code" in result ? result.code.toString() : undefined;
};

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "syncmesh-vite-"));
  await writeFile(join(scratch, "index.html"), "<!doctype html><title>app</title><p>the app</p>");
  // the app's own server: an API, and a socket that says back what it was sent
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, server) => {
      const url = new URL(request.url);
      const forwardedFor = request.headers.get("x-forwarded-for");
      if (
        url.pathname === "/sync/organization:acme" &&
        server.upgrade(request, { data: forwardedFor })
      )
        return undefined;
      return Response.json(
        {
          path: url.pathname,
          method: request.method,
          host: request.headers.get("host"),
          cookie: request.headers.get("cookie"),
          forwardedFor,
        },
        { headers: { "set-cookie": "session=abc; Path=/" } },
      );
    },
    websocket: {
      // SAFETY: Bun reads the type of a socket's data off this field, and holds no value of it
      data: null as string | null,
      message: (socket, message) =>
        void socket.send(message === "who" ? `from:${socket.data}` : `echo:${String(message)}`),
    },
  });
  dev = await createServer({
    root: scratch,
    logLevel: "silent",
    cacheDir: join(scratch, "cache"),
    plugins: [syncmesh({ server: `http://127.0.0.1:${upstream.port}` })],
    server: { port: 0, host: "127.0.0.1" },
  });
  await dev.listen();
  const address = dev.httpServer?.address();
  devUrl = `127.0.0.1:${address instanceof Object ? address.port : 0}`;
}, 60_000);

afterAll(async () => {
  await dev?.close();
  await upstream?.stop(true);
  if (scratch !== "") await rm(scratch, { recursive: true, force: true });
});

describe("syncmesh(), the bundler plugin", () => {
  test("a module that makes the client is told where its worker is; the worker is two lines", async () => {
    const [plugin] = dev?.config.plugins.filter((each) => each.name === "syncmesh") ?? [];
    if (plugin === undefined) throw new Error("the dev server lost the plugin");
    const id = join(scratch, "src/sync.ts");
    const code = transformed(plugin, CLIENT, id) ?? "";
    // nothing above the app's own first line moves: the naming is put in front of it, on its line
    expect(code.endsWith(CLIENT)).toBe(true);
    expect(code.split("\n")).toHaveLength(CLIENT.split("\n").length);
    expect(code).toContain(
      `import { provideWorker as __syncmeshProvideWorker } from "syncmesh/worker";`,
    );
    expect(code).toContain(`{ type: "module", name: "syncmesh" }`);
    const [file] = await readdir(join(scratch, "cache/syncmesh"));
    expect(code).toContain(`${join(scratch, "cache/syncmesh", file ?? "")}?worker&url`);
    expect(await readFile(join(scratch, "cache/syncmesh", file ?? ""), "utf8")).toBe(
      [
        `import { serveClient } from "syncmesh/worker";`,
        // a dev server's worker answers an inspector; a build's does not unless it is told to
        `serveClient(() => import(${JSON.stringify(id)}), { inspect: true });`,
        "",
      ].join("\n"),
    );
    // the same module again names the same worker, and one that makes no client is left alone
    expect(transformed(plugin, CLIENT, `${id}?t=1`)).toBe(code);
    expect(await readdir(join(scratch, "cache/syncmesh"))).toHaveLength(1);
    expect(transformed(plugin, `import { partition } from "syncmesh";\n`, id)).toBeUndefined();
    expect(transformed(plugin, CLIENT, join(scratch, "node_modules/x/index.js"))).toBeUndefined();
  });

  test("it sets what the worker and SQLite's wasm need, and nothing an app has to", () => {
    const [plugin] = dev?.config.plugins.filter((each) => each.name === "syncmesh") ?? [];
    expect(dev?.config.worker.format).toBe("es");
    expect(dev?.config.optimizeDeps.exclude).toContain("@sqlite.org/sqlite-wasm");
    expect(plugin?.enforce).toBe("pre");
  });

  test("in development, what the dev server does not answer goes to the app's server, under the page's origin", async () => {
    // a person opening a page gets the app from the dev server
    const page = await fetch(`http://${devUrl}/notes/7`, { headers: { accept: "text/html" } });
    expect(await page.text()).toContain("the app");
    // enrolment and the app's own API reach the app's server as they were sent
    const asked = await fetch(`http://${devUrl}/sync/access`, {
      method: "POST",
      headers: { cookie: "session=abc", "content-type": "application/json" },
      body: "{}",
    });
    expect(await asked.json()).toEqual({
      path: "/sync/access",
      method: "POST",
      host: devUrl,
      cookie: "session=abc",
      forwardedFor: "127.0.0.1",
    });
    expect(asked.headers.get("set-cookie")).toContain("session=abc");
    const api = await fetch(`http://${devUrl}/api/auth/get-session`);
    expect(await api.json()).toMatchObject({ path: "/api/auth/get-session", method: "GET" });
    // and so does the sync connection, which is not the dev server's own socket
    const socket = new WebSocket(`ws://${devUrl}/sync/organization:acme`);
    const heard = await new Promise<string>((resolve, reject) => {
      socket.addEventListener("open", () => socket.send("hello"));
      socket.addEventListener("message", (event) => resolve(String(event.data)));
      socket.addEventListener("error", () => reject(new Error("the socket was not forwarded")));
    });
    expect(heard).toBe("echo:hello");
    socket.close();
  });

  test("what it forwards says which machine it came from, after whatever that machine said itself", async () => {
    // the app's server sees this dev server's socket and no other: a sign-in that answers only
    // this machine (`devAuth()`) reads who is really asking from here
    const plain = await fetch(`http://${devUrl}/api/rooms`);
    expect(await plain.json()).toMatchObject({ forwardedFor: "127.0.0.1" });
    const claimed = await fetch(`http://${devUrl}/api/rooms`, {
      headers: { "x-forwarded-for": "127.0.0.1" },
    });
    // a far end that names itself as this machine is still followed by where it really came from
    expect(await claimed.json()).toMatchObject({ forwardedFor: "127.0.0.1, 127.0.0.1" });
    // SAFETY: Bun's WebSocket takes headers, which the DOM's type does not name
    const claiming = { headers: { "x-forwarded-for": "203.0.113.9" } } as never;
    const socket = new WebSocket(`ws://${devUrl}/sync/organization:acme`, claiming);
    const heard = await new Promise<string>((resolve, reject) => {
      socket.addEventListener("open", () => socket.send("who"));
      socket.addEventListener("message", (event) => resolve(String(event.data)));
      socket.addEventListener("error", () => reject(new Error("the socket was not forwarded")));
    });
    expect(heard).toBe("from:203.0.113.9, 127.0.0.1");
    socket.close();
  });

  test("with no server said and no PORT, nothing is forwarded, and the dev server says so", async () => {
    const said: string[] = [];
    const quiet = await createServer({
      root: scratch,
      cacheDir: join(scratch, "cache"),
      envDir: join(scratch, "no-env-here"),
      plugins: [syncmesh()],
      server: { port: 0, host: "127.0.0.1" },
      customLogger: {
        info: (message) => void said.push(message),
        warn: (message) => void said.push(message),
        warnOnce: (message) => void said.push(message),
        error: (message) => void said.push(message),
        clearScreen: () => undefined,
        hasErrorLogged: () => false,
        hasWarned: false,
      },
    });
    expect(said.join("\n")).toContain("forwards nothing");
    await quiet.close();
  });
});
