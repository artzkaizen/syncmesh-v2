import type { Browser, Page } from "playwright";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "playwright";
import { z } from "zod";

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

const signUp = async (page: Page, name: string) => {
  await page.getByRole("button", { name: "I need an account" }).click();
  await page.getByPlaceholder("Your name").fill(name);
  await page.getByPlaceholder("Email").fill(`${name.toLowerCase()}@example.com`);
  await page.getByPlaceholder("Password").fill("correct horse battery");
  await page.getByRole("button", { name: "Create account" }).click();
};

/** One call to better-auth with a browser's own cookies: what its admin screens would send. */
const authCall = async (page: Page, path: string, data: Readonly<Record<string, string>>) => {
  const answered = await page
    .context()
    .request.post(`${server.base}/api/auth${path}`, { data, headers: { origin: server.base } });
  expect(answered.status()).toBe(200);
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- a response body, parsed by whoever reads it
  const body: unknown = await answered.json();
  return body;
};

/**
 * Who holds the signed-in person's copy in this origin and who waits for it, as the browser's own
 * lock manager says. Each person has their own, beside the one nobody is signed in on.
 */
const copyLocks = (page: Page) =>
  page.evaluate(async () => {
    const all = await navigator.locks.query();
    const named = (lock: LockInfo) => lock.name?.startsWith("syncmesh-mesh:/syncmesh@") === true;
    return {
      held: (all.held ?? []).filter(named).length,
      waiting: (all.pending ?? []).filter(named).length,
    };
  });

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
    const rows = async () => server.pg`select body, "authorName", "organizationId" from notes`;
    expect(await until(async () => (await rows()).length === 1)).toBe(true);
    const [organization] = await server.pg`select id from organization`;
    expect((await rows())[0]).toEqual({
      body: "written on the laptop",
      authorName: "Ada",
      organizationId: organization?.id,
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

  test("two tabs of one browser share one copy; a reload keeps it; the tab that held it may close", async () => {
    const context = await browser.newContext();
    const open = async (): Promise<Page> => {
      const page = await context.newPage();
      page.on("pageerror", (error) => console.error("page error:", error.message));
      await page.goto(server.base);
      return page;
    };
    const first = await open();
    await signUp(first, "Tess");
    await first.getByPlaceholder("New organization").fill("Tabs");
    await first.getByRole("button", { name: "Create", exact: true }).click();
    await first.getByPlaceholder("Write a note").fill("from the first tab");
    await first.getByRole("button", { name: "Add" }).click();
    expect(await until(async () => (await notesOn(first)).length === 1)).toBe(true);

    // a second tab of the same browser: the same person, the same copy, no second database
    const second = await open();
    await second.getByRole("combobox", { name: "Organization" }).selectOption({ label: "Tabs" });
    expect(await until(async () => (await notesOn(second)).includes("from the first tab"))).toBe(
      true,
    );
    // one worker holds the copy and the other tab's waits its turn
    expect(await until(async () => (await copyLocks(second)).waiting === 1)).toBe(true);
    expect(await copyLocks(second)).toEqual({ held: 1, waiting: 1 });
    // what one tab writes is on the other's screen with nothing reloaded, and reaches the server once
    await second.getByPlaceholder("Write a note").fill("from the second tab");
    await second.getByRole("button", { name: "Add" }).click();
    expect(await until(async () => (await notesOn(first)).includes("from the second tab"))).toBe(
      true,
    );
    const rows = async () =>
      server.pg`select body from notes where "authorName" = 'Tess' order by body`;
    expect(await until(async () => (await rows()).length === 2)).toBe(true);

    // a reload keeps the copy and where this tab was working: nothing is chosen again
    await second.reload();
    expect(await until(async () => (await notesOn(second)).length === 2)).toBe(true);
    expect(await second.getByRole("combobox", { name: "Organization" }).inputValue()).not.toBe("");

    // the tab that held the copy closes: the other one's worker takes it over and goes on
    await first.close();
    expect(await until(async () => (await copyLocks(second)).held === 1)).toBe(true);
    expect(await until(async () => (await copyLocks(second)).waiting === 0)).toBe(true);
    await second.getByPlaceholder("Write a note").fill("after the first tab closed");
    await second.getByRole("button", { name: "Add" }).click();
    expect(await until(async () => (await notesOn(second)).length === 3)).toBe(true);
    expect(await until(async () => (await rows()).length === 3)).toBe(true);
    // and a tab opened after that finds the same copy, held by the one that stayed
    const third = await open();
    expect(await until(async () => (await notesOn(third)).length === 3)).toBe(true);
    await context.close();
  }, 120_000);

  test("a member removed in better-auth: their open tab stops being served within seconds", async () => {
    const owners = await device();
    await signUp(owners, "Olu");
    await owners.getByPlaceholder("New organization").fill("Initech");
    await owners.getByRole("button", { name: "Create", exact: true }).click();
    await owners.getByPlaceholder("Write a note").fill("the owner's note");
    await owners.getByRole("button", { name: "Add" }).click();
    expect(await until(async () => (await notesOn(owners)).length === 1)).toBe(true);
    const [organization] = await server.pg`select id from organization where name = 'Initech'`;
    const organizationId = String(organization?.id);

    // Ben signs up in his own browser, and joins by an invitation: better-auth's own two calls
    const bens = await device();
    await signUp(bens, "Ben");
    await bens.getByRole("button", { name: "Sign out" }).waitFor();
    const invited = await authCall(owners, "/organization/invite-member", {
      organizationId,
      email: "ben@example.com",
      role: "member",
    });
    await authCall(bens, "/organization/accept-invitation", {
      invitationId: z.object({ id: z.string() }).parse(invited).id,
    });
    // a reload asks the server who this is: the session's organization is where the tab starts,
    // and nothing on the page names it
    await bens.reload();
    expect(await until(async () => (await notesOn(bens)).includes("the owner's note"))).toBe(true);
    await bens.getByPlaceholder("Write a note").fill("ben's note");
    await bens.getByRole("button", { name: "Add" }).click();
    expect(await until(async () => (await notesOn(owners)).includes("ben's note"))).toBe(true);
    // a member may not delete: no button is drawn for him, and one is for the owner on each note
    expect(await bens.getByRole("button", { name: "Delete" }).count()).toBe(0);
    expect(await owners.getByRole("button", { name: "Delete" }).count()).toBe(2);

    // the tab's choice is its own and a reload keeps it
    await bens.reload();
    expect(await until(async () => (await notesOn(bens)).length === 2)).toBe(true);

    // the owner removes Ben in better-auth; nothing else is told
    const removedAt = performance.now();
    await authCall(owners, "/organization/remove-member", {
      organizationId,
      memberIdOrEmail: "ben@example.com",
    });
    // Ben's open tab says why it syncs nothing, and draws none of the organization's notes
    const ended = bens.getByRole("status");
    expect(await until(async () => (await ended.count()) === 1, 5_000)).toBe(true);
    const took = performance.now() - removedAt;
    expect(await ended.textContent()).toContain("ended this device's access");
    expect(await notesOn(bens)).toEqual([]);
    console.log(
      JSON.stringify({ measured: "a removed member's open tab", removedMs: Math.round(took) }),
    );
    expect(took).toBeLessThan(5_000);
    // what the owner writes next is not his to see, now or after a reload
    await owners.getByPlaceholder("Write a note").fill("after ben left");
    await owners.getByRole("button", { name: "Add" }).click();
    expect(await until(async () => (await notesOn(owners)).length === 3)).toBe(true);
    await bens.reload();
    expect(await until(async () => (await ended.count()) === 1, 5_000)).toBe(true);
    expect(await notesOn(bens)).toEqual([]);

    // signing out, with the auth library's own button, leaves the sign-in form
    await bens.getByRole("button", { name: "Sign out" }).click();
    expect(
      await until(async () => (await bens.getByRole("button", { name: "Sign in" }).count()) === 1),
    ).toBe(true);
  }, 120_000);

  test("the server wrote no file: the browser's rooms are served from the app's Postgres", () => {
    expect(server.written()).toEqual([]);
  });
});
