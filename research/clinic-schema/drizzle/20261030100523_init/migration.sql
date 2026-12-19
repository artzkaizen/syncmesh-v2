CREATE TABLE "account" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp,
	"refresh_token_expires_at" timestamp,
	"scope" text,
	"password" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "invitation" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
	"organization_id" uuid NOT NULL,
	"email" text NOT NULL,
	"role" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"inviter_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "jwks" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
	"public_key" text NOT NULL,
	"private_key" text NOT NULL,
	"created_at" timestamp NOT NULL,
	"expires_at" timestamp,
	"alg" text,
	"crv" text
);
--> statement-breakpoint
CREATE TABLE "member" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"created_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "organization" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
	"name" text NOT NULL,
	"slug" text NOT NULL UNIQUE,
	"logo" text,
	"created_at" timestamp NOT NULL,
	"metadata" text
);
--> statement-breakpoint
CREATE TABLE "passkey" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
	"name" text,
	"public_key" text NOT NULL,
	"user_id" uuid NOT NULL,
	"credential_id" text NOT NULL,
	"counter" integer NOT NULL,
	"device_type" text NOT NULL,
	"backed_up" boolean NOT NULL,
	"transports" text,
	"created_at" timestamp,
	"aaguid" text
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
	"expires_at" timestamp NOT NULL,
	"token" text NOT NULL UNIQUE,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" uuid NOT NULL,
	"active_organization_id" text
);
--> statement-breakpoint
CREATE TABLE "two_factor" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
	"secret" text NOT NULL,
	"backup_codes" text NOT NULL,
	"user_id" uuid NOT NULL,
	"verified" boolean DEFAULT true,
	"failed_verification_count" integer DEFAULT 0,
	"locked_until" timestamp
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
	"name" text NOT NULL,
	"email" text NOT NULL UNIQUE,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"two_factor_enabled" boolean DEFAULT false,
	"kind" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "on_duty_shift" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"staff_id" uuid NOT NULL,
	"site_id" uuid,
	"period" tstzrange NOT NULL,
	"role" text NOT NULL,
	CONSTRAINT "on_duty_shift_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "on_duty_shift" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "practice_identifier" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"site_id" uuid,
	"system" text NOT NULL,
	"value" text NOT NULL,
	"period" tstzrange,
	CONSTRAINT "practice_identifier_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "practice_identifier" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "practice_profile" (
	"org_id" uuid PRIMARY KEY,
	"legal_name" text NOT NULL,
	"parent_org_id" uuid,
	"visibility_mode" text DEFAULT 'care_team' NOT NULL,
	"time_zone" text NOT NULL,
	"locale" text NOT NULL,
	"jurisdiction" text NOT NULL,
	"audio_storage_enabled" boolean DEFAULT false NOT NULL,
	"recording_enabled" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "practice_profile_visibility_mode_check" CHECK ("visibility_mode" IN ('practice', 'care_team')),
	CONSTRAINT "practice_profile_jurisdiction_check" CHECK ("jurisdiction" IN ('DE', 'US'))
);
--> statement-breakpoint
ALTER TABLE "practice_profile" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "practice_setting" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"site_id" uuid,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "practice_setting_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "practice_setting" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "resource" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"site_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "resource_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "resource_kind_check" CHECK ("kind" IN ('room', 'chair', 'device'))
);
--> statement-breakpoint
ALTER TABLE "resource" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "site" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"name" text NOT NULL,
	"time_zone" text NOT NULL,
	"kv_region" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "site" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "staff" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"member_id" uuid NOT NULL UNIQUE,
	"user_id" uuid NOT NULL,
	"title" text,
	"first_name" text,
	"middle_names" text,
	"last_name_prefix" text,
	"last_name" text NOT NULL,
	"second_last_name" text,
	"name_addition" text,
	"suffix" text,
	"display_name" text NOT NULL,
	"clinical" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"signature_image_file_id" uuid,
	"site_restricted" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "staff_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "staff" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "staff_identifier" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"staff_id" uuid NOT NULL,
	"system" text NOT NULL,
	"value" text NOT NULL,
	"period" tstzrange,
	CONSTRAINT "staff_identifier_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "staff_identifier" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "staff_qualification" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"staff_id" uuid NOT NULL,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"issuer" text,
	"period" tstzrange,
	CONSTRAINT "staff_qualification_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "staff_qualification" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "staff_site" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"staff_id" uuid NOT NULL,
	"site_id" uuid NOT NULL,
	CONSTRAINT "staff_site_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "staff_site" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "staff_telecom" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"staff_id" uuid NOT NULL,
	"system" text NOT NULL,
	"use" text,
	"value" text NOT NULL,
	"rank" bigint,
	CONSTRAINT "staff_telecom_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "staff_telecom_system_check" CHECK ("system" IN ('phone', 'email', 'sms', 'fax', 'kim', 'url')),
	CONSTRAINT "staff_telecom_use_check" CHECK ("use" IN ('home', 'work', 'mobile', 'temp', 'old'))
);
--> statement-breakpoint
ALTER TABLE "staff_telecom" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "address" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid,
	"related_person_id" uuid,
	"site_id" uuid,
	"directory_organization_id" uuid,
	"use" text DEFAULT 'home' NOT NULL,
	"street" text,
	"house_number" text,
	"address_line" text,
	"post_office_box" text,
	"postal_code" text,
	"city" text,
	"state" text,
	"country" char(2) DEFAULT 'DE' NOT NULL,
	"period" tstzrange,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "address_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "address_owner_check" CHECK (num_nonnulls("patient_id", "related_person_id", "site_id", "directory_organization_id") = 1),
	CONSTRAINT "address_use_check" CHECK ("use" IN ('home', 'work', 'billing', 'temp', 'old'))
);
--> statement-breakpoint
ALTER TABLE "address" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "coverage" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"payer_system" text,
	"payer_value" text,
	"payer_name" text,
	"member_number" text,
	"valid" tstzrange,
	"card_read_at" timestamp with time zone,
	"recipient_kind" text DEFAULT 'patient' NOT NULL,
	"recipient_related_person_id" uuid,
	"priority" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "coverage_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "coverage_kind_check" CHECK ("kind" IN ('gkv', 'pkv', 'self_pay', 'bg', 'us_payer')),
	CONSTRAINT "coverage_recipient_kind_check" CHECK ("recipient_kind" IN ('patient', 'related_person'))
);
--> statement-breakpoint
ALTER TABLE "coverage" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "patient" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"mrn" text NOT NULL,
	"title" text,
	"first_name" text,
	"middle_names" text,
	"last_name_prefix" text,
	"last_name" text NOT NULL,
	"second_last_name" text,
	"name_addition" text,
	"suffix" text,
	"birth_name" text,
	"preferred_name" text,
	"name_search" text[] NOT NULL,
	"dob" date NOT NULL,
	"gender" text NOT NULL,
	"language" text DEFAULT 'de' NOT NULL,
	"interpreter_needed" boolean DEFAULT false NOT NULL,
	"deceased_at" timestamp with time zone,
	"phone" text,
	"phone_hash" text,
	"mobile" text,
	"mobile_hash" text,
	"mobile_verified_at" timestamp with time zone,
	"sms_opted_out_at" timestamp with time zone,
	"email" text,
	"email_hash" text,
	"email_verified_at" timestamp with time zone,
	"email_opted_out_at" timestamp with time zone,
	"notice_channel" text DEFAULT 'sms' NOT NULL,
	"quiet_from" time,
	"quiet_until" time,
	"kvnr" text,
	"kvnr_hash" text,
	"primary_care_practitioner_id" uuid,
	"identity_verified_at" timestamp with time zone,
	"merged_into_id" uuid,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "patient_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "patient_gender_check" CHECK ("gender" IN ('female', 'male', 'diverse', 'indeterminate', 'unknown')),
	CONSTRAINT "patient_language_check" CHECK ("language" IN ('de', 'en', 'tr', 'ar', 'ru', 'uk', 'pl', 'ro', 'it', 'es', 'fr', 'pt', 'el', 'hr', 'sr', 'bs', 'fa', 'ku', 'vi', 'zh')),
	CONSTRAINT "patient_notice_channel_check" CHECK ("notice_channel" IN ('sms', 'email', 'portal', 'phone', 'none')),
	CONSTRAINT "patient_merged_into_other_check" CHECK ("merged_into_id" IS DISTINCT FROM "id")
);
--> statement-breakpoint
ALTER TABLE "patient" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "patient_flag" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"category" text NOT NULL,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"text" text,
	"period" tstzrange,
	"status" text DEFAULT 'active' NOT NULL,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "patient_flag_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "patient_flag_category_check" CHECK ("category" IN ('clinical', 'safety', 'administrative')),
	CONSTRAINT "patient_flag_status_check" CHECK ("status" IN ('active', 'inactive', 'entered_in_error'))
);
--> statement-breakpoint
ALTER TABLE "patient_flag" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "patient_identifier" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"system" text NOT NULL,
	"value" text NOT NULL,
	"period" tstzrange,
	"value_hash" text NOT NULL,
	CONSTRAINT "patient_identifier_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "patient_identifier" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "patient_identity" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"user_id" uuid NOT NULL UNIQUE,
	"verified_at" timestamp with time zone,
	"method" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "patient_identity_method_check" CHECK ("method" IN ('video_ident', 'eid', 'in_person', 'insurer'))
);
--> statement-breakpoint
ALTER TABLE "patient_identity" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "patient_link" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"patient_identity_id" uuid NOT NULL,
	"linked_via" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "patient_link_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "patient_link_linked_via_check" CHECK ("linked_via" IN ('invitation', 'matching', 'staff', 'sso'))
);
--> statement-breakpoint
ALTER TABLE "patient_link" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "proxy_grant" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"proxy_identity_id" uuid NOT NULL,
	"scope" text[] NOT NULL,
	"valid" tstzrange NOT NULL,
	"evidence_document_id" uuid,
	"granted_by" uuid NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "proxy_grant_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "proxy_grant" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "related_person" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"relationship" text NOT NULL,
	"title" text,
	"first_name" text,
	"middle_names" text,
	"last_name_prefix" text,
	"last_name" text NOT NULL,
	"second_last_name" text,
	"name_addition" text,
	"suffix" text,
	"phone" text,
	"mobile" text,
	"email" text,
	"emergency_contact" boolean DEFAULT false NOT NULL,
	"period" tstzrange,
	CONSTRAINT "related_person_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "related_person_relationship_check" CHECK ("relationship" IN ('parent', 'guardian', 'spouse', 'child', 'sibling', 'carer', 'other'))
);
--> statement-breakpoint
ALTER TABLE "related_person" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "break_glass_access" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"reviewed_by" uuid,
	"review_outcome" text,
	CONSTRAINT "break_glass_access_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "break_glass_access_review_outcome_check" CHECK ("review_outcome" IN ('justified', 'unjustified', 'escalated'))
);
--> statement-breakpoint
ALTER TABLE "break_glass_access" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "care_team_member" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	"relationship" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"added_by" uuid NOT NULL,
	CONSTRAINT "care_team_member_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "care_team_member_relationship_check" CHECK ("relationship" IN ('attending', 'primary', 'nursing', 'consulting', 'front_desk'))
);
--> statement-breakpoint
ALTER TABLE "care_team_member" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "consent" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"version" integer NOT NULL,
	"granted_at" timestamp with time zone NOT NULL,
	"withdrawn_at" timestamp with time zone,
	"method" text NOT NULL,
	"document_id" uuid,
	"recorded_by" uuid,
	CONSTRAINT "consent_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "consent_kind_check" CHECK ("kind" IN ('treatment', 'telehealth', 'recording', 'data_sharing', 'portal', 'ai_scribe', 'sms', 'email')),
	CONSTRAINT "consent_method_check" CHECK ("method" IN ('signed', 'verbal_attested', 'portal'))
);
--> statement-breakpoint
ALTER TABLE "consent" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "visibility_grant" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"granted_by" uuid NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "visibility_grant_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "visibility_grant" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "directory_affiliation" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"practitioner_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"role" text,
	"period" tstzrange,
	CONSTRAINT "directory_affiliation_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "directory_affiliation" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "directory_identifier" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"practitioner_id" uuid,
	"organization_id" uuid,
	"system" text NOT NULL,
	"value" text NOT NULL,
	"period" tstzrange,
	CONSTRAINT "directory_identifier_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "directory_identifier_owner_check" CHECK (num_nonnulls("practitioner_id", "organization_id") = 1)
);
--> statement-breakpoint
ALTER TABLE "directory_identifier" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "directory_organization" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "directory_organization_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "directory_organization_kind_check" CHECK ("kind" IN ('practice', 'hospital', 'laboratory', 'pharmacy', 'insurer', 'authority', 'other'))
);
--> statement-breakpoint
ALTER TABLE "directory_organization" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "directory_practitioner" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"title" text,
	"first_name" text,
	"middle_names" text,
	"last_name_prefix" text,
	"last_name" text NOT NULL,
	"second_last_name" text,
	"name_addition" text,
	"suffix" text,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "directory_practitioner_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "directory_practitioner" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "directory_telecom" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"practitioner_id" uuid,
	"organization_id" uuid,
	"affiliation_id" uuid,
	"system" text NOT NULL,
	"use" text,
	"value" text NOT NULL,
	"rank" bigint,
	CONSTRAINT "directory_telecom_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "directory_telecom_owner_check" CHECK (num_nonnulls("practitioner_id", "organization_id", "affiliation_id") = 1),
	CONSTRAINT "directory_telecom_system_check" CHECK ("system" IN ('phone', 'email', 'sms', 'fax', 'kim', 'url')),
	CONSTRAINT "directory_telecom_use_check" CHECK ("use" IN ('home', 'work', 'mobile', 'temp', 'old'))
);
--> statement-breakpoint
ALTER TABLE "directory_telecom" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "code_system" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid),
	"system" text NOT NULL,
	"version" text NOT NULL,
	"name" text NOT NULL,
	"publisher" text,
	"licence" text,
	"valid_from" date,
	"valid_until" date,
	CONSTRAINT "code_system_system_version_unique" UNIQUE("system","version")
);
--> statement-breakpoint
ALTER TABLE "code_system" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "terminology_concept" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid),
	"system" text NOT NULL,
	"version" text NOT NULL,
	"code" text NOT NULL,
	"display" text NOT NULL,
	"parent_code" text,
	"active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "terminology_concept_system_version_code_unique" UNIQUE("system","version","code")
);
--> statement-breakpoint
ALTER TABLE "terminology_concept" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "value_set" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid),
	"url" text NOT NULL,
	"name" text NOT NULL,
	"purpose" text NOT NULL,
	"version" text NOT NULL,
	CONSTRAINT "value_set_url_version_unique" UNIQUE("url","version")
);
--> statement-breakpoint
ALTER TABLE "value_set" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "value_set_concept" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid),
	"value_set_id" uuid NOT NULL,
	"system" text NOT NULL,
	"version" text NOT NULL,
	"code" text NOT NULL,
	"label" text,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"hidden" boolean DEFAULT false NOT NULL,
	CONSTRAINT "value_set_concept_value_set_id_system_code_unique" UNIQUE("value_set_id","system","code")
);
--> statement-breakpoint
ALTER TABLE "value_set_concept" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "appointment" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"service_id" uuid NOT NULL,
	"patient_id" uuid NOT NULL,
	"site_id" uuid,
	"period" tstzrange NOT NULL,
	"status" text NOT NULL,
	"location_kind" text NOT NULL,
	"reason" text,
	"booked_by_kind" text NOT NULL,
	"booked_by" uuid,
	"idempotency_key" text NOT NULL,
	"rescheduled_from_id" uuid,
	"arrive_early" interval,
	"cancelled_at" timestamp with time zone,
	"cancel_reason" text,
	"cancelled_by" uuid,
	"notification_epoch" integer DEFAULT 0 NOT NULL,
	"pvs_external_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "appointment_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "appointment_status_check" CHECK ("status" IN ('proposed', 'pending', 'booked', 'arrived', 'checked_in', 'fulfilled', 'cancelled', 'noshow', 'entered_in_error', 'waitlist')),
	CONSTRAINT "appointment_location_kind_check" CHECK ("location_kind" IN ('in_person', 'video', 'phone')),
	CONSTRAINT "appointment_booked_by_kind_check" CHECK ("booked_by_kind" IN ('staff', 'patient', 'system'))
);
--> statement-breakpoint
ALTER TABLE "appointment" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "appointment_participant" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"appointment_id" uuid NOT NULL,
	"staff_id" uuid,
	"resource_id" uuid,
	"patient_id" uuid,
	"related_person_id" uuid,
	"required" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'accepted' NOT NULL,
	"period" tstzrange NOT NULL,
	"blocks" boolean DEFAULT true NOT NULL,
	CONSTRAINT "appointment_participant_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "appointment_participant_owner_check" CHECK (num_nonnulls("staff_id", "resource_id", "patient_id", "related_person_id") = 1),
	CONSTRAINT "appointment_participant_status_check" CHECK ("status" IN ('accepted', 'declined', 'tentative', 'needs_action'))
);
--> statement-breakpoint
ALTER TABLE "appointment_participant" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "availability_rule" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"schedule_id" uuid NOT NULL,
	"weekday" smallint NOT NULL,
	"start_time" time NOT NULL,
	"end_time" time NOT NULL,
	"site_id" uuid,
	"valid" daterange,
	CONSTRAINT "availability_rule_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "availability_rule" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "booking_operation" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"idempotency_key" text NOT NULL,
	"intent" jsonb NOT NULL,
	"state" text NOT NULL,
	"appointment_id" uuid,
	"external_reference" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "booking_operation_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "booking_operation_state_check" CHECK ("state" IN ('prepared', 'external_pending', 'confirmed', 'rejected', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "booking_operation" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "calendar_connection" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"staff_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"access_token" text NOT NULL,
	"refresh_token" text,
	"read_busy" boolean DEFAULT true NOT NULL,
	"write_events" boolean DEFAULT false NOT NULL,
	"write_detail" text DEFAULT 'busy_only' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "calendar_connection_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "calendar_connection_provider_check" CHECK ("provider" IN ('google', 'microsoft')),
	CONSTRAINT "calendar_connection_write_detail_check" CHECK ("write_detail" IN ('none', 'busy_only'))
);
--> statement-breakpoint
ALTER TABLE "calendar_connection" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "date_override" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"schedule_id" uuid NOT NULL,
	"date" date NOT NULL,
	"available" boolean NOT NULL,
	"start_time" time,
	"end_time" time,
	CONSTRAINT "date_override_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "date_override" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "external_busy" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"connection_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	"period" tstzrange NOT NULL,
	"source_event_id" text NOT NULL,
	CONSTRAINT "external_busy_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "external_busy" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "reschedule_request" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"appointment_id" uuid NOT NULL,
	"requested_by_kind" text NOT NULL,
	"preferred" jsonb NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"decided_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reschedule_request_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "reschedule_request_requested_by_kind_check" CHECK ("requested_by_kind" IN ('patient', 'proxy', 'staff')),
	CONSTRAINT "reschedule_request_state_check" CHECK ("state" IN ('open', 'accepted', 'declined', 'withdrawn'))
);
--> statement-breakpoint
ALTER TABLE "reschedule_request" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "schedule" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"staff_id" uuid,
	"resource_id" uuid,
	"site_id" uuid,
	"time_zone" text NOT NULL,
	"is_default" boolean DEFAULT true NOT NULL,
	CONSTRAINT "schedule_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "schedule_owner_check" CHECK (num_nonnulls("staff_id", "resource_id", "site_id") = 1)
);
--> statement-breakpoint
ALTER TABLE "schedule" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "service" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"name" text NOT NULL,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"length" interval NOT NULL,
	"slot_interval" interval NOT NULL,
	"buffer_before" interval DEFAULT '0' NOT NULL,
	"buffer_after" interval DEFAULT '0' NOT NULL,
	"minimum_notice" interval NOT NULL,
	"booking_horizon" interval NOT NULL,
	"location_kind" text NOT NULL,
	"requires_confirmation" boolean DEFAULT false NOT NULL,
	"patient_bookable" boolean DEFAULT false NOT NULL,
	"pre_visit_questionnaire_id" uuid,
	"encounter_template_id" uuid,
	"limits" jsonb DEFAULT '{}' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "service_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "service_location_kind_check" CHECK ("location_kind" IN ('in_person', 'video', 'phone', 'hybrid'))
);
--> statement-breakpoint
ALTER TABLE "service" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "service_host" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"service_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	"is_fixed" boolean DEFAULT false NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"weight" integer DEFAULT 100 NOT NULL,
	CONSTRAINT "service_host_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "service_host" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "service_resource" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"service_id" uuid NOT NULL,
	"resource_kind" text NOT NULL,
	"count" smallint DEFAULT 1 NOT NULL,
	CONSTRAINT "service_resource_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "service_resource_resource_kind_check" CHECK ("resource_kind" IN ('room', 'chair', 'device'))
);
--> statement-breakpoint
ALTER TABLE "service_resource" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "slot_hold" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"service_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	"period" tstzrange NOT NULL,
	"held_for" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "slot_hold_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "slot_hold" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "time_off" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"staff_id" uuid NOT NULL,
	"period" tstzrange NOT NULL,
	"reason" text,
	"substitute_staff_id" uuid,
	CONSTRAINT "time_off_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "time_off" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "waitlist_entry" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	"preferred" jsonb NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'waiting' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "waitlist_entry_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "waitlist_entry_state_check" CHECK ("state" IN ('waiting', 'offered', 'booked', 'withdrawn'))
);
--> statement-breakpoint
ALTER TABLE "waitlist_entry" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "encounter" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"appointment_id" uuid,
	"class" text NOT NULL,
	"status" text NOT NULL,
	"period" tstzrange,
	"site_id" uuid,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"template_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "encounter_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "encounter_class_check" CHECK ("class" IN ('AMB', 'VR', 'HH', 'EMER')),
	CONSTRAINT "encounter_status_check" CHECK ("status" IN ('planned', 'arrived', 'triaged', 'in_progress', 'onleave', 'finished', 'cancelled', 'entered_in_error'))
);
--> statement-breakpoint
ALTER TABLE "encounter" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "encounter_participant" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"encounter_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	"role" text NOT NULL,
	"period" tstzrange,
	CONSTRAINT "encounter_participant_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "encounter_participant_role_check" CHECK ("role" IN ('attending', 'assistant', 'interpreter', 'student'))
);
--> statement-breakpoint
ALTER TABLE "encounter_participant" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "encounter_template" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"name" text NOT NULL,
	"steps" jsonb NOT NULL,
	"default_note_template" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "encounter_template_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "encounter_template" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "recording" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"video_visit_id" uuid NOT NULL,
	"egress_id" text NOT NULL,
	"file_id" uuid,
	"status" text NOT NULL,
	"length" interval,
	"retain_until" timestamp with time zone NOT NULL,
	CONSTRAINT "recording_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "recording_status_check" CHECK ("status" IN ('starting', 'active', 'complete', 'failed', 'deleted'))
);
--> statement-breakpoint
ALTER TABLE "recording" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "recording_consent" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"recording_id" uuid NOT NULL,
	"consent_id" uuid NOT NULL,
	CONSTRAINT "recording_consent_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "recording_consent" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "video_admission" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"video_visit_id" uuid NOT NULL,
	"participant_identity" text NOT NULL,
	"kind" text NOT NULL,
	"waiting_since" timestamp with time zone NOT NULL,
	"device_check_passed_at" timestamp with time zone,
	"admitted_at" timestamp with time zone,
	"admitted_by" uuid,
	"denied_at" timestamp with time zone,
	"denied_by" uuid,
	CONSTRAINT "video_admission_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "video_admission_kind_check" CHECK ("kind" IN ('patient', 'proxy', 'guest', 'interpreter'))
);
--> statement-breakpoint
ALTER TABLE "video_admission" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "video_session_event" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"video_visit_id" uuid NOT NULL,
	"livekit_event_id" text NOT NULL,
	"event" text NOT NULL,
	"participant_identity" text,
	"at" timestamp with time zone NOT NULL,
	"raw" jsonb NOT NULL,
	CONSTRAINT "video_session_event_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "video_session_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "video_visit" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"appointment_id" uuid NOT NULL,
	"encounter_id" uuid,
	"room_name" text NOT NULL,
	"mode" text DEFAULT 'e2ee' NOT NULL,
	"provider" text DEFAULT 'livekit' NOT NULL,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"opened_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	CONSTRAINT "video_visit_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "video_visit_mode_check" CHECK ("mode" IN ('e2ee', 'recorded')),
	CONSTRAINT "video_visit_provider_check" CHECK ("provider" IN ('livekit', 'certified_sdk')),
	CONSTRAINT "video_visit_status_check" CHECK ("status" IN ('scheduled', 'lobby_open', 'in_call', 'ended', 'no_show'))
);
--> statement-breakpoint
ALTER TABLE "video_visit" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "allergy" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'staff' NOT NULL,
	"suggestion_id" uuid,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"reaction" text,
	"severity" text,
	"criticality" text,
	CONSTRAINT "allergy_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "allergy_status_check" CHECK ("status" IN ('active', 'inactive', 'resolved', 'entered_in_error')),
	CONSTRAINT "allergy_source_check" CHECK ("source" IN ('staff', 'patient', 'device', 'import', 'ai_accepted')),
	CONSTRAINT "allergy_severity_check" CHECK ("severity" IN ('mild', 'moderate', 'severe')),
	CONSTRAINT "allergy_criticality_check" CHECK ("criticality" IN ('low', 'high', 'unable_to_assess'))
);
--> statement-breakpoint
ALTER TABLE "allergy" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "care_plan" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'staff' NOT NULL,
	"suggestion_id" uuid,
	"title" text NOT NULL,
	"period" tstzrange,
	"description" text,
	CONSTRAINT "care_plan_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "care_plan_status_check" CHECK ("status" IN ('draft', 'active', 'on_hold', 'completed', 'revoked', 'entered_in_error')),
	CONSTRAINT "care_plan_source_check" CHECK ("source" IN ('staff', 'patient', 'device', 'import', 'ai_accepted'))
);
--> statement-breakpoint
ALTER TABLE "care_plan" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "care_plan_goal" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"care_plan_id" uuid NOT NULL,
	"description" text NOT NULL,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"due_on" date,
	"status" text DEFAULT 'proposed' NOT NULL,
	CONSTRAINT "care_plan_goal_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "care_plan_goal_status_check" CHECK ("status" IN ('proposed', 'active', 'achieved', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "care_plan_goal" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "clinical_note" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'staff' NOT NULL,
	"suggestion_id" uuid,
	"kind" text NOT NULL,
	"title" text,
	"body" text NOT NULL,
	"signed_by" uuid,
	"signed_at" timestamp with time zone,
	"amends_id" uuid,
	"template" text,
	CONSTRAINT "clinical_note_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "clinical_note_status_check" CHECK ("status" IN ('final', 'signed', 'entered_in_error')),
	CONSTRAINT "clinical_note_source_check" CHECK ("source" IN ('staff', 'patient', 'device', 'import', 'ai_accepted')),
	CONSTRAINT "clinical_note_kind_check" CHECK ("kind" IN ('progress', 'soap', 'letter', 'findings', 'telehealth')),
	CONSTRAINT "clinical_note_signed_check" CHECK ("status" <> 'signed' OR ("signed_by" IS NOT NULL AND "signed_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "clinical_note" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "condition" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'staff' NOT NULL,
	"suggestion_id" uuid,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"certainty" text,
	"clinical_status" text NOT NULL,
	"onset" timestamp with time zone,
	"abatement" timestamp with time zone,
	"note" text,
	CONSTRAINT "condition_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "condition_status_check" CHECK ("status" IN ('unconfirmed', 'provisional', 'confirmed', 'refuted', 'entered_in_error')),
	CONSTRAINT "condition_source_check" CHECK ("source" IN ('staff', 'patient', 'device', 'import', 'ai_accepted')),
	CONSTRAINT "condition_certainty_check" CHECK ("certainty" IN ('G', 'V', 'A', 'Z')),
	CONSTRAINT "condition_clinical_status_check" CHECK ("clinical_status" IN ('active', 'recurrence', 'relapse', 'inactive', 'remission', 'resolved'))
);
--> statement-breakpoint
ALTER TABLE "condition" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "document" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid,
	"category" text NOT NULL,
	"title" text NOT NULL,
	"file_id" uuid NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"approved_by" uuid,
	"patient_visible" boolean DEFAULT false NOT NULL,
	"released_at" timestamp with time zone,
	"released_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "document_category_check" CHECK ("category" IN ('letter', 'lab_report', 'imaging', 'certificate', 'consent', 'upload', 'other')),
	CONSTRAINT "document_status_check" CHECK ("status" IN ('draft', 'approved', 'sent', 'entered_in_error'))
);
--> statement-breakpoint
ALTER TABLE "document" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "family_member_history" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'staff' NOT NULL,
	"suggestion_id" uuid,
	"relationship" text NOT NULL,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"onset_age" integer,
	"deceased" boolean,
	"note" text,
	CONSTRAINT "family_member_history_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "family_member_history_status_check" CHECK ("status" IN ('partial', 'completed', 'entered_in_error')),
	CONSTRAINT "family_member_history_source_check" CHECK ("source" IN ('staff', 'patient', 'device', 'import', 'ai_accepted'))
);
--> statement-breakpoint
ALTER TABLE "family_member_history" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "file" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"storage_key" text NOT NULL,
	"content_type" text NOT NULL,
	"bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"uploaded_by_kind" text NOT NULL,
	"uploaded_by" text,
	"scanned_at" timestamp with time zone,
	"scan_result" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "file_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "file_bytes_check" CHECK ("bytes" BETWEEN 1 AND 26214400),
	CONSTRAINT "file_uploaded_by_kind_check" CHECK ("uploaded_by_kind" IN ('staff', 'patient', 'proxy', 'system', 'partner')),
	CONSTRAINT "file_scan_result_check" CHECK ("scan_result" IN ('clean', 'infected', 'error'))
);
--> statement-breakpoint
ALTER TABLE "file" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "immunization" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'staff' NOT NULL,
	"suggestion_id" uuid,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"lot_number" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"body_site" text,
	CONSTRAINT "immunization_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "immunization_status_check" CHECK ("status" IN ('completed', 'not_done', 'entered_in_error')),
	CONSTRAINT "immunization_source_check" CHECK ("source" IN ('staff', 'patient', 'device', 'import', 'ai_accepted'))
);
--> statement-breakpoint
ALTER TABLE "immunization" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "medication_statement" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'staff' NOT NULL,
	"suggestion_id" uuid,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"dose_text" text,
	"period" tstzrange,
	CONSTRAINT "medication_statement_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "medication_statement_status_check" CHECK ("status" IN ('active', 'completed', 'stopped', 'on_hold', 'entered_in_error')),
	CONSTRAINT "medication_statement_source_check" CHECK ("source" IN ('staff', 'patient', 'device', 'import', 'ai_accepted'))
);
--> statement-breakpoint
ALTER TABLE "medication_statement" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "note_draft" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"encounter_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	"body" text NOT NULL,
	"base_version" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "note_draft_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "note_draft" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "observation" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'staff' NOT NULL,
	"suggestion_id" uuid,
	"category" text NOT NULL,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"value_quantity" numeric,
	"unit" text,
	"value_text" text,
	"interpretation" text,
	"effective_at" timestamp with time zone NOT NULL,
	"diagnostic_report_id" uuid,
	CONSTRAINT "observation_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "observation_status_check" CHECK ("status" IN ('registered', 'preliminary', 'final', 'amended', 'cancelled', 'entered_in_error')),
	CONSTRAINT "observation_source_check" CHECK ("source" IN ('staff', 'patient', 'device', 'import', 'ai_accepted')),
	CONSTRAINT "observation_category_check" CHECK ("category" IN ('vital_signs', 'laboratory', 'survey', 'social_history', 'exam', 'imaging')),
	CONSTRAINT "observation_interpretation_check" CHECK ("interpretation" IN ('N', 'L', 'H', 'LL', 'HH', 'A', 'AA'))
);
--> statement-breakpoint
ALTER TABLE "observation" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "procedure" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'staff' NOT NULL,
	"suggestion_id" uuid,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"performed_at" timestamp with time zone NOT NULL,
	"performer_staff_id" uuid,
	"note" text,
	CONSTRAINT "procedure_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "procedure_status_check" CHECK ("status" IN ('preparation', 'in_progress', 'completed', 'not_done', 'entered_in_error')),
	CONSTRAINT "procedure_source_check" CHECK ("source" IN ('staff', 'patient', 'device', 'import', 'ai_accepted'))
);
--> statement-breakpoint
ALTER TABLE "procedure" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "questionnaire" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid),
	"name" text NOT NULL,
	"version" text NOT NULL,
	"definition" jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "questionnaire_status_check" CHECK ("status" IN ('draft', 'active', 'retired'))
);
--> statement-breakpoint
ALTER TABLE "questionnaire" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "questionnaire_response" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"questionnaire_id" uuid NOT NULL,
	"answers" text NOT NULL,
	"status" text DEFAULT 'in_progress' NOT NULL,
	"submitted_by_kind" text NOT NULL,
	"appointment_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "questionnaire_response_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "questionnaire_response_status_check" CHECK ("status" IN ('in_progress', 'completed', 'amended', 'entered_in_error')),
	CONSTRAINT "questionnaire_response_submitted_by_kind_check" CHECK ("submitted_by_kind" IN ('patient', 'proxy', 'staff'))
);
--> statement-breakpoint
ALTER TABLE "questionnaire_response" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "recall" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"due_on" date NOT NULL,
	"precision" text DEFAULT 'day' NOT NULL,
	"reason" text NOT NULL,
	"service_id" uuid,
	"source" text DEFAULT 'manual' NOT NULL,
	"status" text DEFAULT 'due' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recall_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "recall_precision_check" CHECK ("precision" IN ('day', 'month')),
	CONSTRAINT "recall_source_check" CHECK ("source" IN ('manual', 'cohort')),
	CONSTRAINT "recall_status_check" CHECK ("status" IN ('due', 'contacted', 'booked', 'done', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "recall" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "diagnostic_report" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'staff' NOT NULL,
	"suggestion_id" uuid,
	"service_request_id" uuid,
	"category" text NOT NULL,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"issued_at" timestamp with time zone,
	"conclusion" text,
	"document_id" uuid,
	CONSTRAINT "diagnostic_report_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "diagnostic_report_status_check" CHECK ("status" IN ('registered', 'partial', 'preliminary', 'final', 'amended', 'cancelled', 'entered_in_error')),
	CONSTRAINT "diagnostic_report_source_check" CHECK ("source" IN ('staff', 'patient', 'device', 'import', 'ai_accepted'))
);
--> statement-breakpoint
ALTER TABLE "diagnostic_report" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "medication_request" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'staff' NOT NULL,
	"suggestion_id" uuid,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"dose_text" text,
	"quantity" numeric,
	"refills" integer DEFAULT 0 NOT NULL,
	"checked_by" uuid,
	"approved_by" uuid,
	"signature_task_id" uuid,
	"external_id" text,
	CONSTRAINT "medication_request_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "medication_request_status_check" CHECK ("status" IN ('draft', 'checked', 'queued_for_signature', 'signed', 'sent', 'cancelled', 'entered_in_error')),
	CONSTRAINT "medication_request_source_check" CHECK ("source" IN ('staff', 'patient', 'device', 'import', 'ai_accepted')),
	CONSTRAINT "medication_request_sent_check" CHECK ("status" <> 'sent' OR "approved_by" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "medication_request" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "referral" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'staff' NOT NULL,
	"suggestion_id" uuid,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"to_practitioner_id" uuid,
	"to_organization_id" uuid,
	"reason" text,
	"urgency" text DEFAULT 'routine' NOT NULL,
	"document_id" uuid,
	"signature_task_id" uuid,
	CONSTRAINT "referral_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "referral_status_check" CHECK ("status" IN ('draft', 'active', 'completed', 'revoked', 'entered_in_error')),
	CONSTRAINT "referral_source_check" CHECK ("source" IN ('staff', 'patient', 'device', 'import', 'ai_accepted')),
	CONSTRAINT "referral_urgency_check" CHECK ("urgency" IN ('routine', 'urgent', 'asap', 'stat'))
);
--> statement-breakpoint
ALTER TABLE "referral" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "service_request" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'staff' NOT NULL,
	"suggestion_id" uuid,
	"category" text NOT NULL,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"priority" text DEFAULT 'routine' NOT NULL,
	"performer_organization_id" uuid,
	"specimen_note" text,
	CONSTRAINT "service_request_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "service_request_status_check" CHECK ("status" IN ('draft', 'active', 'on_hold', 'completed', 'revoked', 'entered_in_error')),
	CONSTRAINT "service_request_source_check" CHECK ("source" IN ('staff', 'patient', 'device', 'import', 'ai_accepted')),
	CONSTRAINT "service_request_category_check" CHECK ("category" IN ('laboratory', 'imaging', 'therapy')),
	CONSTRAINT "service_request_priority_check" CHECK ("priority" IN ('routine', 'urgent', 'asap', 'stat'))
);
--> statement-breakpoint
ALTER TABLE "service_request" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "sick_note" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'staff' NOT NULL,
	"suggestion_id" uuid,
	"period" daterange NOT NULL,
	"initial" text DEFAULT 'initial' NOT NULL,
	"signature_task_id" uuid,
	CONSTRAINT "sick_note_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "sick_note_status_check" CHECK ("status" IN ('draft', 'queued_for_signature', 'signed', 'sent', 'cancelled', 'entered_in_error')),
	CONSTRAINT "sick_note_source_check" CHECK ("source" IN ('staff', 'patient', 'device', 'import', 'ai_accepted')),
	CONSTRAINT "sick_note_initial_check" CHECK ("initial" IN ('initial', 'follow_up'))
);
--> statement-breakpoint
ALTER TABLE "sick_note" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "sick_note_diagnosis" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"sick_note_id" uuid NOT NULL,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	CONSTRAINT "sick_note_diagnosis_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "sick_note_diagnosis" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "signature_task" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"signer_staff_id" uuid NOT NULL,
	"system" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"external_id" text,
	"decided_at" timestamp with time zone,
	CONSTRAINT "signature_task_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "signature_task_system_check" CHECK ("system" IN ('pvs', 'ti', 'erx_vendor')),
	CONSTRAINT "signature_task_state_check" CHECK ("state" IN ('queued', 'signed', 'rejected', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "signature_task" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "contact_log" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"related_person_id" uuid,
	"channel" text NOT NULL,
	"direction" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"length" interval,
	"summary" text NOT NULL,
	"staff_id" uuid NOT NULL,
	CONSTRAINT "contact_log_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "contact_log_channel_check" CHECK ("channel" IN ('phone', 'letter', 'in_person', 'other')),
	CONSTRAINT "contact_log_direction_check" CHECK ("direction" IN ('inbound', 'outbound'))
);
--> statement-breakpoint
ALTER TABLE "contact_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "item_read" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"staff_id" uuid NOT NULL,
	"entity" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"read_at" timestamp with time zone NOT NULL,
	CONSTRAINT "item_read_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "item_read_entity_check" CHECK ("entity" IN ('thread', 'request', 'task', 'document'))
);
--> statement-breakpoint
ALTER TABLE "item_read" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "message" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"thread_id" uuid NOT NULL,
	"sender_kind" text NOT NULL,
	"sender_staff_id" uuid,
	"body" text NOT NULL,
	"approval_state" text DEFAULT 'draft' NOT NULL,
	"approved_by" uuid,
	"delivery_state" text DEFAULT 'pending' NOT NULL,
	"external_id" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "message_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "message_sender_kind_check" CHECK ("sender_kind" IN ('staff', 'patient', 'proxy', 'system', 'partner')),
	CONSTRAINT "message_approval_state_check" CHECK ("approval_state" IN ('draft', 'approved')),
	CONSTRAINT "message_delivery_state_check" CHECK ("delivery_state" IN ('pending', 'sent', 'uncertain', 'failed')),
	CONSTRAINT "message_sent_check" CHECK ("delivery_state" <> 'sent' OR "sender_kind" <> 'staff' OR ("approval_state" = 'approved' AND "approved_by" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "message" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "message_attachment" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"message_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	CONSTRAINT "message_attachment_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "message_attachment" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "queue" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"name" text NOT NULL,
	"respond_within" interval NOT NULL,
	"escalate_within" interval,
	CONSTRAINT "queue_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "queue" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "queue_member" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"queue_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	CONSTRAINT "queue_member_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "queue_member" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "request" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"type" text NOT NULL,
	"channel" text NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"payload" text NOT NULL,
	"assignee_staff_id" uuid,
	"queue_id" uuid,
	"respond_by" timestamp with time zone,
	"escalate_at" timestamp with time zone,
	"patient_revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "request_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "request_type_check" CHECK ("type" IN ('repeat_prescription', 'sick_note', 'appointment', 'callback', 'referral', 'question', 'results')),
	CONSTRAINT "request_channel_check" CHECK ("channel" IN ('portal', 'phone', 'email', 'sms', 'in_person')),
	CONSTRAINT "request_status_check" CHECK ("status" IN ('new', 'in_progress', 'waiting_doctor', 'done', 'rejected'))
);
--> statement-breakpoint
ALTER TABLE "request" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "request_note" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"request_id" uuid NOT NULL,
	"author_staff_id" uuid NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "request_note_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "request_note" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "request_note_mention" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"request_note_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	CONSTRAINT "request_note_mention_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "request_note_mention" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "task" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid,
	"encounter_id" uuid,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"owner_staff_id" uuid,
	"due_at" timestamp with time zone,
	"status" text DEFAULT 'requested' NOT NULL,
	"focus_entity" text,
	"focus_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "task_status_check" CHECK ("status" IN ('requested', 'ready', 'in_progress', 'completed', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "task" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "thread" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid,
	"channel" text NOT NULL,
	"subject" text,
	"partner_organization_id" uuid,
	"status" text DEFAULT 'open' NOT NULL,
	"assigned_staff_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "thread_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "thread_channel_check" CHECK ("channel" IN ('portal', 'sms', 'email', 'kim', 'fax')),
	CONSTRAINT "thread_status_check" CHECK ("status" IN ('open', 'closed'))
);
--> statement-breakpoint
ALTER TABLE "thread" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "suggestion" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid,
	"kind" text NOT NULL,
	"proposal" text NOT NULL,
	"model" text NOT NULL,
	"model_version" text NOT NULL,
	"state" text DEFAULT 'suggested' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"reason" text,
	"clinical_entity" text,
	"clinical_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "suggestion_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "suggestion_kind_check" CHECK ("kind" IN ('fact', 'note_section', 'condition', 'billing_code', 'order', 'reply_draft', 'recall')),
	CONSTRAINT "suggestion_state_check" CHECK ("state" IN ('suggested', 'accepted', 'rejected', 'edited')),
	CONSTRAINT "suggestion_decided_check" CHECK ("state" = 'suggested' OR ("decided_by" IS NOT NULL AND "decided_at" IS NOT NULL)),
	CONSTRAINT "suggestion_reason_check" CHECK ("state" <> 'rejected' OR length(trim("reason")) > 0)
);
--> statement-breakpoint
ALTER TABLE "suggestion" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "suggestion_source" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"suggestion_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"ref_id" uuid,
	"span" text,
	CONSTRAINT "suggestion_source_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "suggestion_source_kind_check" CHECK ("kind" IN ('transcript', 'document', 'chart', 'guideline'))
);
--> statement-breakpoint
ALTER TABLE "suggestion_source" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "transcript_segment" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid NOT NULL,
	"video_visit_id" uuid,
	"speaker" text NOT NULL,
	"start_offset" interval NOT NULL,
	"end_offset" interval NOT NULL,
	"text" text NOT NULL,
	CONSTRAINT "transcript_segment_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "transcript_segment_speaker_check" CHECK ("speaker" IN ('staff', 'patient', 'unknown'))
);
--> statement-breakpoint
ALTER TABLE "transcript_segment" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "billing_handover" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"period" daterange NOT NULL,
	"target" text NOT NULL,
	"state" text DEFAULT 'prepared' NOT NULL,
	"artefact_id" uuid,
	"receipt" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_handover_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "billing_handover_target_check" CHECK ("target" IN ('pvs', 'clearinghouse')),
	CONSTRAINT "billing_handover_state_check" CHECK ("state" IN ('prepared', 'sent', 'accepted', 'rejected'))
);
--> statement-breakpoint
ALTER TABLE "billing_handover" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "billing_handover_item" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"handover_id" uuid NOT NULL,
	"charge_item_id" uuid NOT NULL,
	CONSTRAINT "billing_handover_item_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "billing_handover_item" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "charge_item" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"encounter_id" uuid,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"quantity" numeric DEFAULT '1' NOT NULL,
	"factor" numeric,
	"performed_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"reviewed_by" uuid,
	"suggestion_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "charge_item_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "charge_item_status_check" CHECK ("status" IN ('proposed', 'reviewed', 'handed_over', 'billed', 'void'))
);
--> statement-breakpoint
ALTER TABLE "charge_item" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "dunning_notice" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"invoice_id" uuid NOT NULL,
	"level" smallint NOT NULL,
	"issued_on" date NOT NULL,
	"due_on" date NOT NULL,
	"fee" bigint,
	"document_id" uuid,
	CONSTRAINT "dunning_notice_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "dunning_notice_level_check" CHECK ("level" BETWEEN 1 AND 3)
);
--> statement-breakpoint
ALTER TABLE "dunning_notice" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "invoice" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"coverage_id" uuid,
	"number" text NOT NULL,
	"kind" text NOT NULL,
	"recipient_kind" text DEFAULT 'patient' NOT NULL,
	"recipient_related_person_id" uuid,
	"issued_on" date,
	"due_on" date,
	"currency" char(3) DEFAULT 'EUR' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"file_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "invoice_kind_check" CHECK ("kind" IN ('private', 'self_pay')),
	CONSTRAINT "invoice_recipient_kind_check" CHECK ("recipient_kind" IN ('patient', 'related_person')),
	CONSTRAINT "invoice_status_check" CHECK ("status" IN ('draft', 'issued', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "invoice" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "invoice_line" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"invoice_id" uuid NOT NULL,
	"charge_item_id" uuid,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"description" text NOT NULL,
	"performed_on" date NOT NULL,
	"quantity" numeric DEFAULT '1' NOT NULL,
	"factor" numeric,
	"unit_amount" bigint NOT NULL,
	"amount" bigint NOT NULL,
	"currency" char(3) DEFAULT 'EUR' NOT NULL,
	"vat_rate" numeric,
	"position" smallint NOT NULL,
	CONSTRAINT "invoice_line_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "invoice_line" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payment" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid,
	"payer_kind" text NOT NULL,
	"method" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"amount" bigint NOT NULL,
	"currency" char(3) DEFAULT 'EUR' NOT NULL,
	"external_reference" text,
	"reverses_id" uuid,
	"recorded_by" uuid NOT NULL,
	CONSTRAINT "payment_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "payment_payer_kind_check" CHECK ("payer_kind" IN ('patient', 'related_person', 'insurer', 'other')),
	CONSTRAINT "payment_method_check" CHECK ("method" IN ('cash', 'card', 'transfer', 'direct_debit', 'psp'))
);
--> statement-breakpoint
ALTER TABLE "payment" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payment_allocation" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"payment_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"currency" char(3) DEFAULT 'EUR' NOT NULL,
	CONSTRAINT "payment_allocation_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "payment_allocation" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "price_list" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"name" text NOT NULL,
	"valid" daterange NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "price_list_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "price_list" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "price_list_entry" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"price_list_id" uuid NOT NULL,
	"code_system" text,
	"code_version" text,
	"code" text,
	"display" text,
	"amount" bigint NOT NULL,
	"currency" char(3) DEFAULT 'EUR' NOT NULL,
	"default_factor" numeric,
	CONSTRAINT "price_list_entry_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "price_list_entry" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "audit_chain_anchor" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"up_to_seq" bigint NOT NULL,
	"hash" bytea NOT NULL,
	"anchored_at" timestamp with time zone DEFAULT now() NOT NULL,
	"location" text NOT NULL,
	CONSTRAINT "audit_chain_anchor_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "audit_chain_anchor" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "audit_event" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"seq" bigint NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_user_id" uuid,
	"actor_staff_id" uuid,
	"actor_patient_identity_id" uuid,
	"on_behalf_of" uuid,
	"action" text NOT NULL,
	"patient_id" uuid,
	"entity" text,
	"entity_id" uuid,
	"outcome" text NOT NULL,
	"request_id" text,
	"ip" text,
	"user_agent" text,
	"break_glass_id" uuid,
	"detail" jsonb DEFAULT '{}' NOT NULL,
	"previous_hash" bytea,
	"hash" bytea NOT NULL,
	CONSTRAINT "audit_event_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "audit_event_outcome_check" CHECK ("outcome" IN ('ok', 'refused', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "audit_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "change_counter" (
	"org_id" uuid PRIMARY KEY DEFAULT (current_setting('app.org_id', true)::uuid),
	"seq" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "change_counter" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "change_event" (
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid),
	"seq" bigint,
	"entity" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"patient_id" uuid,
	"version" integer NOT NULL,
	"op" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "change_event_pkey" PRIMARY KEY("org_id","seq"),
	CONSTRAINT "change_event_op_check" CHECK ("op" IN ('insert', 'update', 'delete'))
);
--> statement-breakpoint
ALTER TABLE "change_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "data_subject_request" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"patient_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"respond_by" date NOT NULL,
	"state" text DEFAULT 'received' NOT NULL,
	"detail" text,
	"retain_until" date,
	"legal_hold" boolean DEFAULT false NOT NULL,
	"handled_by" uuid,
	"response_document_id" uuid,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "data_subject_request_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "data_subject_request_kind_check" CHECK ("kind" IN ('access', 'rectification', 'erasure', 'restriction', 'portability', 'objection')),
	CONSTRAINT "data_subject_request_state_check" CHECK ("state" IN ('received', 'identity_check', 'in_progress', 'retention_deferred', 'partially_completed', 'completed', 'refused'))
);
--> statement-breakpoint
ALTER TABLE "data_subject_request" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "inbound_event" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"system" text NOT NULL,
	"external_id" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"payload_sha256" text NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "inbound_event_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "inbound_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "integration" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"system" text NOT NULL,
	"state" text DEFAULT 'connected' NOT NULL,
	"config" jsonb DEFAULT '{}' NOT NULL,
	"health" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integration_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "integration_system_check" CHECK ("system" IN ('pvs', 'kim', 'sms', 'email', 'calendar', 'livekit', 'lab', 'psp')),
	CONSTRAINT "integration_state_check" CHECK ("state" IN ('connected', 'attention', 'paused'))
);
--> statement-breakpoint
ALTER TABLE "integration" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "integration_artefact" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"job_id" uuid,
	"direction" text NOT NULL,
	"bytes" bytea NOT NULL,
	"sha256" text NOT NULL,
	"content_type" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integration_artefact_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "integration_artefact_direction_check" CHECK ("direction" IN ('inbound', 'outbound'))
);
--> statement-breakpoint
ALTER TABLE "integration_artefact" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "job_outbox" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"kind" text NOT NULL,
	"key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"next_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_staff_id" uuid,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_outbox_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "job_outbox_state_check" CHECK ("state" IN ('pending', 'running', 'retry', 'uncertain', 'completed', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "job_outbox" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "record_change" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"record_version_id" uuid NOT NULL,
	"fields" jsonb NOT NULL,
	"audit_event_id" uuid,
	CONSTRAINT "record_change_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "record_change" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "record_version" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"entity" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"row" jsonb NOT NULL,
	"op" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_user_id" uuid,
	CONSTRAINT "record_version_org_id_id_unique" UNIQUE("org_id","id"),
	CONSTRAINT "record_version_op_check" CHECK ("op" IN ('insert', 'update', 'delete'))
);
--> statement-breakpoint
ALTER TABLE "record_version" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "status_rule" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"entity" text NOT NULL,
	"from_status" text NOT NULL,
	"to_status" text NOT NULL,
	"roles" text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE "status_transition" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"org_id" uuid DEFAULT (current_setting('app.org_id', true)::uuid) NOT NULL,
	"entity" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"from_status" text NOT NULL,
	"to_status" text NOT NULL,
	"actor_staff_id" uuid,
	"reason" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "status_transition_org_id_id_unique" UNIQUE("org_id","id")
);
--> statement-breakpoint
ALTER TABLE "status_transition" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "account_userId_idx" ON "account" ("user_id");--> statement-breakpoint
CREATE INDEX "invitation_organizationId_idx" ON "invitation" ("organization_id");--> statement-breakpoint
CREATE INDEX "invitation_email_idx" ON "invitation" ("email");--> statement-breakpoint
CREATE INDEX "member_organizationId_idx" ON "member" ("organization_id");--> statement-breakpoint
CREATE INDEX "member_userId_idx" ON "member" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "organization_slug_uidx" ON "organization" ("slug");--> statement-breakpoint
CREATE INDEX "passkey_userId_idx" ON "passkey" ("user_id");--> statement-breakpoint
CREATE INDEX "passkey_credentialID_idx" ON "passkey" ("credential_id");--> statement-breakpoint
CREATE INDEX "session_userId_idx" ON "session" ("user_id");--> statement-breakpoint
CREATE INDEX "twoFactor_secret_idx" ON "two_factor" ("secret");--> statement-breakpoint
CREATE INDEX "twoFactor_userId_idx" ON "two_factor" ("user_id");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" ("identifier");--> statement-breakpoint
CREATE UNIQUE INDEX "practice_setting_org_id_key_site_id_index" ON "practice_setting" ("org_id","key","site_id") WHERE "site_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "practice_setting_org_id_key_index" ON "practice_setting" ("org_id","key") WHERE "site_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "staff_org_id_user_id_index" ON "staff" ("org_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "staff_site_org_id_staff_id_site_id_index" ON "staff_site" ("org_id","staff_id","site_id");--> statement-breakpoint
CREATE UNIQUE INDEX "patient_org_id_mrn_index" ON "patient" ("org_id","mrn");--> statement-breakpoint
CREATE UNIQUE INDEX "patient_org_id_kvnr_hash_index" ON "patient" ("org_id","kvnr_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "patient_identifier_org_id_system_value_hash_index" ON "patient_identifier" ("org_id","system","value_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "patient_link_org_id_patient_id_patient_identity_id_index" ON "patient_link" ("org_id","patient_id","patient_identity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "care_team_member_org_id_patient_id_staff_id_index" ON "care_team_member" ("org_id","patient_id","staff_id") WHERE "ended_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "appointment_org_id_idempotency_key_index" ON "appointment" ("org_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "booking_operation_org_id_idempotency_key_index" ON "booking_operation" ("org_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "external_busy_org_id_connection_id_source_event_id_index" ON "external_busy" ("org_id","connection_id","source_event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "service_host_org_id_service_id_staff_id_index" ON "service_host" ("org_id","service_id","staff_id");--> statement-breakpoint
CREATE UNIQUE INDEX "recording_consent_org_id_recording_id_consent_id_index" ON "recording_consent" ("org_id","recording_id","consent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "video_session_event_org_id_livekit_event_id_index" ON "video_session_event" ("org_id","livekit_event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "video_visit_org_id_appointment_id_index" ON "video_visit" ("org_id","appointment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "file_org_id_storage_key_index" ON "file" ("org_id","storage_key");--> statement-breakpoint
CREATE UNIQUE INDEX "note_draft_org_id_encounter_id_staff_id_index" ON "note_draft" ("org_id","encounter_id","staff_id");--> statement-breakpoint
CREATE UNIQUE INDEX "questionnaire_org_id_name_version_index" ON "questionnaire" ("org_id","name","version");--> statement-breakpoint
CREATE UNIQUE INDEX "item_read_org_id_staff_id_entity_entity_id_index" ON "item_read" ("org_id","staff_id","entity","entity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "message_attachment_org_id_message_id_file_id_index" ON "message_attachment" ("org_id","message_id","file_id");--> statement-breakpoint
CREATE UNIQUE INDEX "queue_member_org_id_queue_id_staff_id_index" ON "queue_member" ("org_id","queue_id","staff_id");--> statement-breakpoint
CREATE UNIQUE INDEX "request_note_mention_org_id_request_note_id_staff_id_index" ON "request_note_mention" ("org_id","request_note_id","staff_id");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_handover_item_org_id_handover_id_charge_item_id_index" ON "billing_handover_item" ("org_id","handover_id","charge_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dunning_notice_org_id_invoice_id_level_index" ON "dunning_notice" ("org_id","invoice_id","level");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_org_id_number_index" ON "invoice" ("org_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_line_org_id_invoice_id_position_index" ON "invoice_line" ("org_id","invoice_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "price_list_entry_org_id_price_list_id_code_system_code_index" ON "price_list_entry" ("org_id","price_list_id","code_system","code");--> statement-breakpoint
CREATE UNIQUE INDEX "audit_chain_anchor_org_id_up_to_seq_index" ON "audit_chain_anchor" ("org_id","up_to_seq");--> statement-breakpoint
CREATE UNIQUE INDEX "audit_event_org_id_seq_index" ON "audit_event" ("org_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "inbound_event_system_external_id_index" ON "inbound_event" ("system","external_id");--> statement-breakpoint
CREATE UNIQUE INDEX "job_outbox_org_id_key_index" ON "job_outbox" ("org_id","key");--> statement-breakpoint
CREATE UNIQUE INDEX "record_version_org_id_entity_entity_id_version_index" ON "record_version" ("org_id","entity","entity_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "status_rule_entity_from_status_to_status_index" ON "status_rule" ("entity","from_status","to_status");--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_inviter_id_user_id_fkey" FOREIGN KEY ("inviter_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "passkey" ADD CONSTRAINT "passkey_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "two_factor" ADD CONSTRAINT "two_factor_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "on_duty_shift" ADD CONSTRAINT "on_duty_shift_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "on_duty_shift" ADD CONSTRAINT "on_duty_shift_site_id_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "site"("org_id","id");--> statement-breakpoint
ALTER TABLE "practice_identifier" ADD CONSTRAINT "practice_identifier_site_id_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "site"("org_id","id");--> statement-breakpoint
ALTER TABLE "practice_profile" ADD CONSTRAINT "practice_profile_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id");--> statement-breakpoint
ALTER TABLE "practice_setting" ADD CONSTRAINT "practice_setting_site_id_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "site"("org_id","id");--> statement-breakpoint
ALTER TABLE "practice_setting" ADD CONSTRAINT "practice_setting_updated_by_fk" FOREIGN KEY ("org_id","updated_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "resource" ADD CONSTRAINT "resource_site_id_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "site"("org_id","id");--> statement-breakpoint
ALTER TABLE "staff" ADD CONSTRAINT "staff_signature_image_file_id_fk" FOREIGN KEY ("org_id","signature_image_file_id") REFERENCES "file"("org_id","id");--> statement-breakpoint
ALTER TABLE "staff_identifier" ADD CONSTRAINT "staff_identifier_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "staff_qualification" ADD CONSTRAINT "staff_qualification_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "staff_qualification" ADD CONSTRAINT "staff_qualification_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "staff_site" ADD CONSTRAINT "staff_site_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "staff_site" ADD CONSTRAINT "staff_site_site_id_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "site"("org_id","id");--> statement-breakpoint
ALTER TABLE "staff_telecom" ADD CONSTRAINT "staff_telecom_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "address" ADD CONSTRAINT "address_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "address" ADD CONSTRAINT "address_related_person_id_fk" FOREIGN KEY ("org_id","related_person_id") REFERENCES "related_person"("org_id","id");--> statement-breakpoint
ALTER TABLE "address" ADD CONSTRAINT "address_site_id_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "site"("org_id","id");--> statement-breakpoint
ALTER TABLE "address" ADD CONSTRAINT "address_directory_organization_id_fk" FOREIGN KEY ("org_id","directory_organization_id") REFERENCES "directory_organization"("org_id","id");--> statement-breakpoint
ALTER TABLE "coverage" ADD CONSTRAINT "coverage_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "coverage" ADD CONSTRAINT "coverage_recipient_related_person_id_fk" FOREIGN KEY ("org_id","recipient_related_person_id") REFERENCES "related_person"("org_id","id");--> statement-breakpoint
ALTER TABLE "patient" ADD CONSTRAINT "patient_merged_into_id_fk" FOREIGN KEY ("org_id","merged_into_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "patient" ADD CONSTRAINT "patient_primary_care_practitioner_id_fk" FOREIGN KEY ("org_id","primary_care_practitioner_id") REFERENCES "directory_practitioner"("org_id","id");--> statement-breakpoint
ALTER TABLE "patient" ADD CONSTRAINT "patient_created_by_fk" FOREIGN KEY ("org_id","created_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "patient_flag" ADD CONSTRAINT "patient_flag_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "patient_flag" ADD CONSTRAINT "patient_flag_recorded_by_fk" FOREIGN KEY ("org_id","recorded_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "patient_flag" ADD CONSTRAINT "patient_flag_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "patient_identifier" ADD CONSTRAINT "patient_identifier_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "patient_identity" ADD CONSTRAINT "patient_identity_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id");--> statement-breakpoint
ALTER TABLE "patient_link" ADD CONSTRAINT "patient_link_patient_identity_id_patient_identity_id_fkey" FOREIGN KEY ("patient_identity_id") REFERENCES "patient_identity"("id");--> statement-breakpoint
ALTER TABLE "patient_link" ADD CONSTRAINT "patient_link_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "proxy_grant" ADD CONSTRAINT "proxy_grant_proxy_identity_id_patient_identity_id_fkey" FOREIGN KEY ("proxy_identity_id") REFERENCES "patient_identity"("id");--> statement-breakpoint
ALTER TABLE "proxy_grant" ADD CONSTRAINT "proxy_grant_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "proxy_grant" ADD CONSTRAINT "proxy_grant_evidence_document_id_fk" FOREIGN KEY ("org_id","evidence_document_id") REFERENCES "document"("org_id","id");--> statement-breakpoint
ALTER TABLE "proxy_grant" ADD CONSTRAINT "proxy_grant_granted_by_fk" FOREIGN KEY ("org_id","granted_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "related_person" ADD CONSTRAINT "related_person_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "break_glass_access" ADD CONSTRAINT "break_glass_access_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "break_glass_access" ADD CONSTRAINT "break_glass_access_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "break_glass_access" ADD CONSTRAINT "break_glass_access_reviewed_by_fk" FOREIGN KEY ("org_id","reviewed_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "care_team_member" ADD CONSTRAINT "care_team_member_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "care_team_member" ADD CONSTRAINT "care_team_member_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "care_team_member" ADD CONSTRAINT "care_team_member_added_by_fk" FOREIGN KEY ("org_id","added_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "consent" ADD CONSTRAINT "consent_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "consent" ADD CONSTRAINT "consent_document_id_fk" FOREIGN KEY ("org_id","document_id") REFERENCES "document"("org_id","id");--> statement-breakpoint
ALTER TABLE "consent" ADD CONSTRAINT "consent_recorded_by_fk" FOREIGN KEY ("org_id","recorded_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "visibility_grant" ADD CONSTRAINT "visibility_grant_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "visibility_grant" ADD CONSTRAINT "visibility_grant_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "visibility_grant" ADD CONSTRAINT "visibility_grant_granted_by_fk" FOREIGN KEY ("org_id","granted_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "directory_affiliation" ADD CONSTRAINT "directory_affiliation_practitioner_id_fk" FOREIGN KEY ("org_id","practitioner_id") REFERENCES "directory_practitioner"("org_id","id");--> statement-breakpoint
ALTER TABLE "directory_affiliation" ADD CONSTRAINT "directory_affiliation_organization_id_fk" FOREIGN KEY ("org_id","organization_id") REFERENCES "directory_organization"("org_id","id");--> statement-breakpoint
ALTER TABLE "directory_identifier" ADD CONSTRAINT "directory_identifier_practitioner_id_fk" FOREIGN KEY ("org_id","practitioner_id") REFERENCES "directory_practitioner"("org_id","id");--> statement-breakpoint
ALTER TABLE "directory_identifier" ADD CONSTRAINT "directory_identifier_organization_id_fk" FOREIGN KEY ("org_id","organization_id") REFERENCES "directory_organization"("org_id","id");--> statement-breakpoint
ALTER TABLE "directory_practitioner" ADD CONSTRAINT "directory_practitioner_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "directory_telecom" ADD CONSTRAINT "directory_telecom_practitioner_id_fk" FOREIGN KEY ("org_id","practitioner_id") REFERENCES "directory_practitioner"("org_id","id");--> statement-breakpoint
ALTER TABLE "directory_telecom" ADD CONSTRAINT "directory_telecom_organization_id_fk" FOREIGN KEY ("org_id","organization_id") REFERENCES "directory_organization"("org_id","id");--> statement-breakpoint
ALTER TABLE "directory_telecom" ADD CONSTRAINT "directory_telecom_affiliation_id_fk" FOREIGN KEY ("org_id","affiliation_id") REFERENCES "directory_affiliation"("org_id","id");--> statement-breakpoint
ALTER TABLE "terminology_concept" ADD CONSTRAINT "terminology_concept_system_fk" FOREIGN KEY ("system","version") REFERENCES "code_system"("system","version");--> statement-breakpoint
ALTER TABLE "value_set_concept" ADD CONSTRAINT "value_set_concept_value_set_id_value_set_id_fkey" FOREIGN KEY ("value_set_id") REFERENCES "value_set"("id");--> statement-breakpoint
ALTER TABLE "value_set_concept" ADD CONSTRAINT "value_set_concept_code_fk" FOREIGN KEY ("system","version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "appointment" ADD CONSTRAINT "appointment_service_id_fk" FOREIGN KEY ("org_id","service_id") REFERENCES "service"("org_id","id");--> statement-breakpoint
ALTER TABLE "appointment" ADD CONSTRAINT "appointment_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "appointment" ADD CONSTRAINT "appointment_site_id_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "site"("org_id","id");--> statement-breakpoint
ALTER TABLE "appointment" ADD CONSTRAINT "appointment_rescheduled_from_id_fk" FOREIGN KEY ("org_id","rescheduled_from_id") REFERENCES "appointment"("org_id","id");--> statement-breakpoint
ALTER TABLE "appointment" ADD CONSTRAINT "appointment_booked_by_fk" FOREIGN KEY ("org_id","booked_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "appointment" ADD CONSTRAINT "appointment_cancelled_by_fk" FOREIGN KEY ("org_id","cancelled_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "appointment_participant" ADD CONSTRAINT "appointment_participant_appointment_id_fk" FOREIGN KEY ("org_id","appointment_id") REFERENCES "appointment"("org_id","id");--> statement-breakpoint
ALTER TABLE "appointment_participant" ADD CONSTRAINT "appointment_participant_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "appointment_participant" ADD CONSTRAINT "appointment_participant_resource_id_fk" FOREIGN KEY ("org_id","resource_id") REFERENCES "resource"("org_id","id");--> statement-breakpoint
ALTER TABLE "appointment_participant" ADD CONSTRAINT "appointment_participant_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "appointment_participant" ADD CONSTRAINT "appointment_participant_related_person_id_fk" FOREIGN KEY ("org_id","related_person_id") REFERENCES "related_person"("org_id","id");--> statement-breakpoint
ALTER TABLE "availability_rule" ADD CONSTRAINT "availability_rule_schedule_id_fk" FOREIGN KEY ("org_id","schedule_id") REFERENCES "schedule"("org_id","id");--> statement-breakpoint
ALTER TABLE "availability_rule" ADD CONSTRAINT "availability_rule_site_id_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "site"("org_id","id");--> statement-breakpoint
ALTER TABLE "booking_operation" ADD CONSTRAINT "booking_operation_appointment_id_fk" FOREIGN KEY ("org_id","appointment_id") REFERENCES "appointment"("org_id","id");--> statement-breakpoint
ALTER TABLE "calendar_connection" ADD CONSTRAINT "calendar_connection_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "date_override" ADD CONSTRAINT "date_override_schedule_id_fk" FOREIGN KEY ("org_id","schedule_id") REFERENCES "schedule"("org_id","id");--> statement-breakpoint
ALTER TABLE "external_busy" ADD CONSTRAINT "external_busy_connection_id_fk" FOREIGN KEY ("org_id","connection_id") REFERENCES "calendar_connection"("org_id","id");--> statement-breakpoint
ALTER TABLE "external_busy" ADD CONSTRAINT "external_busy_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "reschedule_request" ADD CONSTRAINT "reschedule_request_appointment_id_fk" FOREIGN KEY ("org_id","appointment_id") REFERENCES "appointment"("org_id","id");--> statement-breakpoint
ALTER TABLE "reschedule_request" ADD CONSTRAINT "reschedule_request_decided_by_fk" FOREIGN KEY ("org_id","decided_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "schedule" ADD CONSTRAINT "schedule_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "schedule" ADD CONSTRAINT "schedule_resource_id_fk" FOREIGN KEY ("org_id","resource_id") REFERENCES "resource"("org_id","id");--> statement-breakpoint
ALTER TABLE "schedule" ADD CONSTRAINT "schedule_site_id_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "site"("org_id","id");--> statement-breakpoint
ALTER TABLE "service" ADD CONSTRAINT "service_pre_visit_questionnaire_id_questionnaire_id_fkey" FOREIGN KEY ("pre_visit_questionnaire_id") REFERENCES "questionnaire"("id");--> statement-breakpoint
ALTER TABLE "service" ADD CONSTRAINT "service_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "service" ADD CONSTRAINT "service_encounter_template_id_fk" FOREIGN KEY ("org_id","encounter_template_id") REFERENCES "encounter_template"("org_id","id");--> statement-breakpoint
ALTER TABLE "service_host" ADD CONSTRAINT "service_host_service_id_fk" FOREIGN KEY ("org_id","service_id") REFERENCES "service"("org_id","id");--> statement-breakpoint
ALTER TABLE "service_host" ADD CONSTRAINT "service_host_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "service_resource" ADD CONSTRAINT "service_resource_service_id_fk" FOREIGN KEY ("org_id","service_id") REFERENCES "service"("org_id","id");--> statement-breakpoint
ALTER TABLE "slot_hold" ADD CONSTRAINT "slot_hold_service_id_fk" FOREIGN KEY ("org_id","service_id") REFERENCES "service"("org_id","id");--> statement-breakpoint
ALTER TABLE "slot_hold" ADD CONSTRAINT "slot_hold_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "time_off" ADD CONSTRAINT "time_off_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "time_off" ADD CONSTRAINT "time_off_substitute_staff_id_fk" FOREIGN KEY ("org_id","substitute_staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "waitlist_entry" ADD CONSTRAINT "waitlist_entry_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "waitlist_entry" ADD CONSTRAINT "waitlist_entry_service_id_fk" FOREIGN KEY ("org_id","service_id") REFERENCES "service"("org_id","id");--> statement-breakpoint
ALTER TABLE "encounter" ADD CONSTRAINT "encounter_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "encounter" ADD CONSTRAINT "encounter_appointment_id_fk" FOREIGN KEY ("org_id","appointment_id") REFERENCES "appointment"("org_id","id");--> statement-breakpoint
ALTER TABLE "encounter" ADD CONSTRAINT "encounter_site_id_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "site"("org_id","id");--> statement-breakpoint
ALTER TABLE "encounter" ADD CONSTRAINT "encounter_template_id_fk" FOREIGN KEY ("org_id","template_id") REFERENCES "encounter_template"("org_id","id");--> statement-breakpoint
ALTER TABLE "encounter" ADD CONSTRAINT "encounter_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "encounter_participant" ADD CONSTRAINT "encounter_participant_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "encounter_participant" ADD CONSTRAINT "encounter_participant_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "recording" ADD CONSTRAINT "recording_video_visit_id_fk" FOREIGN KEY ("org_id","video_visit_id") REFERENCES "video_visit"("org_id","id");--> statement-breakpoint
ALTER TABLE "recording" ADD CONSTRAINT "recording_file_id_fk" FOREIGN KEY ("org_id","file_id") REFERENCES "file"("org_id","id");--> statement-breakpoint
ALTER TABLE "recording_consent" ADD CONSTRAINT "recording_consent_recording_id_fk" FOREIGN KEY ("org_id","recording_id") REFERENCES "recording"("org_id","id");--> statement-breakpoint
ALTER TABLE "recording_consent" ADD CONSTRAINT "recording_consent_consent_id_fk" FOREIGN KEY ("org_id","consent_id") REFERENCES "consent"("org_id","id");--> statement-breakpoint
ALTER TABLE "video_admission" ADD CONSTRAINT "video_admission_video_visit_id_fk" FOREIGN KEY ("org_id","video_visit_id") REFERENCES "video_visit"("org_id","id");--> statement-breakpoint
ALTER TABLE "video_admission" ADD CONSTRAINT "video_admission_admitted_by_fk" FOREIGN KEY ("org_id","admitted_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "video_admission" ADD CONSTRAINT "video_admission_denied_by_fk" FOREIGN KEY ("org_id","denied_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "video_session_event" ADD CONSTRAINT "video_session_event_video_visit_id_fk" FOREIGN KEY ("org_id","video_visit_id") REFERENCES "video_visit"("org_id","id");--> statement-breakpoint
ALTER TABLE "video_visit" ADD CONSTRAINT "video_visit_appointment_id_fk" FOREIGN KEY ("org_id","appointment_id") REFERENCES "appointment"("org_id","id");--> statement-breakpoint
ALTER TABLE "video_visit" ADD CONSTRAINT "video_visit_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "allergy" ADD CONSTRAINT "allergy_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "allergy" ADD CONSTRAINT "allergy_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "allergy" ADD CONSTRAINT "allergy_suggestion_id_fk" FOREIGN KEY ("org_id","suggestion_id") REFERENCES "suggestion"("org_id","id");--> statement-breakpoint
ALTER TABLE "allergy" ADD CONSTRAINT "allergy_recorded_by_fk" FOREIGN KEY ("org_id","recorded_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "allergy" ADD CONSTRAINT "allergy_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "care_plan" ADD CONSTRAINT "care_plan_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "care_plan" ADD CONSTRAINT "care_plan_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "care_plan" ADD CONSTRAINT "care_plan_suggestion_id_fk" FOREIGN KEY ("org_id","suggestion_id") REFERENCES "suggestion"("org_id","id");--> statement-breakpoint
ALTER TABLE "care_plan" ADD CONSTRAINT "care_plan_recorded_by_fk" FOREIGN KEY ("org_id","recorded_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "care_plan_goal" ADD CONSTRAINT "care_plan_goal_care_plan_id_fk" FOREIGN KEY ("org_id","care_plan_id") REFERENCES "care_plan"("org_id","id");--> statement-breakpoint
ALTER TABLE "care_plan_goal" ADD CONSTRAINT "care_plan_goal_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "clinical_note" ADD CONSTRAINT "clinical_note_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "clinical_note" ADD CONSTRAINT "clinical_note_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "clinical_note" ADD CONSTRAINT "clinical_note_suggestion_id_fk" FOREIGN KEY ("org_id","suggestion_id") REFERENCES "suggestion"("org_id","id");--> statement-breakpoint
ALTER TABLE "clinical_note" ADD CONSTRAINT "clinical_note_recorded_by_fk" FOREIGN KEY ("org_id","recorded_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "clinical_note" ADD CONSTRAINT "clinical_note_signed_by_fk" FOREIGN KEY ("org_id","signed_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "clinical_note" ADD CONSTRAINT "clinical_note_amends_id_fk" FOREIGN KEY ("org_id","amends_id") REFERENCES "clinical_note"("org_id","id");--> statement-breakpoint
ALTER TABLE "condition" ADD CONSTRAINT "condition_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "condition" ADD CONSTRAINT "condition_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "condition" ADD CONSTRAINT "condition_suggestion_id_fk" FOREIGN KEY ("org_id","suggestion_id") REFERENCES "suggestion"("org_id","id");--> statement-breakpoint
ALTER TABLE "condition" ADD CONSTRAINT "condition_recorded_by_fk" FOREIGN KEY ("org_id","recorded_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "condition" ADD CONSTRAINT "condition_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "document" ADD CONSTRAINT "document_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "document" ADD CONSTRAINT "document_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "document" ADD CONSTRAINT "document_file_id_fk" FOREIGN KEY ("org_id","file_id") REFERENCES "file"("org_id","id");--> statement-breakpoint
ALTER TABLE "document" ADD CONSTRAINT "document_approved_by_fk" FOREIGN KEY ("org_id","approved_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "document" ADD CONSTRAINT "document_released_by_fk" FOREIGN KEY ("org_id","released_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "family_member_history" ADD CONSTRAINT "family_member_history_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "family_member_history" ADD CONSTRAINT "family_member_history_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "family_member_history" ADD CONSTRAINT "family_member_history_suggestion_id_fk" FOREIGN KEY ("org_id","suggestion_id") REFERENCES "suggestion"("org_id","id");--> statement-breakpoint
ALTER TABLE "family_member_history" ADD CONSTRAINT "family_member_history_recorded_by_fk" FOREIGN KEY ("org_id","recorded_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "family_member_history" ADD CONSTRAINT "family_member_history_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "immunization" ADD CONSTRAINT "immunization_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "immunization" ADD CONSTRAINT "immunization_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "immunization" ADD CONSTRAINT "immunization_suggestion_id_fk" FOREIGN KEY ("org_id","suggestion_id") REFERENCES "suggestion"("org_id","id");--> statement-breakpoint
ALTER TABLE "immunization" ADD CONSTRAINT "immunization_recorded_by_fk" FOREIGN KEY ("org_id","recorded_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "immunization" ADD CONSTRAINT "immunization_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "medication_statement" ADD CONSTRAINT "medication_statement_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "medication_statement" ADD CONSTRAINT "medication_statement_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "medication_statement" ADD CONSTRAINT "medication_statement_suggestion_id_fk" FOREIGN KEY ("org_id","suggestion_id") REFERENCES "suggestion"("org_id","id");--> statement-breakpoint
ALTER TABLE "medication_statement" ADD CONSTRAINT "medication_statement_recorded_by_fk" FOREIGN KEY ("org_id","recorded_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "medication_statement" ADD CONSTRAINT "medication_statement_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "note_draft" ADD CONSTRAINT "note_draft_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "note_draft" ADD CONSTRAINT "note_draft_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "observation" ADD CONSTRAINT "observation_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "observation" ADD CONSTRAINT "observation_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "observation" ADD CONSTRAINT "observation_suggestion_id_fk" FOREIGN KEY ("org_id","suggestion_id") REFERENCES "suggestion"("org_id","id");--> statement-breakpoint
ALTER TABLE "observation" ADD CONSTRAINT "observation_recorded_by_fk" FOREIGN KEY ("org_id","recorded_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "observation" ADD CONSTRAINT "observation_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "observation" ADD CONSTRAINT "observation_diagnostic_report_id_fk" FOREIGN KEY ("org_id","diagnostic_report_id") REFERENCES "diagnostic_report"("org_id","id");--> statement-breakpoint
ALTER TABLE "procedure" ADD CONSTRAINT "procedure_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "procedure" ADD CONSTRAINT "procedure_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "procedure" ADD CONSTRAINT "procedure_suggestion_id_fk" FOREIGN KEY ("org_id","suggestion_id") REFERENCES "suggestion"("org_id","id");--> statement-breakpoint
ALTER TABLE "procedure" ADD CONSTRAINT "procedure_recorded_by_fk" FOREIGN KEY ("org_id","recorded_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "procedure" ADD CONSTRAINT "procedure_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "procedure" ADD CONSTRAINT "procedure_performer_staff_id_fk" FOREIGN KEY ("org_id","performer_staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "questionnaire_response" ADD CONSTRAINT "questionnaire_response_questionnaire_id_questionnaire_id_fkey" FOREIGN KEY ("questionnaire_id") REFERENCES "questionnaire"("id");--> statement-breakpoint
ALTER TABLE "questionnaire_response" ADD CONSTRAINT "questionnaire_response_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "questionnaire_response" ADD CONSTRAINT "questionnaire_response_appointment_id_fk" FOREIGN KEY ("org_id","appointment_id") REFERENCES "appointment"("org_id","id");--> statement-breakpoint
ALTER TABLE "recall" ADD CONSTRAINT "recall_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "recall" ADD CONSTRAINT "recall_service_id_fk" FOREIGN KEY ("org_id","service_id") REFERENCES "service"("org_id","id");--> statement-breakpoint
ALTER TABLE "diagnostic_report" ADD CONSTRAINT "diagnostic_report_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "diagnostic_report" ADD CONSTRAINT "diagnostic_report_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "diagnostic_report" ADD CONSTRAINT "diagnostic_report_suggestion_id_fk" FOREIGN KEY ("org_id","suggestion_id") REFERENCES "suggestion"("org_id","id");--> statement-breakpoint
ALTER TABLE "diagnostic_report" ADD CONSTRAINT "diagnostic_report_recorded_by_fk" FOREIGN KEY ("org_id","recorded_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "diagnostic_report" ADD CONSTRAINT "diagnostic_report_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "diagnostic_report" ADD CONSTRAINT "diagnostic_report_service_request_id_fk" FOREIGN KEY ("org_id","service_request_id") REFERENCES "service_request"("org_id","id");--> statement-breakpoint
ALTER TABLE "diagnostic_report" ADD CONSTRAINT "diagnostic_report_document_id_fk" FOREIGN KEY ("org_id","document_id") REFERENCES "document"("org_id","id");--> statement-breakpoint
ALTER TABLE "medication_request" ADD CONSTRAINT "medication_request_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "medication_request" ADD CONSTRAINT "medication_request_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "medication_request" ADD CONSTRAINT "medication_request_suggestion_id_fk" FOREIGN KEY ("org_id","suggestion_id") REFERENCES "suggestion"("org_id","id");--> statement-breakpoint
ALTER TABLE "medication_request" ADD CONSTRAINT "medication_request_recorded_by_fk" FOREIGN KEY ("org_id","recorded_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "medication_request" ADD CONSTRAINT "medication_request_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "medication_request" ADD CONSTRAINT "medication_request_checked_by_fk" FOREIGN KEY ("org_id","checked_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "medication_request" ADD CONSTRAINT "medication_request_approved_by_fk" FOREIGN KEY ("org_id","approved_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "medication_request" ADD CONSTRAINT "medication_request_signature_task_id_fk" FOREIGN KEY ("org_id","signature_task_id") REFERENCES "signature_task"("org_id","id");--> statement-breakpoint
ALTER TABLE "referral" ADD CONSTRAINT "referral_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "referral" ADD CONSTRAINT "referral_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "referral" ADD CONSTRAINT "referral_suggestion_id_fk" FOREIGN KEY ("org_id","suggestion_id") REFERENCES "suggestion"("org_id","id");--> statement-breakpoint
ALTER TABLE "referral" ADD CONSTRAINT "referral_recorded_by_fk" FOREIGN KEY ("org_id","recorded_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "referral" ADD CONSTRAINT "referral_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "referral" ADD CONSTRAINT "referral_to_practitioner_id_fk" FOREIGN KEY ("org_id","to_practitioner_id") REFERENCES "directory_practitioner"("org_id","id");--> statement-breakpoint
ALTER TABLE "referral" ADD CONSTRAINT "referral_to_organization_id_fk" FOREIGN KEY ("org_id","to_organization_id") REFERENCES "directory_organization"("org_id","id");--> statement-breakpoint
ALTER TABLE "referral" ADD CONSTRAINT "referral_document_id_fk" FOREIGN KEY ("org_id","document_id") REFERENCES "document"("org_id","id");--> statement-breakpoint
ALTER TABLE "referral" ADD CONSTRAINT "referral_signature_task_id_fk" FOREIGN KEY ("org_id","signature_task_id") REFERENCES "signature_task"("org_id","id");--> statement-breakpoint
ALTER TABLE "service_request" ADD CONSTRAINT "service_request_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "service_request" ADD CONSTRAINT "service_request_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "service_request" ADD CONSTRAINT "service_request_suggestion_id_fk" FOREIGN KEY ("org_id","suggestion_id") REFERENCES "suggestion"("org_id","id");--> statement-breakpoint
ALTER TABLE "service_request" ADD CONSTRAINT "service_request_recorded_by_fk" FOREIGN KEY ("org_id","recorded_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "service_request" ADD CONSTRAINT "service_request_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "service_request" ADD CONSTRAINT "service_request_performer_organization_id_fk" FOREIGN KEY ("org_id","performer_organization_id") REFERENCES "directory_organization"("org_id","id");--> statement-breakpoint
ALTER TABLE "sick_note" ADD CONSTRAINT "sick_note_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "sick_note" ADD CONSTRAINT "sick_note_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "sick_note" ADD CONSTRAINT "sick_note_suggestion_id_fk" FOREIGN KEY ("org_id","suggestion_id") REFERENCES "suggestion"("org_id","id");--> statement-breakpoint
ALTER TABLE "sick_note" ADD CONSTRAINT "sick_note_recorded_by_fk" FOREIGN KEY ("org_id","recorded_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "sick_note" ADD CONSTRAINT "sick_note_signature_task_id_fk" FOREIGN KEY ("org_id","signature_task_id") REFERENCES "signature_task"("org_id","id");--> statement-breakpoint
ALTER TABLE "sick_note_diagnosis" ADD CONSTRAINT "sick_note_diagnosis_sick_note_id_fk" FOREIGN KEY ("org_id","sick_note_id") REFERENCES "sick_note"("org_id","id");--> statement-breakpoint
ALTER TABLE "sick_note_diagnosis" ADD CONSTRAINT "sick_note_diagnosis_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "signature_task" ADD CONSTRAINT "signature_task_signer_staff_id_fk" FOREIGN KEY ("org_id","signer_staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "contact_log" ADD CONSTRAINT "contact_log_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "contact_log" ADD CONSTRAINT "contact_log_related_person_id_fk" FOREIGN KEY ("org_id","related_person_id") REFERENCES "related_person"("org_id","id");--> statement-breakpoint
ALTER TABLE "contact_log" ADD CONSTRAINT "contact_log_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "item_read" ADD CONSTRAINT "item_read_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "message" ADD CONSTRAINT "message_thread_id_fk" FOREIGN KEY ("org_id","thread_id") REFERENCES "thread"("org_id","id");--> statement-breakpoint
ALTER TABLE "message" ADD CONSTRAINT "message_sender_staff_id_fk" FOREIGN KEY ("org_id","sender_staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "message" ADD CONSTRAINT "message_approved_by_fk" FOREIGN KEY ("org_id","approved_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "message_attachment" ADD CONSTRAINT "message_attachment_message_id_fk" FOREIGN KEY ("org_id","message_id") REFERENCES "message"("org_id","id");--> statement-breakpoint
ALTER TABLE "message_attachment" ADD CONSTRAINT "message_attachment_file_id_fk" FOREIGN KEY ("org_id","file_id") REFERENCES "file"("org_id","id");--> statement-breakpoint
ALTER TABLE "queue_member" ADD CONSTRAINT "queue_member_queue_id_fk" FOREIGN KEY ("org_id","queue_id") REFERENCES "queue"("org_id","id");--> statement-breakpoint
ALTER TABLE "queue_member" ADD CONSTRAINT "queue_member_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "request" ADD CONSTRAINT "request_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "request" ADD CONSTRAINT "request_assignee_staff_id_fk" FOREIGN KEY ("org_id","assignee_staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "request" ADD CONSTRAINT "request_queue_id_fk" FOREIGN KEY ("org_id","queue_id") REFERENCES "queue"("org_id","id");--> statement-breakpoint
ALTER TABLE "request_note" ADD CONSTRAINT "request_note_request_id_fk" FOREIGN KEY ("org_id","request_id") REFERENCES "request"("org_id","id");--> statement-breakpoint
ALTER TABLE "request_note" ADD CONSTRAINT "request_note_author_staff_id_fk" FOREIGN KEY ("org_id","author_staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "request_note_mention" ADD CONSTRAINT "request_note_mention_request_note_id_fk" FOREIGN KEY ("org_id","request_note_id") REFERENCES "request_note"("org_id","id");--> statement-breakpoint
ALTER TABLE "request_note_mention" ADD CONSTRAINT "request_note_mention_staff_id_fk" FOREIGN KEY ("org_id","staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_owner_staff_id_fk" FOREIGN KEY ("org_id","owner_staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "thread" ADD CONSTRAINT "thread_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "thread" ADD CONSTRAINT "thread_partner_organization_id_fk" FOREIGN KEY ("org_id","partner_organization_id") REFERENCES "directory_organization"("org_id","id");--> statement-breakpoint
ALTER TABLE "thread" ADD CONSTRAINT "thread_assigned_staff_id_fk" FOREIGN KEY ("org_id","assigned_staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "suggestion" ADD CONSTRAINT "suggestion_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "suggestion" ADD CONSTRAINT "suggestion_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "suggestion" ADD CONSTRAINT "suggestion_decided_by_fk" FOREIGN KEY ("org_id","decided_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "suggestion_source" ADD CONSTRAINT "suggestion_source_suggestion_id_fk" FOREIGN KEY ("org_id","suggestion_id") REFERENCES "suggestion"("org_id","id");--> statement-breakpoint
ALTER TABLE "transcript_segment" ADD CONSTRAINT "transcript_segment_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "transcript_segment" ADD CONSTRAINT "transcript_segment_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "transcript_segment" ADD CONSTRAINT "transcript_segment_video_visit_id_fk" FOREIGN KEY ("org_id","video_visit_id") REFERENCES "video_visit"("org_id","id");--> statement-breakpoint
ALTER TABLE "billing_handover" ADD CONSTRAINT "billing_handover_artefact_id_fk" FOREIGN KEY ("org_id","artefact_id") REFERENCES "integration_artefact"("org_id","id");--> statement-breakpoint
ALTER TABLE "billing_handover_item" ADD CONSTRAINT "billing_handover_item_handover_id_fk" FOREIGN KEY ("org_id","handover_id") REFERENCES "billing_handover"("org_id","id");--> statement-breakpoint
ALTER TABLE "billing_handover_item" ADD CONSTRAINT "billing_handover_item_charge_item_id_fk" FOREIGN KEY ("org_id","charge_item_id") REFERENCES "charge_item"("org_id","id");--> statement-breakpoint
ALTER TABLE "charge_item" ADD CONSTRAINT "charge_item_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "charge_item" ADD CONSTRAINT "charge_item_encounter_id_fk" FOREIGN KEY ("org_id","encounter_id") REFERENCES "encounter"("org_id","id");--> statement-breakpoint
ALTER TABLE "charge_item" ADD CONSTRAINT "charge_item_reviewed_by_fk" FOREIGN KEY ("org_id","reviewed_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "charge_item" ADD CONSTRAINT "charge_item_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "dunning_notice" ADD CONSTRAINT "dunning_notice_invoice_id_fk" FOREIGN KEY ("org_id","invoice_id") REFERENCES "invoice"("org_id","id");--> statement-breakpoint
ALTER TABLE "dunning_notice" ADD CONSTRAINT "dunning_notice_document_id_fk" FOREIGN KEY ("org_id","document_id") REFERENCES "document"("org_id","id");--> statement-breakpoint
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_coverage_id_fk" FOREIGN KEY ("org_id","coverage_id") REFERENCES "coverage"("org_id","id");--> statement-breakpoint
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_recipient_related_person_id_fk" FOREIGN KEY ("org_id","recipient_related_person_id") REFERENCES "related_person"("org_id","id");--> statement-breakpoint
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_file_id_fk" FOREIGN KEY ("org_id","file_id") REFERENCES "file"("org_id","id");--> statement-breakpoint
ALTER TABLE "invoice_line" ADD CONSTRAINT "invoice_line_invoice_id_fk" FOREIGN KEY ("org_id","invoice_id") REFERENCES "invoice"("org_id","id");--> statement-breakpoint
ALTER TABLE "invoice_line" ADD CONSTRAINT "invoice_line_charge_item_id_fk" FOREIGN KEY ("org_id","charge_item_id") REFERENCES "charge_item"("org_id","id");--> statement-breakpoint
ALTER TABLE "invoice_line" ADD CONSTRAINT "invoice_line_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "payment" ADD CONSTRAINT "payment_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "payment" ADD CONSTRAINT "payment_reverses_id_fk" FOREIGN KEY ("org_id","reverses_id") REFERENCES "payment"("org_id","id");--> statement-breakpoint
ALTER TABLE "payment" ADD CONSTRAINT "payment_recorded_by_fk" FOREIGN KEY ("org_id","recorded_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "payment_allocation" ADD CONSTRAINT "payment_allocation_payment_id_fk" FOREIGN KEY ("org_id","payment_id") REFERENCES "payment"("org_id","id");--> statement-breakpoint
ALTER TABLE "payment_allocation" ADD CONSTRAINT "payment_allocation_invoice_id_fk" FOREIGN KEY ("org_id","invoice_id") REFERENCES "invoice"("org_id","id");--> statement-breakpoint
ALTER TABLE "price_list_entry" ADD CONSTRAINT "price_list_entry_price_list_id_fk" FOREIGN KEY ("org_id","price_list_id") REFERENCES "price_list"("org_id","id");--> statement-breakpoint
ALTER TABLE "price_list_entry" ADD CONSTRAINT "price_list_entry_code_fk" FOREIGN KEY ("code_system","code_version","code") REFERENCES "terminology_concept"("system","version","code");--> statement-breakpoint
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_break_glass_id_fk" FOREIGN KEY ("org_id","break_glass_id") REFERENCES "break_glass_access"("org_id","id");--> statement-breakpoint
ALTER TABLE "data_subject_request" ADD CONSTRAINT "data_subject_request_patient_id_fk" FOREIGN KEY ("org_id","patient_id") REFERENCES "patient"("org_id","id");--> statement-breakpoint
ALTER TABLE "data_subject_request" ADD CONSTRAINT "data_subject_request_handled_by_fk" FOREIGN KEY ("org_id","handled_by") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "data_subject_request" ADD CONSTRAINT "data_subject_request_response_document_id_fk" FOREIGN KEY ("org_id","response_document_id") REFERENCES "document"("org_id","id");--> statement-breakpoint
ALTER TABLE "integration_artefact" ADD CONSTRAINT "integration_artefact_job_id_fk" FOREIGN KEY ("org_id","job_id") REFERENCES "job_outbox"("org_id","id");--> statement-breakpoint
ALTER TABLE "job_outbox" ADD CONSTRAINT "job_outbox_actor_staff_id_fk" FOREIGN KEY ("org_id","actor_staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
ALTER TABLE "record_change" ADD CONSTRAINT "record_change_record_version_id_fk" FOREIGN KEY ("org_id","record_version_id") REFERENCES "record_version"("org_id","id");--> statement-breakpoint
ALTER TABLE "record_change" ADD CONSTRAINT "record_change_audit_event_id_fk" FOREIGN KEY ("org_id","audit_event_id") REFERENCES "audit_event"("org_id","id");--> statement-breakpoint
ALTER TABLE "status_transition" ADD CONSTRAINT "status_transition_actor_staff_id_fk" FOREIGN KEY ("org_id","actor_staff_id") REFERENCES "staff"("org_id","id");--> statement-breakpoint
CREATE POLICY "org_isolation" ON "on_duty_shift" AS PERMISSIVE FOR ALL TO public USING ("on_duty_shift"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("on_duty_shift"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "practice_identifier" AS PERMISSIVE FOR ALL TO public USING ("practice_identifier"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("practice_identifier"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "practice_profile" AS PERMISSIVE FOR ALL TO public USING ("practice_profile"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("practice_profile"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "practice_setting" AS PERMISSIVE FOR ALL TO public USING ("practice_setting"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("practice_setting"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "resource" AS PERMISSIVE FOR ALL TO public USING ("resource"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("resource"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "site" AS PERMISSIVE FOR ALL TO public USING ("site"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("site"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "staff" AS PERMISSIVE FOR ALL TO public USING ("staff"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("staff"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "staff_identifier" AS PERMISSIVE FOR ALL TO public USING ("staff_identifier"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("staff_identifier"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "staff_qualification" AS PERMISSIVE FOR ALL TO public USING ("staff_qualification"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("staff_qualification"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "staff_site" AS PERMISSIVE FOR ALL TO public USING ("staff_site"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("staff_site"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "staff_telecom" AS PERMISSIVE FOR ALL TO public USING ("staff_telecom"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("staff_telecom"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "address" AS PERMISSIVE FOR ALL TO public USING ("address"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("address"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "coverage" AS PERMISSIVE FOR ALL TO public USING ("coverage"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("coverage"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "patient" AS PERMISSIVE FOR ALL TO public USING ("patient"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("patient"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "patient_flag" AS PERMISSIVE FOR ALL TO public USING ("patient_flag"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("patient_flag"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "patient_identifier" AS PERMISSIVE FOR ALL TO public USING ("patient_identifier"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("patient_identifier"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "own_identity" ON "patient_identity" AS PERMISSIVE FOR ALL TO public USING ("patient_identity"."id" = current_setting('app.patient_identity_id', true)::uuid) WITH CHECK ("patient_identity"."id" = current_setting('app.patient_identity_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "patient_link" AS PERMISSIVE FOR ALL TO public USING ("patient_link"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("patient_link"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "proxy_grant" AS PERMISSIVE FOR ALL TO public USING ("proxy_grant"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("proxy_grant"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "related_person" AS PERMISSIVE FOR ALL TO public USING ("related_person"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("related_person"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "break_glass_access" AS PERMISSIVE FOR ALL TO public USING ("break_glass_access"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("break_glass_access"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "care_team_member" AS PERMISSIVE FOR ALL TO public USING ("care_team_member"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("care_team_member"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "consent" AS PERMISSIVE FOR ALL TO public USING ("consent"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("consent"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "visibility_grant" AS PERMISSIVE FOR ALL TO public USING ("visibility_grant"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("visibility_grant"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "directory_affiliation" AS PERMISSIVE FOR ALL TO public USING ("directory_affiliation"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("directory_affiliation"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "directory_identifier" AS PERMISSIVE FOR ALL TO public USING ("directory_identifier"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("directory_identifier"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "directory_organization" AS PERMISSIVE FOR ALL TO public USING ("directory_organization"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("directory_organization"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "directory_practitioner" AS PERMISSIVE FOR ALL TO public USING ("directory_practitioner"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("directory_practitioner"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "directory_telecom" AS PERMISSIVE FOR ALL TO public USING ("directory_telecom"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("directory_telecom"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "code_system" AS PERMISSIVE FOR ALL TO public USING ("code_system"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("code_system"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "shared_rows_read" ON "code_system" AS PERMISSIVE FOR SELECT TO public USING ("code_system"."org_id" IS NULL OR "code_system"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "terminology_concept" AS PERMISSIVE FOR ALL TO public USING ("terminology_concept"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("terminology_concept"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "shared_rows_read" ON "terminology_concept" AS PERMISSIVE FOR SELECT TO public USING ("terminology_concept"."org_id" IS NULL OR "terminology_concept"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "value_set" AS PERMISSIVE FOR ALL TO public USING ("value_set"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("value_set"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "shared_rows_read" ON "value_set" AS PERMISSIVE FOR SELECT TO public USING ("value_set"."org_id" IS NULL OR "value_set"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "value_set_concept" AS PERMISSIVE FOR ALL TO public USING ("value_set_concept"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("value_set_concept"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "shared_rows_read" ON "value_set_concept" AS PERMISSIVE FOR SELECT TO public USING ("value_set_concept"."org_id" IS NULL OR "value_set_concept"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "appointment" AS PERMISSIVE FOR ALL TO public USING ("appointment"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("appointment"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "appointment_participant" AS PERMISSIVE FOR ALL TO public USING ("appointment_participant"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("appointment_participant"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "availability_rule" AS PERMISSIVE FOR ALL TO public USING ("availability_rule"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("availability_rule"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "booking_operation" AS PERMISSIVE FOR ALL TO public USING ("booking_operation"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("booking_operation"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "calendar_connection" AS PERMISSIVE FOR ALL TO public USING ("calendar_connection"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("calendar_connection"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "date_override" AS PERMISSIVE FOR ALL TO public USING ("date_override"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("date_override"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "external_busy" AS PERMISSIVE FOR ALL TO public USING ("external_busy"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("external_busy"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "reschedule_request" AS PERMISSIVE FOR ALL TO public USING ("reschedule_request"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("reschedule_request"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "schedule" AS PERMISSIVE FOR ALL TO public USING ("schedule"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("schedule"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "service" AS PERMISSIVE FOR ALL TO public USING ("service"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("service"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "service_host" AS PERMISSIVE FOR ALL TO public USING ("service_host"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("service_host"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "service_resource" AS PERMISSIVE FOR ALL TO public USING ("service_resource"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("service_resource"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "slot_hold" AS PERMISSIVE FOR ALL TO public USING ("slot_hold"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("slot_hold"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "time_off" AS PERMISSIVE FOR ALL TO public USING ("time_off"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("time_off"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "waitlist_entry" AS PERMISSIVE FOR ALL TO public USING ("waitlist_entry"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("waitlist_entry"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "encounter" AS PERMISSIVE FOR ALL TO public USING ("encounter"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("encounter"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "encounter_participant" AS PERMISSIVE FOR ALL TO public USING ("encounter_participant"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("encounter_participant"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "encounter_template" AS PERMISSIVE FOR ALL TO public USING ("encounter_template"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("encounter_template"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "recording" AS PERMISSIVE FOR ALL TO public USING ("recording"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("recording"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "recording_consent" AS PERMISSIVE FOR ALL TO public USING ("recording_consent"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("recording_consent"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "video_admission" AS PERMISSIVE FOR ALL TO public USING ("video_admission"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("video_admission"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "video_session_event" AS PERMISSIVE FOR ALL TO public USING ("video_session_event"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("video_session_event"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "video_visit" AS PERMISSIVE FOR ALL TO public USING ("video_visit"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("video_visit"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "allergy" AS PERMISSIVE FOR ALL TO public USING ("allergy"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("allergy"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "care_plan" AS PERMISSIVE FOR ALL TO public USING ("care_plan"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("care_plan"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "care_plan_goal" AS PERMISSIVE FOR ALL TO public USING ("care_plan_goal"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("care_plan_goal"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "clinical_note" AS PERMISSIVE FOR ALL TO public USING ("clinical_note"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("clinical_note"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "condition" AS PERMISSIVE FOR ALL TO public USING ("condition"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("condition"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "document" AS PERMISSIVE FOR ALL TO public USING ("document"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("document"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "family_member_history" AS PERMISSIVE FOR ALL TO public USING ("family_member_history"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("family_member_history"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "file" AS PERMISSIVE FOR ALL TO public USING ("file"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("file"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "immunization" AS PERMISSIVE FOR ALL TO public USING ("immunization"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("immunization"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "medication_statement" AS PERMISSIVE FOR ALL TO public USING ("medication_statement"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("medication_statement"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "note_draft" AS PERMISSIVE FOR ALL TO public USING ("note_draft"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("note_draft"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "observation" AS PERMISSIVE FOR ALL TO public USING ("observation"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("observation"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "procedure" AS PERMISSIVE FOR ALL TO public USING ("procedure"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("procedure"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "questionnaire" AS PERMISSIVE FOR ALL TO public USING ("questionnaire"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("questionnaire"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "shared_rows_read" ON "questionnaire" AS PERMISSIVE FOR SELECT TO public USING ("questionnaire"."org_id" IS NULL OR "questionnaire"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "questionnaire_response" AS PERMISSIVE FOR ALL TO public USING ("questionnaire_response"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("questionnaire_response"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "recall" AS PERMISSIVE FOR ALL TO public USING ("recall"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("recall"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "diagnostic_report" AS PERMISSIVE FOR ALL TO public USING ("diagnostic_report"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("diagnostic_report"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "medication_request" AS PERMISSIVE FOR ALL TO public USING ("medication_request"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("medication_request"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "referral" AS PERMISSIVE FOR ALL TO public USING ("referral"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("referral"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "service_request" AS PERMISSIVE FOR ALL TO public USING ("service_request"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("service_request"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "sick_note" AS PERMISSIVE FOR ALL TO public USING ("sick_note"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("sick_note"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "sick_note_diagnosis" AS PERMISSIVE FOR ALL TO public USING ("sick_note_diagnosis"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("sick_note_diagnosis"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "signature_task" AS PERMISSIVE FOR ALL TO public USING ("signature_task"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("signature_task"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "contact_log" AS PERMISSIVE FOR ALL TO public USING ("contact_log"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("contact_log"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "item_read" AS PERMISSIVE FOR ALL TO public USING ("item_read"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("item_read"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "message" AS PERMISSIVE FOR ALL TO public USING ("message"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("message"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "message_attachment" AS PERMISSIVE FOR ALL TO public USING ("message_attachment"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("message_attachment"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "queue" AS PERMISSIVE FOR ALL TO public USING ("queue"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("queue"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "queue_member" AS PERMISSIVE FOR ALL TO public USING ("queue_member"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("queue_member"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "request" AS PERMISSIVE FOR ALL TO public USING ("request"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("request"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "request_note" AS PERMISSIVE FOR ALL TO public USING ("request_note"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("request_note"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "request_note_mention" AS PERMISSIVE FOR ALL TO public USING ("request_note_mention"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("request_note_mention"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "task" AS PERMISSIVE FOR ALL TO public USING ("task"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("task"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "thread" AS PERMISSIVE FOR ALL TO public USING ("thread"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("thread"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "suggestion" AS PERMISSIVE FOR ALL TO public USING ("suggestion"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("suggestion"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "suggestion_source" AS PERMISSIVE FOR ALL TO public USING ("suggestion_source"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("suggestion_source"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "transcript_segment" AS PERMISSIVE FOR ALL TO public USING ("transcript_segment"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("transcript_segment"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "billing_handover" AS PERMISSIVE FOR ALL TO public USING ("billing_handover"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("billing_handover"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "billing_handover_item" AS PERMISSIVE FOR ALL TO public USING ("billing_handover_item"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("billing_handover_item"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "charge_item" AS PERMISSIVE FOR ALL TO public USING ("charge_item"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("charge_item"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "dunning_notice" AS PERMISSIVE FOR ALL TO public USING ("dunning_notice"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("dunning_notice"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "invoice" AS PERMISSIVE FOR ALL TO public USING ("invoice"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("invoice"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "invoice_line" AS PERMISSIVE FOR ALL TO public USING ("invoice_line"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("invoice_line"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "payment" AS PERMISSIVE FOR ALL TO public USING ("payment"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("payment"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "payment_allocation" AS PERMISSIVE FOR ALL TO public USING ("payment_allocation"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("payment_allocation"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "price_list" AS PERMISSIVE FOR ALL TO public USING ("price_list"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("price_list"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "price_list_entry" AS PERMISSIVE FOR ALL TO public USING ("price_list_entry"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("price_list_entry"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "audit_chain_anchor" AS PERMISSIVE FOR ALL TO public USING ("audit_chain_anchor"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("audit_chain_anchor"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "audit_event" AS PERMISSIVE FOR ALL TO public USING ("audit_event"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("audit_event"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "change_counter" AS PERMISSIVE FOR ALL TO public USING ("change_counter"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("change_counter"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "change_event" AS PERMISSIVE FOR ALL TO public USING ("change_event"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("change_event"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "data_subject_request" AS PERMISSIVE FOR ALL TO public USING ("data_subject_request"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("data_subject_request"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "inbound_event" AS PERMISSIVE FOR ALL TO public USING ("inbound_event"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("inbound_event"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "integration" AS PERMISSIVE FOR ALL TO public USING ("integration"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("integration"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "integration_artefact" AS PERMISSIVE FOR ALL TO public USING ("integration_artefact"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("integration_artefact"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "job_outbox" AS PERMISSIVE FOR ALL TO public USING ("job_outbox"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("job_outbox"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "record_change" AS PERMISSIVE FOR ALL TO public USING ("record_change"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("record_change"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "record_version" AS PERMISSIVE FOR ALL TO public USING ("record_version"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("record_version"."org_id" = current_setting('app.org_id', true)::uuid);--> statement-breakpoint
CREATE POLICY "org_isolation" ON "status_transition" AS PERMISSIVE FOR ALL TO public USING ("status_transition"."org_id" = current_setting('app.org_id', true)::uuid) WITH CHECK ("status_transition"."org_id" = current_setting('app.org_id', true)::uuid);