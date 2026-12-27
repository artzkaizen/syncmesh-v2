ALTER TABLE "notes" ADD COLUMN "organizationId" text NOT NULL;--> statement-breakpoint
ALTER TABLE "notes" DROP COLUMN "_partition";--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_organizationId_organization_id_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id");