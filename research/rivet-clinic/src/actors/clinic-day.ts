import { DatabaseError } from "pg";
import { actor, event, UserError } from "rivetkit";
import { z } from "zod";
import { authorized, identify, type Caller } from "../access";
import { audit } from "../db";

const Book = z.object({
  providerId: z.string(),
  roomId: z.string(),
  patientId: z.string(),
  startsAt: z.iso.datetime({ offset: true }),
  endsAt: z.iso.datetime({ offset: true }),
});

export type Appointment = {
  id: string; providerId: string; roomId: string; patientId: string;
  startsAt: string; endsAt: string; status: string;
};

const appointmentColumns = `id, provider_id AS "providerId", room_id AS "roomId", patient_id AS "patientId",
  lower(period) AS "startsAt", upper(period) AS "endsAt", status`;

type AppointmentRow = Omit<Appointment, "startsAt" | "endsAt"> & { startsAt: Date; endsAt: Date };
const toAppointment = (row: AppointmentRow): Appointment => ({
  ...row, startsAt: row.startsAt.toISOString(), endsAt: row.endsAt.toISOString(),
});

/** `[organizationId, clinicId, day]`, with `day` as `YYYY-MM-DD` in the clinic's own time zone. */
function dayKey(key: readonly string[]) {
  const [organizationId, clinicId, day] = key;
  if (organizationId === undefined || clinicId === undefined || day === undefined) {
    throw new Error("clinicDay key is [org, clinic, day]");
  }
  return { organizationId, clinicId, day };
}

/** Postgres's code for an EXCLUDE constraint violation: the slot overlaps a live booking. */
const EXCLUSION_VIOLATION = "23P01";

/**
 * One actor per clinic per day: the front desk's live schedule and waiting-room board.
 * Postgres is the record and refuses double bookings itself (the EXCLUDE constraints), so
 * a provider booked at two clinics at once is caught even though those are two actors.
 */
export const clinicDay = actor({
  options: { name: "Clinic day", icon: "calendar-day" },

  events: { scheduleChanged: event<Appointment>() },

  createConnState: async (c, params: { identityToken: string }): Promise<Caller> => {
    const { organizationId } = dayKey(c.key);
    const caller = await identify(params.identityToken, organizationId);
    await authorized(caller, { schedule: ["read"] }, null, async () => {});
    return caller;
  },

  actions: {
    list: (c) => {
      const { clinicId, day } = dayKey(c.key);
      return authorized(c.conn.state, { schedule: ["read"] }, null, async (db) => {
        const { rows } = await db.query<AppointmentRow>(
          `SELECT ${appointmentColumns} FROM appointment
           WHERE clinic_id = $1 AND status <> 'cancelled'
             AND period && (SELECT tstzrange(($2::date)::timestamp AT TIME ZONE timezone,
                                             ($2::date + 1)::timestamp AT TIME ZONE timezone)
                            FROM clinic WHERE id = $1)
           ORDER BY lower(period)`,
          [clinicId, day],
        );
        return rows.map(toAppointment);
      });
    },

    // Confirmed when this returns. The INSERT only happens if the room is in this clinic, the
    // provider is in this practice and the slot starts on this actor's day; the EXCLUDE
    // constraints then refuse any overlap for that provider or room.
    book: async (c, input: z.input<typeof Book>) => {
      const caller = c.conn.state;
      const { clinicId, day } = dayKey(c.key);
      const slot = Book.parse(input);
      let booked: Appointment;
      try {
        booked = await authorized(caller, { schedule: ["book"] }, null, async (db) => {
          const { rows } = await db.query<AppointmentRow>(
            `INSERT INTO appointment (organization_id, clinic_id, room_id, provider_id, patient_id, period, booked_by)
             SELECT k.organization_id, k.id, r.id, $3, $4, tstzrange($5, $6, '[)'), $7
             FROM clinic k JOIN room r ON r.clinic_id = k.id
             WHERE k.id = $1 AND r.id = $2
               AND ($5::timestamptz AT TIME ZONE k.timezone)::date = $8::date
               AND EXISTS (SELECT 1 FROM "member" WHERE "organizationId" = k.organization_id AND "userId" = $3)
             RETURNING ${appointmentColumns}`,
            [clinicId, slot.roomId, slot.providerId, slot.patientId, slot.startsAt, slot.endsAt, caller.userId, day],
          );
          if (rows[0] === undefined) throw new UserError("That room, provider or day doesn't fit this clinic day", { code: "bad_slot" });
          const appointment = toAppointment(rows[0]);
          await audit(db, {
            userId: caller.userId, action: "appointment.book", patientId: slot.patientId,
            entity: "appointment", entityId: appointment.id,
          });
          return appointment;
        });
      } catch (error) {
        if (error instanceof DatabaseError && error.code === EXCLUSION_VIOLATION) {
          throw new UserError("That provider or room is already booked then", { code: "slot_taken" });
        }
        throw error;
      }
      c.broadcast("scheduleChanged", booked);
      return booked;
    },

    checkIn: (c, id: string) => move(c, id, "booked", "checked_in", { schedule: ["check_in"] }),
    cancel: (c, id: string) => move(c, id, "booked", "cancelled", { schedule: ["cancel"] }),
  },
});

/** Moves one appointment between statuses, then tells every screen watching this clinic day. */
async function move(
  c: { key: readonly string[]; conn: { state: Caller }; broadcast: (name: "scheduleChanged", a: Appointment) => void },
  id: string,
  from: string,
  to: string,
  permission: { schedule: ("check_in" | "cancel")[] },
) {
  const { clinicId } = dayKey(c.key);
  const changed = await authorized(c.conn.state, permission, null, async (db) => {
    const { rows } = await db.query<AppointmentRow>(
      `UPDATE appointment SET status = $1 WHERE id = $2 AND clinic_id = $3 AND status = $4 RETURNING ${appointmentColumns}`,
      [to, id, clinicId, from],
    );
    if (rows[0] === undefined) throw new UserError(`Not a ${from} appointment in this clinic`, { code: "not_found" });
    const appointment = toAppointment(rows[0]);
    await audit(db, {
      userId: c.conn.state.userId, action: `appointment.${to}`, patientId: appointment.patientId,
      entity: "appointment", entityId: id,
    });
    return appointment;
  });
  c.broadcast("scheduleChanged", changed);
  return changed;
}
