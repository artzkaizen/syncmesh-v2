import type { Browser, BrowserContext, Page } from "playwright";

import { syncmesh as plugin } from "@syncmesh/vite";
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { Elysia } from "elysia";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { syncmesh as mount } from "syncmesh/elysia";
import { createServer, devAuth } from "syncmesh/server";
import { build } from "vite";

import type { TabSurface } from "./browser/page.js";

import manifest from "../../package.json" with { type: "json" };
import { procedures, schema } from "./browser/schema.js";

/**
 * `createClient` in a real browser, with nothing beside it (plan/api-redesign.md, step 4).
 *
 * `browser/sync.ts` is the whole of an app's client and `syncmesh()` is the whole of its bundler
 * configuration: there is no worker file, host or link in `browser/`. The page is built with Vite
 * as an app's would be, served by a real server over a real socket, and driven with Chromium. A
 * browser context is a device: its own private file system, so its own copy and its own key. Two
 * pages of one context are two tabs of one origin.
 */
declare const tab: TabSurface;

const INSECURE = "insecure.test";
const logs: string[] = [];
let scratch = "";
let app: { readonly stop: () => Promise<void> } | undefined;
let port = 0;
let browser: Browser | undefined;

/** Each entry point of this package, by the file it is built to: what an installed copy resolves. */
const entries = Object.entries(manifest.exports).map(([subpath, entry]) => ({
  find: new RegExp(`^syncmesh${subpath.slice(1).replaceAll("/", "\\/")}$`),
  replacement: join(import.meta.dir, "../..", entry.default),
}));

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "syncmesh-in-a-tab-"));
  await build({
    root: join(import.meta.dir, "browser"),
    logLevel: "warn",
    // as in development: this origin's worker answers an inspector
    plugins: [plugin({ inspect: true })],
    cacheDir: join(scratch, "cache"),
    resolve: { alias: entries },
    build: { outDir: join(scratch, "web"), emptyOutDir: true, minify: false, target: "es2022" },
  });
  // the same client with no plugin: the app wrote the two-line worker and said where it is
  await build({
    root: join(import.meta.dir, "browser/by-hand"),
    base: "/by-hand/",
    logLevel: "warn",
    cacheDir: join(scratch, "cache-by-hand"),
    resolve: { alias: entries },
    worker: { format: "es" },
    build: {
      outDir: join(scratch, "web/by-hand"),
      emptyOutDir: true,
      minify: false,
      target: "es2022",
    },
  });
  const server = await createServer({
    schema,
    procedures,
    database: drizzle({ client: new Database(":memory:") }),
    // everyone on this machine is one member: each browser context is another of their devices
    auth: devAuth(),
    log: (entry) => void logs.push(`[server] ${entry.level} ${entry.event}: ${entry.message}`),
  });
  const served = new Elysia().use(mount(server)).get("/*", ({ path }) => {
    return Bun.file(join(scratch, "web", path.endsWith("/") ? `${path}index.html` : path));
  });
  served.listen({ port: 0, hostname: "127.0.0.1" });
  port = served.server?.port ?? 0;
  app = {
    stop: async () => {
      await served.stop();
      await server.close();
    },
  };
  // a name that is this machine and is not a secure context, for the browser that has no locks
  browser = await chromium.launch({ args: [`--host-resolver-rules=MAP ${INSECURE} 127.0.0.1`] });
}, 180_000);

afterAll(async () => {
  await browser?.close();
  await app?.stop();
  if (scratch !== "") await rm(scratch, { recursive: true, force: true });
  // every line a page, a worker or the server said, so a failure here reads with its evidence
  if (logs.length > 0) console.log(logs.join("\n"));
});

const device = async (): Promise<BrowserContext> => {
  if (browser === undefined) throw new Error("the browser did not start");
  return browser.newContext();
};

const open = async (
  context: BrowserContext,
  name: string,
  host = "localhost",
  path = "/",
): Promise<Page> => {
  const page = await context.newPage();
  page.on("console", (message) => logs.push(`[${name}] ${message.type()}: ${message.text()}`));
  page.on("pageerror", (error) => logs.push(`[${name}] pageerror: ${error.message}`));
  page.on("worker", (worker) =>
    worker.on("console", (message) => logs.push(`[${name} worker] ${message.text()}`)),
  );
  await page.goto(`http://${host}:${port}${path}`);
  await page.waitForFunction(() => "tab" in globalThis);
  return page;
};

const until = async (holds: () => Promise<boolean>, ms = 20_000): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await holds().catch(() => false)) return true;
    await Bun.sleep(50);
  }
  return false;
};

