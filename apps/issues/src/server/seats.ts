import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import type { Db } from "./db.js";

import { Id, ROLES, Role, WORKSPACE_ID } from "../domain.js";
import { workspace } from "../schema.js";

/** Who has come in, and in what role. The app's own table: nothing about it syncs. */
export const seat = sqliteTable("seat", {
  account: text().primaryKey(),
  role: text({ enum: ROLES }).notNull(),
});

const COOKIE = "issues_as";
const Entering = z.object({ account: Id, role: Role });

/** Who a request says it is from: a browser by its cookie, a phone by the token it was given. */
const claimed = (request: Request): string | undefined => {
  const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "");
  const held = bearer ?? new Bun.CookieMap(request.headers.get("cookie") ?? "").get(COOKIE);
  return held === null || held === "" ? undefined : held;
};

const gone = (): string =>
  new Bun.Cookie(COOKIE, "", { httpOnly: true, path: "/", maxAge: 0 }).toString();

/**
 * This tracker's sign-in, which is a question and not a proof: whoever reaches the port says who
 * they are and in what role. An app whose people sign in hands `auth` its own library in place of
 * this file, as `apps/notes` does.
 */
export const createSeats = (db: Db) => {
  const roleOf = async (account: string): Promise<Role | undefined> => {
    const [held] = await db.select().from(seat).where(eq(seat.account, account));
    return held?.role;
  };
  return {
    auth: {
      user: async (request: Request) => {
        const account = claimed(request);
        if (account === undefined || (await roleOf(account)) === undefined) return undefined;
        return { id: account };
      },
      memberships: async ({ id }: { readonly id: string }) => {
        const role = await roleOf(id);
        return role === undefined ? [] : [workspace.membership(WORKSPACE_ID, role)];
      },
      active: () => ({ workspaceId: WORKSPACE_ID }),
    },

    /** `POST /enter`: takes the seat asked for. `entered` is told, so devices already in it hear. */
    enter: async (request: Request, entered: (account: string) => Promise<void>) => {
      const asked = Entering.safeParse(await request.json().catch(() => undefined));
      if (!asked.success) return Response.json({ code: "BadSeat" }, { status: 400 });
      const { account, role } = asked.data;
      await db
        .insert(seat)
        .values({ account, role })
        .onConflictDoUpdate({ target: seat.account, set: { role } });
      await entered(account);
      const kept = new Bun.Cookie(COOKIE, account, { httpOnly: true, sameSite: "lax", path: "/" });
      return new Response(null, { status: 204, headers: { "set-cookie": kept.toString() } });
    },

    /** `POST /leave`. */
    leave: () => new Response(null, { status: 204, headers: { "set-cookie": gone() } }),

    /** `POST /forget`: leaves, and has the browser drop all it keeps for this app, in every tab. */
    forget: () =>
      new Response(null, {
        status: 204,
        headers: { "set-cookie": gone(), "clear-site-data": '"storage"' },
      }),
  };
};
