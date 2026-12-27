import type pg from "pg";
import { UserError } from "rivetkit";
import { auth } from "./auth";
import { withOrg } from "./db";
import { allows, type Permission } from "./permissions";

/** Who is calling. Holds no role: roles are re-read from `member` on every check. */
export type Caller = { userId: string; organizationId: string; name: string };

export const forbidden = () => new UserError("Forbidden", { code: "forbidden" });

/**
 * Turns the Better Auth JWT a client sends on connect into a {@link Caller}.
 * Rejects a bad signature, the wrong audience, expiry, or a token minted for another practice.
 */
export async function identify(identityToken: string, organizationId: string): Promise<Caller> {
  const { payload } = await auth.api.verifyJWT({ body: { token: identityToken } });
  if (!payload || payload.org !== organizationId) throw forbidden();
  const name = await withOrg(organizationId, async (db) => {
    const { rows } = await db.query<{ name: string }>(
      `SELECT u.name FROM "member" m JOIN "user" u ON u.id = m."userId"
       WHERE m."organizationId" = $1 AND m."userId" = $2`,
      [organizationId, payload.sub],
    );
    return rows[0]?.name;
  });
  if (name === undefined) throw forbidden();
  return { userId: payload.sub, organizationId, name };
}

/**
 * Runs `fn` in one practice-scoped transaction, after checking — inside that same
 * transaction — that the caller is still a member whose role grants `permission`, and,
 * when `patientId` is given, is still on that patient's care team. Every route and every
 * actor action goes through here, so a revoked role or care-team entry stops the next call.
 */
export function authorized<T>(
  caller: Pick<Caller, "userId" | "organizationId">,
  permission: Permission,
  patientId: string | null,
  fn: (db: pg.PoolClient) => Promise<T>,
) {
  return withOrg(caller.organizationId, async (db) => {
    const member = await db.query<{ role: string }>(
      `SELECT role FROM "member" WHERE "organizationId" = $1 AND "userId" = $2`,
      [caller.organizationId, caller.userId],
    );
    const role = member.rows[0]?.role;
    if (role === undefined || !allows(role, permission)) throw forbidden();
    if (patientId !== null) {
      const team = await db.query(
        "SELECT 1 FROM care_team WHERE patient_id = $1 AND user_id = $2 AND ended_at IS NULL",
        [patientId, caller.userId],
      );
      if (team.rowCount === 0) throw forbidden();
    }
    return fn(db);
  });
}
