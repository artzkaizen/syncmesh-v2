import { actor, event, UserError } from "rivetkit";
import { z } from "zod";
import { authorized, identify, type Caller } from "../access";
import { audit } from "../db";

const Severity = z.enum(["mild", "moderate", "severe"]);
const AddAllergy = z.object({ substance: z.string().min(1), reaction: z.string().min(1), severity: Severity });
const UpdateAllergy = AddAllergy.extend({
  id: z.string(),
  expectedVersion: z.number().int().positive(),
  status: z.enum(["active", "resolved", "entered_in_error"]),
});
const SignNote = z.object({ body: z.string().min(1), amendsId: z.string().optional() });

export type Allergy = {
  id: string; substance: string; reaction: string; severity: string;
  status: string; version: number; updatedBy: string; updatedAt: string;
};
export type Note = { id: string; authorId: string; body: string; signedAt: string; amendsId: string | null };
export type Viewer = { userId: string; name: string };

const allergyColumns = `id, substance, reaction, severity, status, version,
  updated_by AS "updatedBy", updated_at AS "updatedAt"`;
const noteColumns = `id, author_id AS "authorId", body, signed_at AS "signedAt", amends_id AS "amendsId"`;

/** `pg` returns timestamptz as Date; events and action results carry ISO strings. */
const toAllergy = (row: Omit<Allergy, "updatedAt"> & { updatedAt: Date }): Allergy => ({ ...row, updatedAt: row.updatedAt.toISOString() });
const toNote = (row: Omit<Note, "signedAt"> & { signedAt: Date }): Note => ({ ...row, signedAt: row.signedAt.toISOString() });

/** `[organizationId, patientId]`. The server route builds it; a client can't name another chart. */
function chartKey(key: readonly string[]) {
  const [organizationId, patientId] = key;
  if (organizationId === undefined || patientId === undefined) throw new Error("patientChart key is [org, patient]");
  return { organizationId, patientId };
}

/**
 * One actor per patient chart. It holds no clinical data of its own: Postgres is the record.
 * The actor is where everyone looking at this chart meets — it authenticates each socket,
 * re-authorizes each call, writes through to Postgres, and broadcasts what committed.
 */
export const patientChart = actor({
  options: { name: "Patient chart", icon: "notes-medical" },

  events: {
    allergyChanged: event<Allergy>(),
    noteSigned: event<Note>(),
    viewers: event<Viewer[]>(),
  },

  // Runs for every new socket, including each reconnect after the 5-minute Rivet token expires.
  createConnState: async (c, params: { identityToken: string }): Promise<Caller> => {
    const { organizationId, patientId } = chartKey(c.key);
    const caller = await identify(params.identityToken, organizationId);
    await authorized(caller, { chart: ["read"] }, patientId, async () => {});
    return caller;
  },

  onConnect: (c) => c.broadcast("viewers", viewers(c.conns.values())),
  onDisconnect: (c) => c.broadcast("viewers", viewers(c.conns.values())),

  actions: {
    getChart: (c) => {
      const caller = c.conn.state;
      const { patientId } = chartKey(c.key);
      return authorized(caller, { chart: ["read"] }, patientId, async (db) => {
        await audit(db, { userId: caller.userId, action: "chart.read", patientId, entity: "patient", entityId: patientId });
        const allergies = await db.query(`SELECT ${allergyColumns} FROM allergy WHERE patient_id = $1 ORDER BY substance`, [patientId]);
        const notes = await db.query(`SELECT ${noteColumns} FROM clinical_note WHERE patient_id = $1 ORDER BY signed_at`, [patientId]);
        return { allergies: allergies.rows.map(toAllergy), notes: notes.rows.map(toNote) };
      });
    },

    addAllergy: async (c, input: z.input<typeof AddAllergy>) => {
      const caller = c.conn.state;
      const { patientId } = chartKey(c.key);
      const fields = AddAllergy.parse(input);
      const allergy = await authorized(caller, { chart: ["write"] }, patientId, async (db) => {
        const { rows } = await db.query(
          `INSERT INTO allergy (organization_id, patient_id, substance, reaction, severity, updated_by)
           VALUES (current_setting('app.organization_id'), $1, $2, $3, $4, $5) RETURNING ${allergyColumns}`,
          [patientId, fields.substance, fields.reaction, fields.severity, caller.userId],
        );
        const added = toAllergy(rows[0]);
        await audit(db, { userId: caller.userId, action: "allergy.add", patientId, entity: "allergy", entityId: added.id, detail: fields });
        return added;
      });
      c.broadcast("allergyChanged", allergy);
      return allergy;
    },

    // The UPDATE only matches the version the clinician was looking at. If someone saved in
    // between, nothing changes and the caller gets "conflict" with the version now stored.
    updateAllergy: async (c, input: z.input<typeof UpdateAllergy>) => {
      const caller = c.conn.state;
      const { patientId } = chartKey(c.key);
      const { id, expectedVersion, ...fields } = UpdateAllergy.parse(input);
      const allergy = await authorized(caller, { chart: ["write"] }, patientId, async (db) => {
        const { rows } = await db.query(
          `UPDATE allergy SET substance = $1, reaction = $2, severity = $3, status = $4,
             version = version + 1, updated_by = $5, updated_at = now()
           WHERE id = $6 AND patient_id = $7 AND version = $8 RETURNING ${allergyColumns}`,
          [fields.substance, fields.reaction, fields.severity, fields.status, caller.userId, id, patientId, expectedVersion],
        );
        if (rows[0] === undefined) {
          const current = await db.query<{ version: number }>(
            "SELECT version FROM allergy WHERE id = $1 AND patient_id = $2", [id, patientId],
          );
          const currentVersion = current.rows[0]?.version;
          if (currentVersion === undefined) throw new UserError("No such allergy", { code: "not_found" });
          throw new UserError("Someone else changed this allergy", { code: "conflict", metadata: { currentVersion } });
        }
        const updated = toAllergy(rows[0]);
        await audit(db, {
          userId: caller.userId, action: "allergy.update", patientId, entity: "allergy", entityId: id,
          detail: { ...fields, version: updated.version },
        });
        return updated;
      });
      c.broadcast("allergyChanged", allergy);
      return allergy;
    },

    // There is no edit or delete action. A correction is a new signed note that amends the old one.
    signNote: async (c, input: z.input<typeof SignNote>) => {
      const caller = c.conn.state;
      const { patientId } = chartKey(c.key);
      const { body, amendsId } = SignNote.parse(input);
      const note = await authorized(caller, { chart: ["sign"] }, patientId, async (db) => {
        const { rows } = await db.query(
          `INSERT INTO clinical_note (organization_id, patient_id, author_id, body, amends_id)
           SELECT current_setting('app.organization_id'), $1, $2, $3, $4
           WHERE $4::text IS NULL OR EXISTS (SELECT 1 FROM clinical_note WHERE id = $4 AND patient_id = $1)
           RETURNING ${noteColumns}`,
          [patientId, caller.userId, body, amendsId ?? null],
        );
        if (rows[0] === undefined) throw new UserError("The amended note isn't in this chart", { code: "not_found" });
        const signed = toNote(rows[0]);
        await audit(db, {
          userId: caller.userId, action: amendsId ? "note.amend" : "note.sign", patientId,
          entity: "clinical_note", entityId: signed.id, detail: { amendsId: amendsId ?? null },
        });
        return signed;
      });
      c.broadcast("noteSigned", note);
      return note;
    },
  },
});

function viewers(conns: Iterable<{ state: Caller }>): Viewer[] {
  return [...conns].map(({ state }) => ({ userId: state.userId, name: state.name }));
}
