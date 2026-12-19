-- What drizzle-kit has no syntax for: the exclusion constraint and the triggers the schema's comments promise.

CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint

-- No person or room is booked twice at overlapping times, at any site. Ids are UUIDv7, unique across kinds.
ALTER TABLE appointment_participant ADD CONSTRAINT appointment_participant_no_overlap
  EXCLUDE USING gist ((coalesce(staff_id, resource_id, patient_id, related_person_id)) WITH =, period WITH &&)
  WHERE (blocks);
--> statement-breakpoint

-- Participants follow their appointment's time, and stop blocking once it is cancelled, missed or in error.
CREATE FUNCTION appointment_sync_participants() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE appointment_participant
     SET period = NEW.period,
         blocks = NEW.status NOT IN ('cancelled', 'noshow', 'entered_in_error')
   WHERE org_id = NEW.org_id AND appointment_id = NEW.id;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER appointment_sync_participants AFTER UPDATE OF period, status ON appointment
  FOR EACH ROW EXECUTE FUNCTION appointment_sync_participants();
--> statement-breakpoint

-- A signed note never changes and is never deleted. A note not yet signed may only be signed or marked in error.
CREATE FUNCTION clinical_note_reject_signed_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'clinical notes are never deleted' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('signed', 'entered_in_error') THEN
    RAISE EXCEPTION 'a % note can''t change; write an amendment', OLD.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER clinical_note_immutable BEFORE UPDATE OR DELETE ON clinical_note
  FOR EACH ROW EXECUTE FUNCTION clinical_note_reject_signed_change();
--> statement-breakpoint

-- Rows that are evidence: inserted, never updated or deleted, even by the table's owner.
CREATE FUNCTION reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END $$;
--> statement-breakpoint
CREATE TRIGGER audit_event_append_only BEFORE UPDATE OR DELETE ON audit_event
  FOR EACH ROW EXECUTE FUNCTION reject_change();
--> statement-breakpoint
CREATE TRIGGER audit_chain_anchor_append_only BEFORE UPDATE OR DELETE ON audit_chain_anchor
  FOR EACH ROW EXECUTE FUNCTION reject_change();
--> statement-breakpoint
CREATE TRIGGER payment_append_only BEFORE UPDATE OR DELETE ON payment
  FOR EACH ROW EXECUTE FUNCTION reject_change();
--> statement-breakpoint
CREATE TRIGGER payment_allocation_append_only BEFORE UPDATE OR DELETE ON payment_allocation
  FOR EACH ROW EXECUTE FUNCTION reject_change();
--> statement-breakpoint

-- An issued invoice's lines are frozen.
CREATE FUNCTION invoice_line_reject_after_issue() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  line invoice_line := coalesce(NEW, OLD);
BEGIN
  IF EXISTS (SELECT 1 FROM invoice WHERE org_id = line.org_id AND id = line.invoice_id AND status <> 'draft') THEN
    RAISE EXCEPTION 'invoice % is issued; its lines can''t change', line.invoice_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN coalesce(NEW, OLD);
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_line_frozen BEFORE INSERT OR UPDATE OR DELETE ON invoice_line
  FOR EACH ROW EXECUTE FUNCTION invoice_line_reject_after_issue();
