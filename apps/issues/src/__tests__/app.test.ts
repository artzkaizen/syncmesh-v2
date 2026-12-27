import type { Browser, Page } from "playwright";

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

/** The tracker in real browsers: the built page, and the server it is served by, over one SQLite file. */
const APP = join(import.meta.dir, "../..");
const PORT = 4396;
const BASE = `http://localhost:${String(PORT)}`;

let workdir = "";
let server: Bun.Subprocess | undefined;
let browser: Browser;

const until = async (holds: () => Promise<boolean>): Promise<boolean> => {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await holds().catch(() => false)) return true;
    await Bun.sleep(40);
  }
  return false;
};

beforeAll(async () => {
  expect(Bun.spawnSync(["vp", "build"], { cwd: APP }).exitCode).toBe(0);
  workdir = mkdtempSync(join(tmpdir(), "issues-"));
  server = Bun.spawn(["bun", "--conditions=@syncmesh/source", join(APP, "src/server/index.ts")], {
    cwd: workdir,
    env: { ...Bun.env, PORT: String(PORT), WEB_DIR: join(APP, "dist") },
    stdout: "ignore",
    stderr: "inherit",
  });
  expect(await until(async () => (await fetch(BASE)).ok)).toBe(true);
  browser = await chromium.launch();
}, 90_000);

afterAll(async () => {
  await browser?.close();
  server?.kill("SIGTERM");
  await server?.exited;
  if (workdir !== "") rmSync(workdir, { recursive: true, force: true });
});

/** What a page threw: nothing, by the end. */
const failures: string[] = [];

/** A browser of its own, let in as somebody through the picker. */
const enter = async (name: string, role: string): Promise<Page> => {
  const page = await (await browser.newContext()).newPage();
  page.on("pageerror", (error) => failures.push(error.message));
  await page.goto(BASE);
  await page.getByRole("button", { name: `${name} @` }).click();
  await page.getByRole("button", { name: role, exact: true }).click();
  await page.getByRole("button", { name: `Enter as ${name}` }).click();
  await page.getByText("Open only").waitFor();
  return page;
};

/** The issue open beside the list. */
const panel = (page: Page) => page.locator("aside");

test("two people work on one issue, also while one of them has no network", async () => {
  const [ada, bo] = [await enter("Ada Okonkwo", "admin"), await enter("Bo Lindqvist", "member")];
  for (const page of [ada, bo]) await page.getByText("ENG-4", { exact: true }).click();
  const title = (await panel(ada).getByRole("heading").textContent()) ?? "";
  expect(await panel(bo).getByRole("heading").textContent()).toBe(title);

  await panel(ada).getByPlaceholder("Leave a comment…").fill("on it");
  await panel(ada).getByRole("button", { name: "Comment" }).click();
  expect(await until(async () => panel(bo).getByText("on it", { exact: true }).isVisible())).toBe(
    true,
  );

  await bo.context().setOffline(true);
  await panel(bo).getByPlaceholder("Leave a comment…").fill("from the train");
  await panel(bo).getByRole("button", { name: "Comment" }).click();
  expect(await until(async () => panel(bo).getByText("from the train").isVisible())).toBe(true);
  await Bun.sleep(300);
  expect(await panel(ada).getByText("from the train").count()).toBe(0);
  await bo.context().setOffline(false);
  expect(await until(async () => panel(ada).getByText("from the train").isVisible())).toBe(true);

  // filed with no server in reach it has no number, and it is given one when it gets there
  await bo.context().setOffline(true);
  await bo.getByLabel("New issue").fill("The tunnel drops the socket");
  await bo.keyboard.press("Enter");
  const filed = bo.getByRole("button", { name: "The tunnel drops the socket" });
  expect(await until(async () => (await filed.innerText()).includes("DES-•"))).toBe(true);
  await bo.context().setOffline(false);
  expect(await until(async () => /DES-\d+/.test(await filed.innerText()))).toBe(true);

  // the rules are the schema's: a member is offered no delete
  expect(await panel(bo).getByRole("button", { name: "Delete" }).isDisabled()).toBe(true);
  expect(await panel(ada).getByRole("button", { name: "Delete" }).isDisabled()).toBe(false);
  expect(failures).toEqual([]);
}, 60_000);
