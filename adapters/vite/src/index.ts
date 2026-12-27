import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { Plugin } from "vite";

import { Result } from "@syncmesh/result";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";

export interface SyncmeshPluginOptions {
  /**
   * The app's own server, in development: everything the dev server does not answer itself goes
   * there under the page's origin, so the session cookie reaches the sync connection, enrolment
   * and the app's API alike. Absent, it is `http://localhost:<PORT>`, with `PORT` read from the
   * app's `.env` files or the environment; with neither, nothing is forwarded.
   *
   * @example
   * syncmesh({ server: "http://localhost:4320" })
   */
  readonly server?: string;
  /**
   * Lets `syncmesh/devtools` read this origin's copy: its worker answers an inspector. On in
   * development and off in a build, where any script on the page could otherwise read every row
   * the copy holds.
   */
  readonly inspect?: boolean;
}

/** A module that makes the client: it imports `createClient` from `syncmesh`. */
const MAKES_CLIENT = /import\s*\{[^}]*\bcreateClient\b[^}]*\}\s*from\s*["']syncmesh["']/;

/** What the dev server's own sockets say they speak; every other upgrade is the app's. */
const DEV_SERVER_PROTOCOL = /^vite-/;

/**
 * The worker of one client module, as a file the bundler can be pointed at: the two lines an app
 * with no plugin writes by hand. Written under the bundler's cache, and only when it changed.
 */
function writeWorker(cacheDir: string, clientModule: string, inspect: boolean): string {
  const directory = join(cacheDir, "syncmesh");
  const name = createHash("sha256").update(clientModule).digest("hex").slice(0, 12);
  // two files, so a build beside a running dev server leaves its worker alone
  const file = join(directory, `worker-${name}${inspect ? "-inspect" : ""}.js`);
  const source = [
    `import { serveClient } from "syncmesh/worker";`,
    `serveClient(() => import(${JSON.stringify(clientModule)}), { inspect: ${inspect} });`,
    "",
  ].join("\n");
  const written = Result.try(() => readFileSync(file, "utf8")).unwrapOr(undefined);
  if (written !== source) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(file, source);
  }
  return file;
}

/** What is put in front of a module that makes the client: where its worker comes from. */
const naming = (worker: string): string =>
  [
    `import { provideWorker as __syncmeshProvideWorker } from "syncmesh/worker";`,
    `import __syncmeshWorkerUrl from ${JSON.stringify(`${worker}?worker&url`)};`,
    `__syncmeshProvideWorker(() => new Worker(__syncmeshWorkerUrl, { type: "module", name: "syncmesh" }));`,
  ].join("");

/**
 * `PORT`, as the app's `.env` files or the environment say it: where its own server listens.
 * Read through the bundler's own loader, which also takes a `PORT` the environment sets.
 */
async function appPort(mode: string, envDir: string): Promise<string | undefined> {
  const loaded = await Result.tryPromise(async () => {
    const { loadEnv } = await import("vite");
    return loadEnv(mode, envDir, "PORT")["PORT"];
  });
  return loaded.unwrapOr(undefined);
}

/** Whether a request is a person opening a page, which the dev server answers with the app. */
const opensPage = (request: IncomingMessage): boolean =>
  request.method === "GET" && (request.headers.accept ?? "").includes("text/html");

const FORWARDED_FOR = "x-forwarded-for";

/**
 * What a forwarded request says of where it came from: whatever the far end wrote itself, then
 * the address of its socket. The app's server sees only this dev server's socket, so a sign-in
 * that answers one machine (`devAuth()`) reads the far end from here.
 */
const forwardedFor = (request: IncomingMessage): string =>
  [request.headers[FORWARDED_FOR] ?? [], request.socket.remoteAddress ?? "unknown"]
    .flat()
    .join(", ");

/**
 * Sends one request to the app's server as it came, and its answer back as it was given.
 *
 * @param path What was asked for, before the dev server pointed it at the app's page.
 */
