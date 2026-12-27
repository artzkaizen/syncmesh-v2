-- Smoke test for the database guarantees. Run as a superuser on a database migrated from ./drizzle:
--   psql -v ON_ERROR_STOP=1 -f scripts/verify.sql
-- Every refusal is asserted: `expect_refusal` fails the script when the statement succeeds. Rolls back at the end.
\set QUIET on
\o /dev/null
BEGIN;

CREATE FUNCTION pg_temp.expect_refusal(label text, statement text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE statement;
  RAISE EXCEPTION 'FAIL: % was accepted', label;
EXCEPTION WHEN others THEN
  IF SQLERRM LIKE 'FAIL:%' THEN RAISE; END IF;
  RAISE NOTICE 'ok  % refused: %', label, SQLERRM;
END $$;

-- Two practices, A and B, one doctor each.
INSERT INTO "user" (id, name, email, kind) VALUES
  ('a0000000-0000-7000-8000-000000000001', 'Dr. Weber', 'weber@a.test', 'staff'),
  ('b0000000-0000-7000-8000-000000000001', 'Dr. Yilmaz', 'yilmaz@b.test', 'staff');
INSERT INTO organization (id, name, slug, created_at) VALUES
  ('a0000000-0000-7000-8000-00000000000a', 'Praxis A', 'a', now()),
  ('b0000000-0000-7000-8000-00000000000b', 'Praxis B', 'b', now());
INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES
  ('a0000000-0000-7000-8000-0000000000e1', 'a0000000-0000-7000-8000-00000000000a', 'a0000000-0000-7000-8000-000000000001', 'owner', now()),
  ('b0000000-0000-7000-8000-0000000000e1', 'b0000000-0000-7000-8000-00000000000b', 'b0000000-0000-7000-8000-000000000001', 'owner', now());
INSERT INTO practice_profile (org_id, legal_name, time_zone, locale, jurisdiction) VALUES
  ('a0000000-0000-7000-8000-00000000000a', 'Praxis A GbR', 'Europe/Berlin', 'de-DE', 'DE'),
  ('b0000000-0000-7000-8000-00000000000b', 'Praxis B GbR', 'Europe/Berlin', 'de-DE', 'DE');
INSERT INTO staff (id, org_id, member_id, user_id, title, first_name, last_name, display_name, clinical) VALUES
  ('a0000000-0000-7000-8000-0000000000f1', 'a0000000-0000-7000-8000-00000000000a', 'a0000000-0000-7000-8000-0000000000e1', 'a0000000-0000-7000-8000-000000000001', 'Dr. med.', 'Jana', 'Weber', 'Dr. Weber', true),
  ('b0000000-0000-7000-8000-0000000000f1', 'b0000000-0000-7000-8000-00000000000b', 'b0000000-0000-7000-8000-0000000000e1', 'b0000000-0000-7000-8000-000000000001', 'Dr.', 'Can', 'Yilmaz', 'Dr. Yilmaz', true);

-- A patient of A: a German name with a title, two middle names, a Vorsatzwort and a Namenszusatz; her birth
-- name, mobile and KVNR on the one row, her home address as an address row.
INSERT INTO patient (id, org_id, mrn, title, first_name, middle_names, last_name_prefix, last_name, name_addition,
                     birth_name, preferred_name, name_search, dob, gender, language, mobile, mobile_hash, kvnr,
                     kvnr_hash, created_by) VALUES
  ('a0000000-0000-7000-8000-0000000000c1', 'a0000000-0000-7000-8000-00000000000a', '1001', 'Dr.', 'Anna', 'Maria Luise',
   'von', 'Hohenberg', 'Freiin', 'Schulz', 'Anni', '{}', '1980-04-02', 'diverse', 'de', '+4915112345678', 'm1',
   'A123456780', 'k1', 'a0000000-0000-7000-8000-0000000000f1');
INSERT INTO address (org_id, patient_id, use, street, house_number, postal_code, city, country) VALUES
  ('a0000000-0000-7000-8000-00000000000a', 'a0000000-0000-7000-8000-0000000000c1', 'home', 'Lindenstraße', '12a', '10969', 'Berlin', 'DE');
INSERT INTO patient_identifier (org_id, patient_id, system, value, value_hash) VALUES
  ('a0000000-0000-7000-8000-00000000000a', 'a0000000-0000-7000-8000-0000000000c1', 'urn:pvs:medistar', '4711', 'h1');

SELECT pg_temp.expect_refusal('a patient without a last name',
  $$INSERT INTO patient (org_id, mrn, first_name, name_search, dob, gender, created_by)
    VALUES ('a0000000-0000-7000-8000-00000000000a', '1002', 'Anna', '{}', '1990-01-01', 'female', 'a0000000-0000-7000-8000-0000000000f1')$$);
SELECT pg_temp.expect_refusal('a second patient with the same KVNR in one practice',
  $$INSERT INTO patient (org_id, mrn, last_name, name_search, dob, gender, kvnr, kvnr_hash, created_by)
    VALUES ('a0000000-0000-7000-8000-00000000000a', '1003', 'Hohenberg', '{}', '1980-04-02', 'diverse', 'A123456780', 'k1', 'a0000000-0000-7000-8000-0000000000f1')$$);
SELECT pg_temp.expect_refusal('a patient merged into itself',
  $$UPDATE patient SET merged_into_id = id WHERE id = 'a0000000-0000-7000-8000-0000000000c1'$$);
SELECT pg_temp.expect_refusal('a language outside the list',
  $$UPDATE patient SET language = 'xx' WHERE id = 'a0000000-0000-7000-8000-0000000000c1'$$);
SELECT pg_temp.expect_refusal('an address with no owner',
  $$INSERT INTO address (org_id, street, city) VALUES ('a0000000-0000-7000-8000-00000000000a', 'X', 'Y')$$);
SELECT pg_temp.expect_refusal('an address with two owners',
  $$INSERT INTO address (org_id, patient_id, site_id, street, city)
    VALUES ('a0000000-0000-7000-8000-00000000000a', 'a0000000-0000-7000-8000-0000000000c1', 'a0000000-0000-7000-8000-0000000000c1', 'X', 'Y')$$);
SELECT pg_temp.expect_refusal('a notice channel outside the list',
  $$UPDATE patient SET notice_channel = 'fax' WHERE id = 'a0000000-0000-7000-8000-0000000000c1'$$);
SELECT pg_temp.expect_refusal('a second identical PVS id in one practice',
  $$INSERT INTO patient_identifier (org_id, patient_id, system, value, value_hash)
    VALUES ('a0000000-0000-7000-8000-00000000000a', 'a0000000-0000-7000-8000-0000000000c1', 'urn:pvs:medistar', '4711', 'h1')$$);
SELECT pg_temp.expect_refusal('a related person pointing at another practice''s patient',
  $$INSERT INTO related_person (org_id, patient_id, relationship, last_name)
    VALUES ('b0000000-0000-7000-8000-00000000000b', 'a0000000-0000-7000-8000-0000000000c1', 'parent', 'X')$$);

-- A service and two appointments for Dr. Weber.
INSERT INTO service (id, org_id, name, length, slot_interval, minimum_notice, booking_horizon, location_kind) VALUES
  ('a0000000-0000-7000-8000-0000000000d1', 'a0000000-0000-7000-8000-00000000000a', 'Sprechstunde', '15 minutes', '15 minutes', '1 hour', '30 days', 'video');
INSERT INTO appointment (id, org_id, service_id, patient_id, period, status, location_kind, booked_by_kind, idempotency_key) VALUES
  ('a0000000-0000-7000-8000-0000000000a1', 'a0000000-0000-7000-8000-00000000000a', 'a0000000-0000-7000-8000-0000000000d1', 'a0000000-0000-7000-8000-0000000000c1', '[2026-11-02 09:00+01,2026-11-02 09:15+01)', 'booked', 'video', 'staff', 'k1'),
  ('a0000000-0000-7000-8000-0000000000a2', 'a0000000-0000-7000-8000-00000000000a', 'a0000000-0000-7000-8000-0000000000d1', 'a0000000-0000-7000-8000-0000000000c1', '[2026-11-02 09:15+01,2026-11-02 09:30+01)', 'booked', 'video', 'staff', 'k2');
INSERT INTO appointment_participant (org_id, appointment_id, staff_id, period) VALUES
  ('a0000000-0000-7000-8000-00000000000a', 'a0000000-0000-7000-8000-0000000000a1', 'a0000000-0000-7000-8000-0000000000f1', '[2026-11-02 09:00+01,2026-11-02 09:15+01)'),
  ('a0000000-0000-7000-8000-00000000000a', 'a0000000-0000-7000-8000-0000000000a2', 'a0000000-0000-7000-8000-0000000000f1', '[2026-11-02 09:15+01,2026-11-02 09:30+01)');
\echo 'ok  back-to-back appointments for one doctor accepted'

SELECT pg_temp.expect_refusal('double-booking Dr. Weber at 09:10',
  $$INSERT INTO appointment_participant (org_id, appointment_id, staff_id, period)
    VALUES ('a0000000-0000-7000-8000-00000000000a', 'a0000000-0000-7000-8000-0000000000a2', 'a0000000-0000-7000-8000-0000000000f1', '[2026-11-02 09:10+01,2026-11-02 09:25+01)')$$);
SELECT pg_temp.expect_refusal('moving appointment 2 onto appointment 1',
  $$UPDATE appointment SET period = '[2026-11-02 09:05+01,2026-11-02 09:20+01)' WHERE id = 'a0000000-0000-7000-8000-0000000000a2'$$);
UPDATE appointment SET status = 'cancelled' WHERE id = 'a0000000-0000-7000-8000-0000000000a1';
UPDATE appointment SET period = '[2026-11-02 09:00+01,2026-11-02 09:15+01)' WHERE id = 'a0000000-0000-7000-8000-0000000000a2';
\echo 'ok  the slot is free again once appointment 1 is cancelled'
SELECT pg_temp.expect_refusal('an appointment status outside FHIR',
  $$UPDATE appointment SET status = 'done' WHERE id = 'a0000000-0000-7000-8000-0000000000a2'$$);

-- Notes: a signed note never changes.
INSERT INTO clinical_note (id, org_id, patient_id, recorded_by, status, kind, body, signed_by, signed_at) VALUES
  ('a0000000-0000-7000-8000-0000000000b1', 'a0000000-0000-7000-8000-00000000000a', 'a0000000-0000-7000-8000-0000000000c1', 'a0000000-0000-7000-8000-0000000000f1', 'signed', 'soap', 'ciphertext', 'a0000000-0000-7000-8000-0000000000f1', now());
SELECT pg_temp.expect_refusal('editing a signed note',
  $$UPDATE clinical_note SET body = 'changed' WHERE id = 'a0000000-0000-7000-8000-0000000000b1'$$);
SELECT pg_temp.expect_refusal('deleting a note',
  $$DELETE FROM clinical_note WHERE id = 'a0000000-0000-7000-8000-0000000000b1'$$);
SELECT pg_temp.expect_refusal('a note marked signed with no signer',
  $$INSERT INTO clinical_note (org_id, patient_id, recorded_by, status, kind, body)
    VALUES ('a0000000-0000-7000-8000-00000000000a', 'a0000000-0000-7000-8000-0000000000c1', 'a0000000-0000-7000-8000-0000000000f1', 'signed', 'soap', 'x')$$);

-- Audit rows are append-only.
INSERT INTO audit_event (org_id, seq, action, outcome, hash) VALUES
  ('a0000000-0000-7000-8000-00000000000a', 1, 'chart.read', 'ok', '\x00');
SELECT pg_temp.expect_refusal('deleting an audit row', $$DELETE FROM audit_event$$);

-- Money is integer minor units; an issued invoice is frozen.
INSERT INTO invoice (id, org_id, patient_id, number, kind) VALUES
  ('a0000000-0000-7000-8000-0000000000e9', 'a0000000-0000-7000-8000-00000000000a', 'a0000000-0000-7000-8000-0000000000c1', '2026-0001', 'private');
INSERT INTO invoice_line (org_id, invoice_id, description, performed_on, factor, unit_amount, amount, position) VALUES
  ('a0000000-0000-7000-8000-00000000000a', 'a0000000-0000-7000-8000-0000000000e9', 'GOÄ 1 Beratung', '2026-11-02', 2.3, 466, 1072, 1);
UPDATE invoice SET status = 'issued', issued_on = '2026-11-02' WHERE id = 'a0000000-0000-7000-8000-0000000000e9';
SELECT pg_temp.expect_refusal('changing a line of an issued invoice',
  $$UPDATE invoice_line SET amount = 1 WHERE invoice_id = 'a0000000-0000-7000-8000-0000000000e9'$$);
INSERT INTO payment (org_id, payer_kind, method, received_at, amount, recorded_by) VALUES
  ('a0000000-0000-7000-8000-00000000000a', 'patient', 'card', now(), 1072, 'a0000000-0000-7000-8000-0000000000f1');
SELECT pg_temp.expect_refusal('deleting a payment (refunds are reversal rows)',
  $$DELETE FROM payment$$);

-- Row security: as the app role, practice B sees none of practice A's rows and can't write into A.
CREATE ROLE verify_app NOLOGIN;
GRANT USAGE ON SCHEMA public TO verify_app;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO verify_app;
SET LOCAL ROLE verify_app;
SELECT set_config('app.org_id', 'b0000000-0000-7000-8000-00000000000b', true);
DO $$ BEGIN
  IF (SELECT count(*) FROM patient) <> 0 OR (SELECT count(*) FROM patient_identifier) <> 0 THEN
    RAISE EXCEPTION 'FAIL: practice B sees practice A''s patients';
  END IF;
  RAISE NOTICE 'ok  practice B sees 0 of practice A''s patients and identifiers';
END $$;
SELECT pg_temp.expect_refusal('practice B inserting a patient into practice A',
  $$INSERT INTO patient (org_id, mrn, last_name, name_search, dob, gender, created_by)
    VALUES ('a0000000-0000-7000-8000-00000000000a', '9', 'X', '{}', '2000-01-01', 'male', 'a0000000-0000-7000-8000-0000000000f1')$$);
SELECT set_config('app.org_id', 'a0000000-0000-7000-8000-00000000000a', true);
DO $$ BEGIN
  IF (SELECT count(*) FROM patient) <> 1 THEN RAISE EXCEPTION 'FAIL: practice A can''t see its own patient'; END IF;
  RAISE NOTICE 'ok  practice A sees its own patient';
END $$;
RESET ROLE;

ROLLBACK;
\o
\echo 'all checks passed'
