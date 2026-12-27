-- Run as clinic_owner, after Better Auth's migration has created "organization" and "user".
-- Every app table carries organization_id; RLS limits clinic_app to the practice in
-- app.organization_id, which withOrg() sets per transaction.

-- ── Where care happens ──────────────────────────────────────────────────────────────
CREATE TABLE clinic (
  id              text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  organization_id text NOT NULL REFERENCES "organization" (id),
  name            text NOT NULL,
  timezone        text NOT NULL,                      -- IANA, e.g. 'America/Chicago'
  UNIQUE (organization_id, id)
);

CREATE TABLE room (
  id              text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  organization_id text NOT NULL,
  clinic_id       text NOT NULL,
  name            text NOT NULL,
  FOREIGN KEY (organization_id, clinic_id) REFERENCES clinic (organization_id, id),
  UNIQUE (organization_id, id)
);

-- ── Who receives care ───────────────────────────────────────────────────────────────
CREATE TABLE patient (
  id              text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  organization_id text NOT NULL REFERENCES "organization" (id),
  mrn             text NOT NULL,                      -- medical record number, unique per practice
  given_name      text NOT NULL,
  family_name     text NOT NULL,
  birth_date      date NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, mrn),
  UNIQUE (organization_id, id)
);

-- Minimum necessary: a clinician reads a chart only while on that patient's care team.
CREATE TABLE care_team (
  organization_id text NOT NULL,
  patient_id      text NOT NULL,
  user_id         text NOT NULL REFERENCES "user" (id),
  relationship    text NOT NULL CHECK (relationship IN ('attending', 'primary_care', 'nursing', 'consulting')),
  added_by        text NOT NULL REFERENCES "user" (id),
  added_at        timestamptz NOT NULL DEFAULT now(),
  ended_at        timestamptz,
  FOREIGN KEY (organization_id, patient_id) REFERENCES patient (organization_id, id)
);
CREATE UNIQUE INDEX care_team_active ON care_team (organization_id, patient_id, user_id) WHERE ended_at IS NULL;

-- ── The chart ───────────────────────────────────────────────────────────────────────
CREATE TABLE allergy (
  id              text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  organization_id text NOT NULL,
  patient_id      text NOT NULL,
  substance       text NOT NULL,
  reaction        text NOT NULL,
  severity        text NOT NULL CHECK (severity IN ('mild', 'moderate', 'severe')),
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'resolved', 'entered_in_error')),
  version         integer NOT NULL DEFAULT 1,         -- optimistic concurrency: bumped on every update
  updated_by      text NOT NULL REFERENCES "user" (id),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, patient_id) REFERENCES patient (organization_id, id)
);
CREATE INDEX allergy_patient ON allergy (organization_id, patient_id);

-- Signed notes never change. A correction is a new row whose amends_id points at the original.
CREATE TABLE clinical_note (
  id              text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  organization_id text NOT NULL,
  patient_id      text NOT NULL,
  author_id       text NOT NULL REFERENCES "user" (id),
  body            text NOT NULL,
  signed_at       timestamptz NOT NULL DEFAULT now(),
  amends_id       text REFERENCES clinical_note (id),
  FOREIGN KEY (organization_id, patient_id) REFERENCES patient (organization_id, id)
);
CREATE INDEX clinical_note_patient ON clinical_note (organization_id, patient_id, signed_at);

-- ── The schedule ────────────────────────────────────────────────────────────────────
CREATE TABLE appointment (
  id              text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  organization_id text NOT NULL,
  clinic_id       text NOT NULL,
  room_id         text NOT NULL,
  provider_id     text NOT NULL REFERENCES "user" (id),
  patient_id      text NOT NULL,
  period          tstzrange NOT NULL CHECK (NOT isempty(period) AND lower_inc(period) AND NOT upper_inc(period)),
  status          text NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'checked_in', 'completed', 'cancelled', 'no_show')),
  booked_by       text NOT NULL REFERENCES "user" (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, clinic_id)  REFERENCES clinic (organization_id, id),
  FOREIGN KEY (organization_id, room_id)    REFERENCES room (organization_id, id),
  FOREIGN KEY (organization_id, patient_id) REFERENCES patient (organization_id, id),
  -- The database itself refuses a double booking: same provider or same room, overlapping
  -- time, at any clinic. This holds even if two actors (two clinics) book at once.
  EXCLUDE USING gist (provider_id WITH =, period WITH &&) WHERE (status <> 'cancelled'),
  EXCLUDE USING gist (room_id WITH =, period WITH &&) WHERE (status <> 'cancelled')
);
CREATE INDEX appointment_clinic_day ON appointment USING gist (organization_id, clinic_id, period);

-- ── Who did what, forever ───────────────────────────────────────────────────────────
CREATE TABLE audit_event (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id text NOT NULL REFERENCES "organization" (id),
  at              timestamptz NOT NULL DEFAULT now(),
  actor_user_id   text NOT NULL REFERENCES "user" (id),
  action          text NOT NULL,                      -- 'chart.read', 'allergy.update', 'note.sign', …
  patient_id      text,
  entity          text NOT NULL,
  entity_id       text NOT NULL,
  detail          jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_event_patient ON audit_event (organization_id, patient_id, at);

-- Append-only, enforced by the database rather than by app discipline.
CREATE FUNCTION reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER audit_event_append_only BEFORE UPDATE OR DELETE ON audit_event
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TRIGGER clinical_note_append_only BEFORE UPDATE OR DELETE ON clinical_note
  FOR EACH ROW EXECUTE FUNCTION reject_change();

-- ── Tenant isolation ────────────────────────────────────────────────────────────────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['clinic', 'room', 'patient', 'care_team', 'allergy', 'clinical_note', 'appointment', 'audit_event'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY same_practice ON %I USING (organization_id = current_setting(''app.organization_id'', true))
         WITH CHECK (organization_id = current_setting(''app.organization_id'', true))', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON clinic, room, patient, care_team, allergy, appointment TO clinic_app;
GRANT SELECT, INSERT ON clinical_note, audit_event TO clinic_app;   -- no UPDATE or DELETE granted at all