const state = (page: Page) => page.evaluate(() => tab.status().state);
/** The ids a tab lists, as one string; or the sentence it was refused with. */
const listed = async (page: Page): Promise<string> =>
  [await page.evaluate(() => tab.list())].flat().join(",");
/** Works in `acme` and waits to be up to date: `true`, or what the tab's status said instead. */
const working = async (page: Page): Promise<true | string> => {
  await page.evaluate(() => tab.work());
  if (await until(async () => (await state(page)) === "up-to-date")) return true;
  return page.evaluate(() => `${tab.status().state}: ${tab.status().message}`);
};

describe("createClient in a real browser, with no worker file", () => {
  test("presence, a file and a document cross from a tab to another device, with two tabs open", async () => {
    // one device with two tabs, and a second device
    const laptop = await device();
    const first = await open(laptop, "laptop 1");
    const second = await open(laptop, "laptop 2");
    const phone = await open(await device(), "phone");
    expect(await working(first)).toBe(true);
    expect(await working(second)).toBe(true);
    expect(await working(phone)).toBe(true);

    // a row, written in the tab that does not hold the copy: it is on the other tab and the other device
    expect(await second.evaluate(() => tab.add("p1", "Plan"))).toBe("ok");
    expect(await until(async () => (await listed(first)) === "p1")).toBe(true);
    expect(await until(async () => (await listed(phone)) === "p1")).toBe(true);

    // presence, set in a tab, drawn by `usePresence` on the other device
    await second.evaluate(() => tab.point(3, 4));
    const cursors = phone.locator("#cursors li");
    expect(await until(async () => (await cursors.allTextContents()).includes("dev:3,4"))).toBe(
      true,
    );
    // and by the other tab of the same device, which is the same person at the topic
    expect(
      await until(async () =>
        (await first.locator("#cursors li").allTextContents()).includes("dev:3,4"),
      ),
    ).toBe(true);
    await second.evaluate(() => tab.leave());
    expect(await until(async () => (await cursors.count()) === 0)).toBe(true);

    // a file, put in a tab, fetched by the other device: by the call, and by `useFile`
    const hash = await second.evaluate(() => tab.put("bytes from a tab"));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const named = hash;
    const fetched = () => phone.evaluate((asked) => tab.get(asked), named);
    expect(await until(async () => (await fetched()) === "bytes from a tab")).toBe(true);
    await phone.evaluate((asked) => tab.show({ file: asked }), named);
    const drawn = phone.locator("#file");
    expect(await until(async () => (await drawn.getAttribute("data-status")) === "here")).toBe(
      true,
    );
    expect(
      await phone.evaluate(async () => {
        const url = document.querySelector("#file")?.getAttribute("href") ?? "";
        return (await fetch(url)).text();
      }),
    ).toBe("bytes from a tab");
    expect(await first.evaluate((asked) => tab.get(asked), named)).toBe("bytes from a tab");

    // a document column, edited from a tab, live under `useDocument` on the other device and back
    await first.evaluate(() => tab.show({ doc: true }));
    await phone.evaluate(() => tab.show({ doc: true }));
    expect(await second.evaluate(() => tab.write("hello"))).toBe("ok");
    const theirs = phone.locator("#doc");
    expect(await until(async () => (await theirs.textContent()) === "hello")).toBe(true);
    expect(await phone.evaluate(() => tab.write("world"))).toBe("ok");
    // both edits, on the device that made the first: the adapter orders them by who wrote
    const both = async () => ((await first.locator("#doc").textContent()) ?? "").split(" ").sort();
    expect(await until(async () => (await both()).join(" ") === "hello world")).toBe(true);
    expect(await first.locator("#doc").getAttribute("data-status")).toBe("current");

    // nothing is stuck on either device, as each tab reads it from its device
    expect(await second.evaluate(() => tab.stuck())).toBe(0);
    await laptop.close();
    await phone.context().close();
  }, 120_000);

  test("a reload keeps the copy; and the tab that held it may close", async () => {
    const context = await device();
    const first = await open(context, "holder");
    expect(await working(first)).toBe(true);
    expect(await first.evaluate(() => tab.add("kept", "Kept"))).toBe("ok");
    const second = await open(context, "follower");
    expect(await working(second)).toBe(true);
    expect(await until(async () => (await listed(second)).includes("kept"))).toBe(true);
    await first.close();
    // the second tab's worker holds the copy now, with what was written before
    expect(await second.evaluate(() => tab.add("after", "After"))).toBe("ok");
    expect(await second.evaluate(() => tab.list())).toContain("kept");
    await second.reload();
    await second.waitForFunction(() => "tab" in globalThis);
    await second.evaluate(() => tab.work());
    expect(await until(async () => (await listed(second)).includes("after"))).toBe(true);
    await context.close();
  }, 120_000);

  test("the inspector reads the origin's copy from a tab that does not hold it, and after a change of holder", async () => {
    const context = await device();
    const holder = await open(context, "holder");
    expect(await working(holder)).toBe(true);
    const page = await open(context, "inspecting");
    expect(await working(page)).toBe(true);
    expect(await page.evaluate(() => tab.add("seen", "Seen"))).toBe("ok");

    await page.getByRole("button", { name: "Open the Syncmesh inspector" }).click();
    const panel = page.getByRole("region", { name: "Syncmesh inspector" });
    const reads = (text: string) =>
      until(async () => ((await panel.textContent()) ?? "").includes(text));
    const show = (name: string) => panel.getByRole("tab", { name }).click();
    await show("Events");
    expect(await reads("pages")).toBe(true);
    await show("Writes");
    expect(await reads("Nothing is waiting")).toBe(true);

    // the tab whose worker answered goes away: the next holder's copy is read by the same panel
    await holder.close();
    expect(await page.evaluate(() => tab.add("later", "Later"))).toBe("ok");
    await show("Storage");
    // the row count of a table, which is the origin's copy and not this tab's
    expect(await reads("pages")).toBe(true);
    await page.close();
    await context.close();
  }, 120_000);

  test("with no bundler plugin: a two-line worker file, and `worker` says where it is", async () => {
    const context = await device();
    const page = await open(context, "by hand", "localhost", "/by-hand/");
    expect(await working(page)).toBe(true);
    expect(await page.evaluate(() => tab.add("made-by-hand", "By hand"))).toBe("ok");
    expect(await listed(page)).toContain("made-by-hand");
    // a worker started without an inspector serves no readings, and says so
    // SAFETY: this page's own surface, which has one member the other page's does not
    const refused = await page.evaluate(() =>
      (tab as TabSurface & { readonly inspect: () => Promise<string> }).inspect(),
    );
    expect(refused).toContain("without an inspector");
    // its copy is its own by name: the origin's other page, in this same browser, keeps another
    const other = await open(context, "plugin");
    expect(await working(other)).toBe(true);
    expect(await until(async () => (await listed(other)).includes("made-by-hand"))).toBe(true);
    const copies = await other.evaluate(async () => {
      const locks = await navigator.locks.query();
      return (locks.held ?? []).flatMap((lock) =>
        lock.name?.startsWith("syncmesh-mesh:") === true ? [lock.name] : [],
      );
    });
    // and each name keeps a copy per person beside the one nobody is signed in on (H24)
    expect(copies.toSorted()).toEqual([
      "syncmesh-mesh:/syncmesh",
      "syncmesh-mesh:/syncmesh-by-hand",
      "syncmesh-mesh:/syncmesh-by-hand@dev",
      "syncmesh-mesh:/syncmesh@dev",
    ]);
    await context.close();
  }, 120_000);

  test("a browser with no SharedWorker: one tab works, and a second says why it cannot", async () => {
    const context = await device();
    await context.addInitScript(() => {
      // Chrome on Android: the constructor is not there at all
      Reflect.deleteProperty(globalThis, "SharedWorker");
    });
    const first = await open(context, "only");
    expect(await working(first)).toBe(true);
    const second = await open(context, "second");
    expect(await until(async () => (await state(second)) === "blocked")).toBe(true);
    const said = await second.evaluate(() => tab.status().message);
    expect(said).toContain("This device's copy could not open");
    expect(said).toContain("no SharedWorker");
    // it never claims to be opening, and it is not a second copy: the first tab is untouched
    expect(await first.evaluate(() => tab.add("solo", "Solo"))).toBe("ok");
    // the tab that held the copy goes away: the one that waited is elected and works
    await first.close();
    expect(await until(async () => (await state(second)) !== "blocked")).toBe(true);
    await second.evaluate(() => tab.work());
    expect(await until(async () => (await listed(second)).includes("solo"))).toBe(true);
    await context.close();
  }, 120_000);

  test("a context with no locks and no private files: `blocked`, with the reason, never `opening`", async () => {
    const context = await device();
    const page = await open(context, "insecure", INSECURE);
    expect(await page.evaluate(() => globalThis.isSecureContext)).toBe(false);
    expect(await until(async () => (await state(page)) === "blocked")).toBe(true);
    const said = await page.evaluate(() => tab.status().message);
    expect(said).toContain("This device's copy could not open");
    expect(said).toContain("navigator.locks");
    // a call made there answers with the same reason, and does not wait
    expect(
      await page.evaluate(() => tab.add("x", "X").catch((cause: Error) => cause.message)),
    ).toContain("navigator.locks");
    await context.close();
  }, 120_000);
});
