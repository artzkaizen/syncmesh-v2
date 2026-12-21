import type { Browser, Page } from "playwright";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "playwright";

import { root, startServer, until } from "./fixtures.js";

/**
 * The app as a person uses it: the built client served by the server, in a real browser, with
 * its own database in the origin's private file system. Two browsers are two devices.
 */
const PORT = 4392;
let server: Awaited<ReturnType<typeof startServer>>;
let browser: Browser;

/** A fresh browser profile on the app: its own cookies, its own OPFS, its own device key. */
const device = async (): Promise<Page> => {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("pageerror", (error) => console.error("page error:", error.message));
  await page.goto(server.base);
  return page;
};

const notesOn = (page: Page) => page.locator("section li span").allTextContents();

describe.if(root !== "")("the notes app in a browser", () => {
  beforeAll(async () => {
    // the client as it ships: built once, served by the server it talks to
    expect(Bun.spawnSync(["vp", "build"], { cwd: join(import.meta.dir, "../..") }).exitCode).toBe(
      0,
    );
    server = await startServer(PORT);
    browser = await chromium.launch();
  }, 90_000);
  afterAll(async () => {
    await browser.close();
    await server.stop();
  });

  test("sign up, make an organization, write a note: it is in Postgres and on a second device", async () => {
    const laptop = await device();
    await laptop.getByRole("button", { name: "I need an account" }).click();
    await laptop.getByPlaceholder("Your name").fill("Ada");
    await laptop.getByPlaceholder("Email").fill("ada@example.com");
    await laptop.getByPlaceholder("Password").fill("correct horse battery");
    await laptop.getByRole("button", { name: "Create account" }).click();

    await laptop.getByPlaceholder("New organization").fill("Acme");
    await laptop.getByRole("button", { name: "Create", exact: true }).click();

    // the organization exists only on the server until now; the device enrols and opens its copy
    await laptop.getByPlaceholder("Write a note").fill("written on the laptop");
    await laptop.getByRole("button", { name: "Add" }).click();
    expect(await until(async () => (await notesOn(laptop)).includes("written on the laptop"))).toBe(
      true,
    );
    // the write returned the write: the server's own receipt for it arrives, and the screen says so
    const lastWrite = laptop.getByLabel("Last write");
    expect(await until(async () => (await lastWrite.textContent()) === "accepted")).toBe(true);
    // the owner may delete, so the button is drawn for them
    expect(
      await until(async () => (await laptop.getByRole("button", { name: "Delete" }).count()) === 1),
    ).toBe(true);

    // the server's copy is a row in the app's own table, under the organization better-auth made
    const rows = async () => server.pg`select body, "authorName", "_partition" from notes`;
    expect(await until(async () => (await rows()).length === 1)).toBe(true);
    const [organization] = await server.pg`select id from organization`;
    expect((await rows())[0]).toEqual({
      body: "written on the laptop",
      authorName: "Ada",
      _partition: `organization:${String(organization?.id)}`,
    });

    // a second device of the same person: signs in, chooses the organization, receives the note
    const phone = await device();
    await phone.getByPlaceholder("Email").fill("ada@example.com");
    await phone.getByPlaceholder("Password").fill("correct horse battery");
    await phone.getByRole("button", { name: "Sign in" }).click();
    await phone.getByRole("combobox", { name: "Organization" }).selectOption({ label: "Acme" });
    expect(await until(async () => (await notesOn(phone)).includes("written on the laptop"))).toBe(
      true,
    );

    // and what the phone writes reaches the laptop's open screen, with nothing reloaded
    await phone.getByPlaceholder("Write a note").fill("written on the phone");
    await phone.getByRole("button", { name: "Add" }).click();
    expect(await until(async () => (await notesOn(laptop)).includes("written on the phone"))).toBe(
      true,
    );
    expect(await until(async () => (await rows()).length === 2)).toBe(true);
  }, 120_000);
});
