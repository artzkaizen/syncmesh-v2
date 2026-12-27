import { asc, desc, eq } from "drizzle-orm";
import { partition, ranked, syncSchema } from "syncmesh";
import { z } from "zod";

import { observations, patients } from "./db/schema.js";

export const practice = partition("practice", {
  roles: ranked("owner", "clinician", "observer"),
});

export const schema = syncSchema({
  tables: {
    patients: {
      table: patients,
      partition: practice,
      allow: ({ user }) => ({ read: user.role("observer"), write: user.role("clinician") }),
    },
    observations: {
      table: observations,
      partition: practice,
      // a reading belongs with its patient
      follows: { table: patients, column: observations.patientId },
      allow: ({ user, row, and, eq: same, never }) => ({
        read: user.role("observer"),
        // nobody writes a reading in somebody else's name
        insert: and(user.role("clinician"), same(row.authorId, user.id)),
        // and nobody changes one: a correction is a reading of its own
        update: never,
        delete: never,
      }),
    },
  },
});

const { query, mutation } = schema;

export const procedures = {
  patients: {
    list: query
      .partition(practice)
      .handler(({ db }) => db.select().from(patients).orderBy(asc(patients.bed))),

    admit: mutation
      .partition(practice)
      .input(z.object({ id: z.string(), name: z.string().min(1), bed: z.string().min(1) }))
      .handler(async ({ db, input }) => {
        await db.insert(patients).values({ id: input.id, name: input.name, bed: input.bed });
      }),
  },

  observations: {
    /** One patient's readings, newest first, on whichever phone or screen they were taken. */
    list: query
      .partition(practice)
      .input(z.object({ patientId: z.string() }))
      .handler(({ db, input }) =>
        db
          .select()
          .from(observations)
          .where(eq(observations.patientId, input.patientId))
          .orderBy(desc(observations.takenAt)),
      ),

    record: mutation
      .partition(practice)
      .input(
        z.object({
          id: z.string(),
          patientId: z.string(),
          code: z.string().min(1),
          value: z.string().min(1),
          amends: z.string().optional(),
        }),
      )
      .handler(async ({ db, input, user }) => {
        await db.insert(observations).values({
          id: input.id,
          patientId: input.patientId,
          code: input.code,
          value: input.value,
          amends: input.amends ?? null,
          takenAt: new Date(),
          authorId: user.id,
        });
      }),
  },
};
