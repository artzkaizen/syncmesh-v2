import type { Browser, Page } from "playwright";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "playwright";
import { z } from "zod";

import { root, startServer, until } from "./fixtures.js";

/**
 * The app as two processes on one database, with a page open on each in a real browser. One of
 * them runs sync and the other passes it everything; the pages cannot tell which is which.
 */
const FIRST = 4393;
const SECOND = 4394;
const inside = (port: number): string => `http://127.0.0.1:${String(port)}`;

const notesOn = (page: Page) => page.locator("section li span").allTextContents();
const shows = (page: Page, body: string) =>
  until(async () => (await notesOn(page)).includes(body), 20_000);

const writes = async (page: Page, body: string): Promise<void> => {
  await page.getByPlaceholder("Write a note").fill(body);
  await page.getByRole("button", { name: "Add" }).click();
};
const lastWrite = (page: Page, reads: string) =>
  until(async () => (await page.getByLabel("Last write").textContent()) === reads, 20_000);

const signUp = async (page: Page, name: string): Promise<void> => {
  await page.getByRole("button", { name: "I need an account" }).click();
  await page.getByPlaceholder("Your name").fill(name);
  await page.getByPlaceholder("Email").fill(`${name.toLowerCase()}@example.com`);
  await page.getByPlaceholder("Password").fill("correct horse battery");
  await page.getByRole("button", { name: "Create account" }).click();
};

const idOf = z.object({ id: z.string() });

