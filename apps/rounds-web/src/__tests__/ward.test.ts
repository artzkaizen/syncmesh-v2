import type { Browser, Page } from "playwright";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

/** The ward in real browsers: the built page, served by the server it talks to, over one SQLite file. */
const APP = join(import.meta.dir, "../..");
const PORT = 4394;
const BASE = `http://localhost:${String(PORT)}`;

let workdir = "";
let server: Bun.Subprocess | undefined;
let browser: Browser;

const until = async (holds: () => Promise<boolean>, ms = 15_000): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await holds().catch(() => false)) return true;
    await Bun.sleep(40);
  }
  return false;
};

beforeAll(async () => {
  expect(Bun.spawnSync(["vp", "build"], { cwd: APP }).exitCode).toBe(0);
  workdir = mkdtempSync(join(tmpdir(), "rounds-"));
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

/** A screen of its own: a fresh browser profile, so its own copy and its own device key. */
const screen = async (): Promise<Page> => {
  const page = await (await browser.newContext()).newPage();
  page.on("pageerror", (error) => console.error("page error:", error.message));
  await page.goto(BASE);
  return page;
};

describe("the ward, in browsers", () => {
  test("what is written on one screen is on the other, also when it was written offline", async () => {
    const [wall, phone] = [await screen(), await screen()];
    await wall.getByRole("button", { name: "Admit a patient" }).click();
    expect(await until(async () => (await phone.locator(".bed").count()) === 1)).toBe(true);
    await phone.getByRole("button", { name: "Record a blood pressure" }).click();
    expect(await until(async () => (await wall.locator(".reading").count()) === 1)).toBe(true);

    await phone.context().setOffline(true);
    await phone.getByRole("button", { name: "Correct" }).click();
    expect(await until(async () => (await phone.locator(".reading").count()) === 2)).toBe(true);
    expect(await wall.locator(".reading").count()).toBe(1);
    await phone.context().setOffline(false);
    expect(await until(async () => (await wall.locator(".amends").count()) === 1)).toBe(true);
    expect(await wall.getByRole("alert").count()).toBe(0);
  }, 60_000);
});