function forward(
  target: URL,
  request: IncomingMessage,
  response: ServerResponse,
  path: string | undefined,
): void {
  const upstream = httpRequest(
    {
      hostname: target.hostname,
      port: target.port,
      path,
      method: request.method,
      // the page's own host stays on it: the server judges the origin and sets cookies by it
      headers: { ...request.headers, [FORWARDED_FOR]: forwardedFor(request) },
    },
    (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    },
  );
  upstream.on("error", (cause) => {
    response.statusCode = 502;
    response.end(`syncmesh: the app's server at ${target.origin} did not answer: ${cause.message}`);
  });
  request.pipe(upstream);
}

/** Hands one connection that asks to become a socket to the app's server, bytes as they came. */
function tunnel(target: URL, request: IncomingMessage, socket: Duplex, head: Buffer): void {
  const upstream = connect(Number(target.port), target.hostname, () => {
    const lines = [`${request.method} ${request.url} HTTP/${request.httpVersion}`];
    for (let at = 0; at < request.rawHeaders.length; at += 2)
      if (request.rawHeaders[at]?.toLowerCase() !== FORWARDED_FOR)
        lines.push(`${request.rawHeaders[at]}: ${request.rawHeaders[at + 1]}`);
    lines.push(`${FORWARDED_FOR}: ${forwardedFor(request)}`);
    upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
    upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
}

/**
 * The plugin a browser app adds, and all it adds for syncmesh.
 *
 * - Writes the worker that holds the origin's copy and tells the client where it is: the module
 *   that imports `createClient` from `syncmesh` needs no worker file beside it.
 * - Keeps SQLite's `.wasm` where its module looks for it, and builds workers as modules.
 * - In development, sends what the dev server does not answer to the app's own server, under
 *   the page's origin (see {@link SyncmeshPluginOptions.server}).
 *
 * @example
 * export default defineConfig({ plugins: [react(), syncmesh()] });
 */
export function syncmesh(options: SyncmeshPluginOptions = {}): Plugin {
  let cacheDir = "";
  let target: URL | undefined;
  let inspect = options.inspect ?? false;
  return {
    name: "syncmesh",
    enforce: "pre",
    config: () => ({
      // each of these names a worker or a `.wasm` beside its own file, and pre-bundling moves the file
      optimizeDeps: {
        exclude: [
          "syncmesh",
          "@syncmesh/browser",
          "@syncmesh/devtools",
          "@syncmesh/sqlite-wasm",
          "@sqlite.org/sqlite-wasm",
        ],
      },
      // the worker loads the app's client module only once it is elected, which is a second chunk
      worker: { format: "es" as const },
    }),
    async configResolved(config) {
      cacheDir = config.cacheDir;
      inspect = options.inspect ?? config.command === "serve";
      if (config.command !== "serve") return;
      const port = await appPort(
        config.mode,
        config.envDir === false ? config.root : config.envDir,
      );
      const said = options.server ?? (port === undefined ? undefined : `http://localhost:${port}`);
      target = said === undefined ? undefined : new URL(said);
    },
    transform(code, id) {
      const [file = id] = id.split("?");
      if (file.includes("/node_modules/") || !MAKES_CLIENT.test(code)) return null;
      return { code: `${naming(writeWorker(cacheDir, file, inspect))}${code}`, map: null };
    },
    configureServer(server) {
      const to = target;
      if (to === undefined) {
        server.config.logger.info(
          "  syncmesh: no `server` given and no PORT found, so this dev server forwards nothing to the app's server",
        );
        return undefined;
      }
      /** A request that reached the app's own port is not sent to it again. */
      const own = (request: IncomingMessage): boolean => `${request.socket.localPort}` === to.port;
      server.httpServer?.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        if (DEV_SERVER_PROTOCOL.test(request.headers["sec-websocket-protocol"] ?? "")) return;
        if (!own(request)) tunnel(to, request, socket, head);
      });
      // after the dev server's own answers: what is left is not a module, an asset or a page of its
      return () => {
        server.middlewares.use((request, response, next) => {
          if (opensPage(request) || own(request)) next();
          else forward(to, request, response, request.originalUrl ?? request.url);
        });
      };
    },
  };
}
