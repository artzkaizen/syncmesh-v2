import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { createClient } from "rivetkit/client";
import { UserError } from "rivetkit";
import { z } from "zod";
import { authorized, type Caller } from "./access";
import { auth } from "./auth";
import { registry } from "./registry";
import type { Permission } from "./permissions";

/** How long a browser's Rivet token reaches its one actor. Also the longest a revoked user keeps receiving broadcasts. */
const RIVET_TOKEN_SECONDS = 300;

const { endpoint, namespace } = registry.parseConfig();
// Holds the engine credential (inside RIVET_ENDPOINT). Never sent to a browser.
const rivet = createClient<typeof registry>({ endpoint: process.env.RIVET_ENDPOINT });

const app = new Hono();

// 1. Better Auth: sign-up, sign-in, two-factor, organizations, /token, /jwks.
app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));

// 2. A grant to open one patient chart. Called on first open and on every reconnect.
app.post("/api/rivet/patient-chart", async (c) => {
  const { patientId } = z.object({ patientId: z.string() }).parse(await c.req.json());
  const caller = await session(c);
  await check(caller, { chart: ["read"] }, patientId);
  return grant(c, rivet.patientChart.getOrCreate([caller.organizationId, patientId]), caller);
});

// 3. A grant to open one clinic's day.
app.post("/api/rivet/clinic-day", async (c) => {
  const { clinicId, day } = z.object({ clinicId: z.string(), day: z.iso.date() }).parse(await c.req.json());
  const caller = await session(c);
  await check(caller, { schedule: ["read"] }, null);
  return grant(c, rivet.clinicDay.getOrCreate([caller.organizationId, clinicId, day]), caller);
});

registry.start();
export default app;

/** The signed-in user and their active practice, from Better Auth's session cookie. */
async function session(c: Context): Promise<Pick<Caller, "userId" | "organizationId">> {
  const found = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!found) throw new HTTPException(401, { message: "Sign in first" });
  const organizationId = found.session.activeOrganizationId;
  if (!organizationId) throw new HTTPException(409, { message: "Choose a practice first" });
  return { userId: found.user.id, organizationId };
}

/** The same check the actor runs, so a browser never even gets a token for a chart it can't read. */
async function check(caller: Pick<Caller, "userId" | "organizationId">, permission: Permission, patientId: string | null) {
  try {
    await authorized(caller, permission, patientId, async () => {});
  } catch (error) {
    if (error instanceof UserError) throw new HTTPException(403, { message: error.message });
    throw error;
  }
}

/**
 * Two tokens, for two layers. The Rivet token lets the browser reach exactly this actor and
 * nothing else (the gateway enforces it). The identity token is a 5-minute Better Auth JWT the
 * actor verifies in createConnState to learn who is calling.
 */
type Grantable = {
  resolve(): Promise<string>;
  issueToken(options: { subject: string; expiresIn: number }): Promise<{ token: string }>;
};

async function grant(c: Context, handle: Grantable, caller: Pick<Caller, "userId">) {
  const [actorId, rivetToken, identity] = await Promise.all([
    handle.resolve(),
    handle.issueToken({ subject: caller.userId, expiresIn: RIVET_TOKEN_SECONDS }),
    auth.api.getToken({ headers: c.req.raw.headers }),
  ]);
  c.header("Cache-Control", "no-store");
  return c.json({ endpoint, namespace, actorId, rivetToken: rivetToken.token, identityToken: identity.token });
}
