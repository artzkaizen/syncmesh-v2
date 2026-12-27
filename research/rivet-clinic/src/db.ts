import pg from "pg";

/** Connects as `clinic_app`: row-level security applies to every app table. */
export const appPool = new pg.Pool({ connectionString: process.env.APP_DATABASE_URL });

/** Connects as `clinic_auth`: owns Better Auth's tables. Only Better Auth uses it. */
export const authPool = new pg.Pool({ connectionString: process.env.AUTH_DATABASE_URL });

/**
 * Runs `fn` in one transaction with `app.organization_id` set, so RLS shows only that
 * practice's rows. Commits when `fn` resolves, rolls back when it throws.
 */
export async function withOrg<T>(organizationId: string, fn: (db: pg.PoolClient) => Promise<T>) {
  const db = await appPool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.organization_id', $1, true)", [organizationId]);
    const result = await fn(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}

/** Appends one row to the audit trail inside the caller's transaction. */
export async function audit(
  db: pg.PoolClient,
  entry: { userId: string; action: string; patientId?: string; entity: string; entityId: string; detail?: object },
) {
  await db.query(
    `INSERT INTO audit_event (organization_id, actor_user_id, action, patient_id, entity, entity_id, detail)
     VALUES (current_setting('app.organization_id'), $1, $2, $3, $4, $5, $6)`,
    [entry.userId, entry.action, entry.patientId ?? null, entry.entity, entry.entityId, entry.detail ?? {}],
  );
}