describe.if(root !== "")("the notes app as two processes", () => {
  let server: Awaited<ReturnType<typeof startServer>>;
  let second: Awaited<ReturnType<typeof server.run>>;
  let browser: Browser;
  const page = async (base: string): Promise<Page> => {
    const opened = await (await browser.newContext()).newPage();
    opened.on("pageerror", (error) => console.error("page error:", error.message));
    await opened.goto(base);
    return opened;
  };
  /** The server has it: a row in the app's own table, whichever process took it in. */
  const stored = (body: string) =>
    until(async () => {
      const rows = await server.pg`select 1 from notes where body = ${body}`;
      return rows.length === 1;
    }, 20_000);
  /** One call to better-auth in the process a page is on, with the page's own cookies. */
  const authCall = async (from: Page, path: string, data: Readonly<Record<string, string>>) => {
    const { origin } = new URL(from.url());
    const { request } = from.context();
    const answered = await request.post(`${origin}/api/auth${path}`, { data, headers: { origin } });
    expect(answered.status()).toBe(200);
    return idOf.partial().parse(await answered.json());
  };

  beforeAll(async () => {
    const built = Bun.spawnSync(["vp", "build"], { cwd: join(import.meta.dir, "../..") });
    expect(built.exitCode).toBe(0);
    server = await startServer(FIRST, { address: inside(FIRST) });
    second = await server.run(SECOND, inside(SECOND));
    browser = await chromium.launch();
  }, 90_000);
  afterAll(async () => {
    await browser.close();
    await server.stop();
  });

  test("a page on each: sign-in, enrolment and every write are the same through both", async () => {
    const onFirst = await page(server.base);
    await signUp(onFirst, "Ada");
    await onFirst.getByPlaceholder("New organization").fill("Acme");
    await onFirst.getByRole("button", { name: "Create", exact: true }).click();
    await writes(onFirst, "written on the first");
    expect(await stored("written on the first")).toBe(true);

    // the same person on another device, whose page and cookie are the second process's own
    const onSecond = await page(second.base);
    await onSecond.getByPlaceholder("Email").fill("ada@example.com");
    await onSecond.getByPlaceholder("Password").fill("correct horse battery");
    await onSecond.getByRole("button", { name: "Sign in" }).click();
    await onSecond.getByRole("combobox", { name: "Organization" }).selectOption({ label: "Acme" });
    expect(await shows(onSecond, "written on the first")).toBe(true);
    await writes(onSecond, "written on the second");
    expect(await lastWrite(onSecond, "accepted")).toBe(true);
    expect(await shows(onFirst, "written on the second")).toBe(true);
    const rows = await server.pg`select body from notes order by body`;
    expect([...rows]).toMatchObject([
      { body: "written on the first" },
      { body: "written on the second" },
    ]);
  }, 120_000);

  test("a member removed through the process that does not run sync loses access within seconds", async () => {
    const owners = await page(second.base);
    await signUp(owners, "Olu");
    await owners.getByPlaceholder("New organization").fill("Initech");
    await owners.getByRole("button", { name: "Create", exact: true }).click();
    await writes(owners, "the owner's note");
    expect(await stored("the owner's note")).toBe(true);
    const [organization] = await server.pg`select id from organization where name = 'Initech'`;
    const organizationId = String(organization?.id);

    // Ben's page is on the process that runs sync; the invitation is accepted there
    const bens = await page(server.base);
    await signUp(bens, "Ben");
    await bens.getByRole("button", { name: "Sign out" }).waitFor();
    const invited = await authCall(owners, "/organization/invite-member", {
      organizationId,
      email: "ben@example.com",
      role: "member",
    });
    await authCall(bens, "/organization/accept-invitation", { invitationId: invited.id ?? "" });
    await bens.reload();
    expect(await shows(bens, "the owner's note")).toBe(true);

    // better-auth in the second process is what hears of the removal; the first ends the access
    const removedAt = performance.now();
    await authCall(owners, "/organization/remove-member", {
      organizationId,
      memberIdOrEmail: "ben@example.com",
    });
    const ended = bens.getByRole("status");
    expect(await until(async () => (await ended.count()) === 1, 5_000)).toBe(true);
    const took = performance.now() - removedAt;
    expect(await ended.textContent()).toContain("ended this device's access");
    expect(await notesOn(bens)).toEqual([]);
    console.log(
      JSON.stringify({
        measured: "removed through the other process",
        removedMs: Math.round(took),
      }),
    );
  }, 120_000);

  test("the process that runs sync is killed: the other page carries on, and both agree once it is back", async () => {
    const onFirst = await page(server.base);
    await signUp(onFirst, "Tess");
    await onFirst.getByPlaceholder("New organization").fill("Failover");
    await onFirst.getByRole("button", { name: "Create", exact: true }).click();
    await writes(onFirst, "before");
    expect(await stored("before")).toBe(true);
    const onSecond = await page(second.base);
    await onSecond.getByPlaceholder("Email").fill("tess@example.com");
    await onSecond.getByPlaceholder("Password").fill("correct horse battery");
    await onSecond.getByRole("button", { name: "Sign in" }).click();
    await onSecond
      .getByRole("combobox", { name: "Organization" })
      .selectOption({ label: "Failover" });
    expect(await shows(onSecond, "before")).toBe(true);

    server.first.child.kill("SIGKILL");
    await server.first.child.exited;
    const killedAt = performance.now();
    // both people go on writing: one page's own process is gone, the other's takes over
    await writes(onFirst, "written with no server in reach");
    await writes(onSecond, "written during the hand-over");
    expect(await lastWrite(onSecond, "accepted")).toBe(true);
    const took = performance.now() - killedAt;
    console.log(
      JSON.stringify({
        measured: "accepted again after the owner was killed",
        ms: Math.round(took),
      }),
    );
    expect(took).toBeLessThan(10_000);
    expect(await notesOn(onFirst)).toContain("written with no server in reach");

    // the first comes back on its own port, and passes to the second now
    await server.run(FIRST, inside(FIRST));
    expect(await lastWrite(onFirst, "accepted")).toBe(true);
    expect(await shows(onFirst, "written during the hand-over")).toBe(true);
    expect(await shows(onSecond, "written with no server in reach")).toBe(true);
    const [count] = await server.pg`
      select count(*)::int as n from notes where "authorName" = 'Tess'`;
    expect(count?.n).toBe(3);
  }, 120_000);
});
